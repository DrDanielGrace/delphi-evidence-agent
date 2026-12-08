/**
 * Surgical 3-part unblock — deterministic coverage:
 * 1. A market's own resolution host (en.wikipedia.org on the Wikipedia
 *    siteinfo market) is exempt from the generic junk-source ban in
 *    isAllowedEvidenceDomain — and stays banned on every other market.
 * 2. Tavily topic:"news" auto-failover (search_depth:"basic", days 1..3)
 *    when Serper quota is exhausted — in both searchBreakingNews and the
 *    searchWeb paid-provider chain.
 * 3. isGitHubMilestoneProgress escapes notNonEvent / releaseMarketProof /
 *    noAbsenceAsProof ONLY for real milestone counts on the market's own
 *    repo + matching major.minor — Go absence regressions, unrelated
 *    repos, and wrong-version milestones still fail.
 */
import { describe, expect, it, vi } from "vitest";
import { DelphiDb } from "../src/db/sqlite.js";
import {
  isAllowedEvidenceDomain,
  marketResolutionHosts,
  searchBreakingNews,
  searchWeb,
} from "../src/sources/search.js";
import {
  failsAbsenceAsProofCheck,
  failsNonEventCheck,
  failsReleaseMarketCheck,
  isGitHubMilestoneProgress,
  runFactChecks,
  type FactCheckCandidate,
} from "../src/pipeline/factChecks.js";
import { makeMarket } from "./helpers.js";
import type { Config } from "../src/config/env.js";

const cfg = (over: Record<string, unknown> = {}) =>
  ({
    searxngUrl: "",
    serperApiKey: "sk",
    tavilyApiKey: "tk",
    ...over,
  }) as Config;

// ---------------------------------------------------------------------------
// 1. Market's own resolution host is exempt from the junk ban
// ---------------------------------------------------------------------------
describe("market resolution-host exemption", () => {
  const wikiMarket = () =>
    makeMarket({
      dataSources: ["https://en.wikipedia.org/wiki/Special:Statistics"],
    });
  const bareHostMarket = () =>
    makeMarket({
      resolutionCriteria:
        "Resolves per the live count on en.wikipedia.org's Special:Statistics.",
    });

  it("w/api.php + wiki paths pass when en.wikipedia.org is a dataSource", () => {
    const m = wikiMarket();
    expect(
      isAllowedEvidenceDomain(
        "https://en.wikipedia.org/w/api.php?action=query&format=json",
        m,
      ),
    ).toBe(true);
    expect(
      isAllowedEvidenceDomain(
        "https://en.wikipedia.org/wiki/Special:Statistics",
        m,
      ),
    ).toBe(true);
    // Bare-domain mention in resolutionCriteria works too.
    expect(
      isAllowedEvidenceDomain(
        "https://en.wikipedia.org/wiki/Special:Statistics",
        bareHostMarket(),
      ),
    ).toBe(true);
  });

  it("wikipedia stays banned on non-Wikipedia markets; homepage stays blocked", () => {
    const m = makeMarket(); // generic market — no wiki dataSource
    expect(
      isAllowedEvidenceDomain("https://en.wikipedia.org/wiki/X", m),
    ).toBe(false);
    // Homepage is blocked even on the Wikipedia market.
    expect(isAllowedEvidenceDomain("https://en.wikipedia.org/", wikiMarket())).toBe(
      false,
    );
    // Version strings are never parsed as hosts.
    const verMarket = makeMarket({
      resolutionCriteria: "Resolves yes if v1.38.0 or go1.27.5 is tagged.",
    });
    const hosts = marketResolutionHosts(verMarket);
    expect([...hosts].some((h) => /\d$/.test(h))).toBe(false);
  });

  it("runFactChecks does not fail isOfficialPrimarySource on the market's own host", async () => {
    const db = new DelphiDb(":memory:");
    const res = await runFactChecks(
      { db } as never,
      wikiMarket(),
      {
        claim: "siteinfo statistics show the live article count",
        dateUtc: new Date(Date.now() - 3600e3).toISOString(),
        direction: "yes",
        sourceUrl: "https://en.wikipedia.org/wiki/Special:Statistics",
      },
    );
    expect(res.failed).not.toContain("isOfficialPrimarySource");
    // Same URL on a generic market still hard-fails the source gate.
    const res2 = await runFactChecks(
      { db } as never,
      makeMarket(),
      {
        claim: "siteinfo statistics show the live article count",
        dateUtc: new Date(Date.now() - 3600e3).toISOString(),
        direction: "yes",
        sourceUrl: "https://en.wikipedia.org/wiki/Special:Statistics",
      },
    );
    expect(res2.failed).toContain("isOfficialPrimarySource");
    db.close();
  });
});

// ---------------------------------------------------------------------------
// 2. Tavily topic:"news" failover when Serper is exhausted
// ---------------------------------------------------------------------------
describe("Tavily news failover on Serper exhaustion", () => {
  const serperExhaustedDb = () => {
    const db = new DelphiDb(":memory:");
    const orig = db.serviceCountSince.bind(db);
    db.serviceCountSince = ((s: string, iso: string) =>
      s === "serper" ? 2020 : orig(s, iso)) as never;
    return db;
  };

  it("searchBreakingNews fails over to Tavily topic:news, days 1..3, basic depth, caches under tavily_news", async () => {
    const db = serperExhaustedDb();
    const bodies: Record<string, unknown>[] = [];
    const fetchFn = vi.fn(async (_url: string | URL, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      return new Response(
        JSON.stringify({
          results: [
            {
              title: "T",
              url: "https://ons.gov.uk/bulletin/x",
              content: "s",
            },
          ],
        }),
        { status: 200 },
      );
    });
    const res = await searchBreakingNews("ons cpi bulletin", db, cfg(), {
      fetchFn: fetchFn as never,
    });
    expect(res).toHaveLength(1);
    expect(res[0]!.url).toBe("https://ons.gov.uk/bulletin/x");
    expect(bodies).toHaveLength(1);
    expect(bodies[0]!.topic).toBe("news");
    expect(bodies[0]!.search_depth).toBe("basic");
    expect(bodies[0]!.days).toBeGreaterThanOrEqual(1);
    expect(bodies[0]!.days).toBeLessThanOrEqual(3);
    // Cached under tavily_news — second call costs zero fetch.
    expect(
      db.getSearchCache("ons cpi bulletin", "tavily_news", 5 * 60_000),
    ).not.toBeNull();
    const res2 = await searchBreakingNews("ons cpi bulletin", db, cfg(), {
      fetchFn: fetchFn as never,
    });
    expect(res2).toHaveLength(1);
    expect(bodies).toHaveLength(1);
    db.close();
  });

  it("searchWeb auto-fails over to Tavily topic:news when Serper quota is exhausted", async () => {
    const db = serperExhaustedDb();
    const bodies: Record<string, unknown>[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL, init?: RequestInit) => {
        const u = String(url);
        if (u.includes("api.tavily.com")) {
          bodies.push(JSON.parse(String(init?.body)));
          return new Response(
            JSON.stringify({
              results: [
                {
                  title: "T2",
                  url: "https://ons.gov.uk/y",
                  content: "s",
                },
              ],
            }),
            { status: 200 },
          );
        }
        return new Response("<html></html>", { status: 200 });
      }),
    );
    try {
      const res = await searchWeb("q-tavily-failover", db, cfg(), {
        allowPaidSearch: true,
      });
      expect(res).toHaveLength(1);
      expect(res[0]!.source).toBe("tavily");
      expect(bodies).toHaveLength(1);
      expect(bodies[0]!.topic).toBe("news");
      expect(bodies[0]!.search_depth).toBe("basic");
      expect(bodies[0]!.days).toBeGreaterThanOrEqual(1);
      expect(bodies[0]!.days).toBeLessThanOrEqual(3);
    } finally {
      vi.unstubAllGlobals();
    }
    db.close();
  });
});

// ---------------------------------------------------------------------------
// 3. Pre-release GitHub milestone progress escapes the absence/non-event gates
// ---------------------------------------------------------------------------
describe("GitHub milestone progress escape", () => {
  const k8sMarket = () =>
    makeMarket({
      question:
        "Will Kubernetes v1.38.0 be released on GitHub by December 20, 2026?",
      resolutionCriteria:
        "Resolves YES if github.com/kubernetes/kubernetes tags v1.38.0.",
      dataSources: ["https://github.com/kubernetes/kubernetes/milestone/71"],
    });
  const milestoneCand = (
    over: Partial<FactCheckCandidate> = {},
  ): FactCheckCandidate => ({
    claim:
      "Kubernetes v1.38.0 milestone 71 progress: 3 open issues / 1,469 closed, 0 open release-blockers",
    note: "The GitHub milestone for v1.38.0 shows 3 open / 1,469 closed issues with 0 open release-blockers remaining.",
    dateUtc: new Date(Date.now() - 3600e3).toISOString(),
    direction: "yes",
    sourceUrl: "https://github.com/kubernetes/kubernetes/milestone/71",
    sourceType: "github_api",
    ...over,
  });

  it("milestone counts pass notNonEvent, releaseMarketProof and absence gates", () => {
    const m = k8sMarket();
    const c = milestoneCand();
    expect(isGitHubMilestoneProgress(c, m)).toBe(true);
    // "0 open release-blockers" would trip NON_EVENT_RE without the escape.
    expect(failsNonEventCheck(c)).toBe(false);
    expect(failsReleaseMarketCheck(m, c)).toBe(false);
    expect(failsAbsenceAsProofCheck(m, c)).toBe(false);
  });

  it("an unrelated repo's milestone STILL fails releaseMarketProof", () => {
    const m = k8sMarket();
    const c = milestoneCand({
      sourceUrl: "https://github.com/other/repo/milestone/71",
    });
    expect(isGitHubMilestoneProgress(c, m)).toBe(false);
    expect(failsReleaseMarketCheck(m, c)).toBe(true);
  });

  it("a wrong-version milestone (no major.minor match) STILL fails", () => {
    const m = k8sMarket();
    const c = milestoneCand({
      claim:
        "Kubernetes v1.39.0 milestone 99 progress: 5 open / 900 closed",
      note: "The v1.39.0 milestone shows 5 open / 900 closed issues.",
      sourceUrl: "https://github.com/kubernetes/kubernetes/milestone/99",
    });
    expect(isGitHubMilestoneProgress(c, m)).toBe(false);
    expect(failsReleaseMarketCheck(m, c)).toBe(true);
  });

  it("Strike #10 — Go 1.27.5 absence + scraped chrome still fails", () => {
    const m = makeMarket({
      question: "Will Go v1.27.5 be released on GitHub by December 20, 2026?",
      resolutionCriteria: "Resolves YES if github.com/golang/go tags go1.27.5.",
      dataSources: ["https://github.com/golang/go/milestone/23"],
    });
    const c: FactCheckCandidate = {
      claim: "go1.27.5 milestone lists no go1.27.5 tag; 0 open / 8 closed",
      note: "Skip to content Navigation Menu — lists no go1.27.5 tag; 0 open / 8 closed.",
      dateUtc: new Date(Date.now() - 3600e3).toISOString(),
      direction: "yes",
      sourceUrl: "https://github.com/golang/go/milestone/23",
    };
    expect(isGitHubMilestoneProgress(c, m)).toBe(false);
    expect(failsAbsenceAsProofCheck(m, c)).toBe(true);
    expect(failsReleaseMarketCheck(m, c)).toBe(true);
  });

  it("Bun #6 — 'no release tagged' on /releases still fails notNonEvent", () => {
    const c: FactCheckCandidate = {
      claim:
        "no release tagged bun-v1.4.6 exists yet; 0 open release-blockers",
      note: "no release tagged bun-v1.4.6 exists yet; 0 open release-blockers remain.",
      dateUtc: new Date(Date.now() - 3600e3).toISOString(),
      direction: "yes",
      sourceUrl: "https://github.com/oven-sh/bun/releases",
    };
    expect(isGitHubMilestoneProgress(c)).toBe(false);
    expect(failsNonEventCheck(c)).toBe(true);
  });
});
