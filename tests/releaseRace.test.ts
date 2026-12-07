import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HostGuard } from "../src/sources/hostGuard.js";
import {
  compareSemver,
  detectReleaseEventFromPayload,
  evaluateReleaseTimestamp,
  extractLeadingReleaseSignals,
  findVersionOnReleasePage,
  matchSoftwareRelease,
  parseReleaseTarget,
  parseSemver,
  resolveGithubTagTimestamp,
  shouldSkipLateReleaseEvent,
  versionMatchesTarget,
  type ReleaseRaceEvent,
} from "../src/sources/recipes/softwareReleases.js";
import {
  buildReleaseRaceNote,
  containsUnfilledPlaceholder,
  prepareReleaseRaceDraftsForMarket,
} from "../src/pipeline/prewrittenNotes.js";
import {
  failsAbsenceAsProofCheck,
  failsReleaseMarketCheck,
  TAG_PUSHED_POSITIVE_RE,
} from "../src/pipeline/factChecks.js";
import {
  discoverWatchedSourcesForMarket,
  pollWatchedSources,
  maxWatchedForMarket,
} from "../src/pipeline/sourceWatcher.js";
import { handleReleaseRaceTrigger } from "../src/pipeline/researcher.js";
import { DelphiDb } from "../src/db/sqlite.js";
import { makeMarket } from "./helpers.js";
import type { CompetitionMarket } from "../src/types.js";
import type { Config as Cfg } from "../src/config/env.js";

const jsonRes = (v: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(v), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });

const RELEASE_SRC = readFileSync(
  join(process.cwd(), "src/sources/recipes/softwareReleases.ts"),
  "utf8",
);
const OFFICIAL_SRC = readFileSync(
  join(process.cwd(), "src/sources/officialApis.ts"),
  "utf8",
);
const GUARD_SRC = readFileSync(
  join(process.cwd(), "src/sources/hostGuard.ts"),
  "utf8",
);

/** The exact v1.38.0-rc.1 race market — github.com URL in dataSources only. */
const kubeRcMarket = (nowMs = Date.now()): CompetitionMarket =>
  makeMarket({
    category: "releases_standards",
    question:
      "Will Kubernetes publish GitHub release v1.38.0-rc.1 by December 15, 2026?",
    resolutionCriteria:
      "Resolves YES if github.com/kubernetes/kubernetes publishes a GitHub release tagged v1.38.0-rc.1.",
    dataSources: ["https://github.com/kubernetes/kubernetes"],
    listedAt: new Date(nowMs - 48 * 3600e3).toISOString(),
    closesAt: new Date(nowMs + 6 * 86400e3).toISOString(),
    evidenceCutoffAt: new Date(nowMs + 5 * 86400e3).toISOString(),
  });

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

// ---------------------------------------------------------------------------
// 1+2. GitHub auth — unauthenticated fallback + Bearer header + no repo table
// ---------------------------------------------------------------------------
describe("github auth + zero hardcoded repos", () => {
  it("missing token → no Authorization header, 60s floor, no crash", async () => {
    delete process.env.GITHUB_TOKEN;
    const seen: Record<string, string>[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_u: unknown, init?: RequestInit) => {
        seen.push((init?.headers ?? {}) as Record<string, string>);
        return jsonRes([]);
      }),
    );
    const guard = new HostGuard({ minSpacingMs: 0 });
    const res = await guard.fetch(
      "https://api.github.com/repos/a/b/releases",
      {},
      { kind: "api" },
    );
    expect(res.ok).toBe(true);
    expect(seen[0]!.Authorization).toBeUndefined();
    expect(seen[0]!.Accept).toBe("application/vnd.github+json");
    expect(seen[0]!["X-GitHub-Api-Version"]).toBe("2022-11-28");
    // Unauthenticated floor — never faster than 60s even in burst.
    expect(
      guard.effectivePollIntervalMs(
        "https://api.github.com/repos/a/b",
        "api",
        true,
      ),
    ).toBeGreaterThanOrEqual(60_000);
  });

  it("token → Bearer header sent; GITHUB_PATTERNS + repo table absent", async () => {
    vi.stubEnv("GITHUB_TOKEN", "test-secret-token");
    const seen: Record<string, string>[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_u: unknown, init?: RequestInit) => {
        seen.push((init?.headers ?? {}) as Record<string, string>);
        return jsonRes([]);
      }),
    );
    const guard = new HostGuard({ minSpacingMs: 0, githubToken: "test-secret-token" });
    const res = await guard.fetch(
      "https://api.github.com/repos/a/b/releases",
      {},
      { kind: "api" },
    );
    expect(res.ok).toBe(true);
    expect(seen[0]!.Authorization).toBe("Bearer test-secret-token");
    // The token NEVER leaks into results/errors.
    expect(JSON.stringify(res)).not.toContain("test-secret-token");
    // Zero hardcoded repo table in ANY source — recipe + fetcher layer.
    for (const src of [RELEASE_SRC, OFFICIAL_SRC]) {
      expect(src).not.toContain("GITHUB_PATTERNS");
      expect(src).not.toContain("CANONICAL_GITHUB_REPO_ALIASES");
      expect(src).not.toMatch(/match:\s*\/.*\/[a-z]*,\s*owner:/);
    }
    // No owner/repo literals either (nodejs/node, golang/go, ...).
    expect(RELEASE_SRC).not.toMatch(/p\.owner\s*===\s*"[^"]+"/);
    expect(OFFICIAL_SRC).not.toMatch(/owner:\s*"[^"]+"/);
    // The token is never logged anywhere in the guard source.
    expect(GUARD_SRC).not.toMatch(/console\.[a-z]+\([^)]*githubToken/i);
    // Non-GitHub hosts NEVER get GitHub headers.
    const ghOnly = await guard
      .fetch("https://example.com/x", {}, { kind: "page" })
      .then(() => seen[1]!);
    expect(ghOnly.Authorization).toBeUndefined();
    expect(ghOnly["X-GitHub-Api-Version"]).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// 3. ETag / If-None-Match + 304
// ---------------------------------------------------------------------------
describe("etag / 304", () => {
  it("304 is a clean success and refreshes the rate-limit window", async () => {
    vi.stubEnv("GITHUB_TOKEN", "t");
    const seen: Record<string, string>[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_u: unknown, init?: RequestInit) => {
        seen.push((init?.headers ?? {}) as Record<string, string>);
        return new Response(null, {
          status: 304,
          headers: {
            "x-ratelimit-limit": "5000",
            "x-ratelimit-remaining": "4999",
            "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 3600),
          },
        });
      }),
    );
    const guard = new HostGuard({ minSpacingMs: 0 });
    const res = await guard.fetch(
      "https://api.github.com/repos/a/b/releases",
      { headers: { "If-None-Match": '"etag-1"' } },
      { kind: "api" },
    );
    expect(res.ok).toBe(true);
    expect(res.status).toBe(304);
    expect(seen[0]!["If-None-Match"]).toBe('"etag-1"');
    const rl = guard.getGithubRateLimit();
    expect(rl?.limit).toBe(5000);
    expect(rl?.remaining).toBe(4999);
  });
});

// ---------------------------------------------------------------------------
// 4. 80% rate-limit budget
// ---------------------------------------------------------------------------
describe("80% rate budget", () => {
  it("blocks BEFORE the network call once remaining <= 20% of limit", async () => {
    vi.stubEnv("GITHUB_TOKEN", "t");
    let calls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        calls++;
        return jsonRes([], 200, {
          "x-ratelimit-limit": "5000",
          "x-ratelimit-remaining": "1000",
          "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 3000),
        });
      }),
    );
    const guard = new HostGuard({ minSpacingMs: 0 });
    const first = await guard.fetch(
      "https://api.github.com/repos/a/b",
      {},
      { kind: "api" },
    );
    expect(first.ok).toBe(true);
    expect(calls).toBe(1);
    const second = await guard.fetch(
      "https://api.github.com/repos/a/c",
      {},
      { kind: "api" },
    );
    expect(second.ok).toBe(false);
    expect(second.skipped).toBe("rate_budget_80pct");
    expect(second.retryAfterMs!).toBeGreaterThan(0);
    expect(calls).toBe(1); // zero network spend past the ceiling
    // Interval scales to spread the remaining budget across endpoints.
    guard.setActiveGithubEndpointCount(500);
    const iv = guard.effectivePollIntervalMs(
      "https://api.github.com/repos/a/b",
      "api",
      false,
    );
    expect(iv).toBeGreaterThan(30_000);
  });
});

// ---------------------------------------------------------------------------
// 5. Secondary rate-limit backoff
// ---------------------------------------------------------------------------
describe("secondary rate limit", () => {
  it("403 + x-ratelimit-remaining:0 → rate_limited backoff, not waf_block", async () => {
    vi.stubEnv("GITHUB_TOKEN", "t");
    let calls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        calls++;
        return jsonRes({ message: "abuse" }, 403, {
          "x-ratelimit-limit": "5000",
          "x-ratelimit-remaining": "0",
          "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 600),
        });
      }),
    );
    const guard = new HostGuard({ minSpacingMs: 0 });
    const res = await guard.fetch(
      "https://api.github.com/repos/a/b",
      {},
      { kind: "api" },
    );
    expect(res.ok).toBe(false);
    expect(res.reason).toBe("rate_limited");
    expect(res.retryAfterMs!).toBeGreaterThan(0);
    const again = await guard.fetch(
      "https://api.github.com/repos/a/b",
      {},
      { kind: "api" },
    );
    expect(again.skipped).toBe("backed_off");
    expect(calls).toBe(1);
  });

  it("403 with secondary-limit BODY and no headers → rate_limited", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response("You have exceeded a secondary rate limit", {
            status: 403,
          }),
      ),
    );
    const guard = new HostGuard({ minSpacingMs: 0, githubToken: "t" });
    const res = await guard.fetch(
      "https://api.github.com/repos/a/b",
      {},
      { kind: "api" },
    );
    expect(res.ok).toBe(false);
    expect(res.reason).toBe("rate_limited");
  });

  it("429 with Retry-After → rate_limited honoring retry-after", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response("slow down", {
            status: 429,
            headers: { "retry-after": "90" },
          }),
      ),
    );
    const guard = new HostGuard({ minSpacingMs: 0, githubToken: "t" });
    const res = await guard.fetch(
      "https://api.github.com/repos/a/b",
      {},
      { kind: "api" },
    );
    expect(res.ok).toBe(false);
    expect(res.reason).toBe("rate_limited");
    expect(res.retryAfterMs!).toBeGreaterThanOrEqual(89_000);
  });
});

// ---------------------------------------------------------------------------
// 6+7. Exact semver + prerelease matching
// ---------------------------------------------------------------------------
describe("exact semver matching", () => {
  it("v1.38.0-rc.1 exact — rejects rc.10, rc.11, rc.1x, rc.0, v1.38.0", () => {
    expect(versionMatchesTarget("v1.38.0-rc.1", "1.38.0-rc.1", false)).toBe(true);
    expect(versionMatchesTarget("v1.38.0-rc.10", "1.38.0-rc.1", false)).toBe(false);
    expect(versionMatchesTarget("v1.38.0-rc.11", "1.38.0-rc.1", false)).toBe(false);
    expect(versionMatchesTarget("v1.38.0-rc.1x", "1.38.0-rc.1", false)).toBe(false);
    expect(versionMatchesTarget("v1.38.0-rc.0", "1.38.0-rc.1", false)).toBe(false);
    expect(versionMatchesTarget("v1.38.0", "1.38.0-rc.1", false)).toBe(false);
    const p = parseSemver("v1.38.0-rc.1");
    expect(p).toMatchObject({ major: 1, minor: 38, patch: 0, prerelease: ["rc", 1] });
    // A matching-refs payload with ONLY rc.10 must yield NO event for rc.1.
    expect(
      compareSemver(parseSemver("v1.38.0-rc.1")!, parseSemver("v1.38.0")!),
    ).toBeLessThan(0);
  });

  it('semver "or later" — bun-v1.4.6 or later; prerelease < final', () => {
    expect(versionMatchesTarget("bun-v1.4.6", "1.4.6", true)).toBe(true);
    expect(versionMatchesTarget("bun-v1.4.7", "1.4.6", true)).toBe(true);
    expect(versionMatchesTarget("bun-v1.5.0", "1.4.6", true)).toBe(true);
    expect(versionMatchesTarget("bun-v1.4.5", "1.4.6", true)).toBe(false);
    expect(versionMatchesTarget("bun-v1.4.6-rc.1", "1.4.6", true)).toBe(false);
    expect(versionMatchesTarget("bun-v1.4.6-beta.0", "1.4.6", true)).toBe(false);
  });

  it("parseReleaseTarget — prerelease preserved + tagPrefix + orLater", () => {
    const t1 = parseReleaseTarget(
      makeMarket({
        question: "Will Kubernetes publish GitHub release v1.38.0-rc.1?",
        resolutionCriteria: "github.com/kubernetes/kubernetes v1.38.0-rc.1",
      }),
    );
    expect(t1).toMatchObject({
      version: "1.38.0-rc.1",
      rawToken: "v1.38.0-rc.1",
      orLater: false,
      tagPrefix: "v1.38.0-rc",
      wantsGithubRelease: true,
    });
    const t2 = parseReleaseTarget(
      makeMarket({
        question:
          "Will oven-sh/bun publish a GitHub release tagged bun-v1.4.6 or later?",
      }),
    );
    expect(t2).toMatchObject({
      version: "1.4.6",
      rawToken: "bun-v1.4.6",
      orLater: true,
      tagPrefix: "bun-v1.4",
      wantsGithubRelease: true,
    });
    const t3 = parseReleaseTarget(
      makeMarket({ question: "Will Kubernetes v1.37.4 be published?" }),
    );
    expect(t3).toMatchObject({ version: "1.37.4", tagPrefix: "v1.37" });
  });

  it("matchSoftwareRelease auto-detects ONLY from market text — no repo table", () => {
    expect(
      matchSoftwareRelease(
        makeMarket({
          question: "Will acme-co/widget ship release v1.37.4?",
          dataSources: ["https://github.com/acme-co/widget"],
        }),
      ),
    ).toEqual({ owner: "acme-co", repo: "widget", version: "1.37.4" });
    // Explicit owner/repo alongside "GitHub" (no full URL) still detected.
    expect(
      matchSoftwareRelease(
        makeMarket({
          question:
            "Will kubernetes/kubernetes publish a GitHub release v1.38.0-rc.1?",
        }),
      ),
    ).toEqual({ owner: "kubernetes", repo: "kubernetes", version: "1.38.0-rc.1" });
    // Bare product name without any repo/URL canNOT be detected — no table.
    expect(
      matchSoftwareRelease(
        makeMarket({ question: "Will Kubernetes v1.37.4 be released?" }),
      ),
    ).toBeNull();
    // Reserved GitHub paths are never treated as owner/repo.
    expect(
      matchSoftwareRelease(
        makeMarket({
          question: "Will v1.2.3 ship?",
          dataSources: ["https://github.com/orgs/someorg"],
        }),
      ),
    ).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// 8. UTC window checks + zero fetches after cutoff
// ---------------------------------------------------------------------------
describe("UTC window checks", () => {
  it("event strictly after listing & <= close passes; else fails", () => {
    const m = kubeRcMarket();
    const listed = Date.parse(m.listedAt);
    const closes = Date.parse(m.closesAt);
    const inWindow = evaluateReleaseTimestamp(
      new Date(listed + 3600e3).toISOString(),
      m,
      Date.now(),
    );
    expect(inWindow.valid).toBe(true);
    // Pre-listing event fails.
    const early = evaluateReleaseTimestamp(
      new Date(listed - 3600e3).toISOString(),
      m,
      Date.now(),
    );
    expect(early.valid).toBe(false);
    expect(early.afterListed).toBe(false);
    // Post-deadline event fails.
    const late = evaluateReleaseTimestamp(
      new Date(closes + 3600e3).toISOString(),
      m,
      Date.now(),
    );
    expect(late.valid).toBe(false);
    expect(late.withinDeadline).toBe(false);
  });

  it("pollWatchedSources makes ZERO fetch calls after the cutoff", async () => {
    const db = new DelphiDb(":memory:");
    const past = Date.now() - 3600e3;
    const m = kubeRcMarket();
    m.evidenceCutoffAt = new Date(past).toISOString();
    db.upsertMarket(m);
    db.upsertWatchedSource({
      marketAddress: m.address,
      url: "https://api.github.com/repos/kubernetes/kubernetes/releases?per_page=10",
      kind: "api",
    });
    let calls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        calls++;
        return jsonRes([]);
      }),
    );
    const triggers = await pollWatchedSources(db, [m], {
      cfg: { sourceWatcherEnabled: true } as unknown as Cfg,
      nowMs: Date.now(),
    });
    expect(triggers).toEqual([]);
    expect(calls).toBe(0);
    db.close();
  });
});

// ---------------------------------------------------------------------------
// 9. API timestamps — never fetch time
// ---------------------------------------------------------------------------
describe("API timestamps", () => {
  it("annotated tag → tagger.date; lightweight → committer.date; missing → null", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (u: unknown) => {
        const url = String(u);
        if (url.includes("/git/tags/sha-ann")) {
          return jsonRes({ tagger: { date: "2026-12-07T14:00:00Z" }, object: { sha: "c1", type: "commit" } });
        }
        if (url.includes("/commits/sha-lw")) {
          return jsonRes({ commit: { committer: { date: "2026-12-07T15:00:00Z" }, author: { date: "x" } } });
        }
        if (url.includes("/commits/sha-bad")) return jsonRes({});
        if (url.includes("/git/tags/sha-nodate")) {
          return jsonRes({ object: { sha: "c9", type: "commit" } });
        }
        return jsonRes({});
      }),
    );
    const guard = new HostGuard({ minSpacingMs: 0 });
    const ann = await resolveGithubTagTimestamp(
      { ref: "refs/tags/v1.38.0-rc.1", object: { sha: "sha-ann", type: "tag", url: "https://api.github.com/repos/k/k/git/tags/sha-ann" } },
      "k",
      "k",
      guard,
    );
    expect(ann).toBe("2026-12-07T14:00:00.000Z");
    expect(ann).not.toBe(new Date().toISOString());
    const lw = await resolveGithubTagTimestamp(
      { ref: "refs/tags/v1.38.0-rc.1", object: { sha: "sha-lw", type: "commit", url: "" } },
      "k",
      "k",
      guard,
    );
    expect(lw).toBe("2026-12-07T15:00:00.000Z");
    // Annotated tag with NO tagger.date and empty commit lookup → null
    // (NEVER fabricates the fetch time).
    const none = await resolveGithubTagTimestamp(
      { ref: "refs/tags/v1.38.0-rc.1", object: { sha: "sha-nodate", type: "tag", url: "https://api.github.com/repos/k/k/git/tags/sha-nodate" } },
      "k",
      "k",
      guard,
    );
    expect(none).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// 10+11. Note wording — tag-only vs release-published
// ---------------------------------------------------------------------------
describe("release-race note wording", () => {
  const baseEvent = (
    kind: ReleaseRaceEvent["kind"],
    ts: string,
  ): ReleaseRaceEvent => ({
    kind,
    version: "1.38.0-rc.1",
    tagName: "v1.38.0-rc.1",
    eventTimestampUtc: ts,
    sourceUrl:
      "https://github.com/kubernetes/kubernetes/releases/tag/v1.38.0-rc.1",
    verbatimQuote:
      kind === "tag_only"
        ? `git tag v1.38.0-rc.1 pushed at ${ts}`
        : `GitHub release v1.38.0-rc.1 published_at=${ts}`,
    repo: { owner: "kubernetes", repo: "kubernetes" },
    withinDeadline: true,
    afterListed: true,
  });

  it('tag-only note — "pushed at …; GitHub release not yet published" passes both gates', () => {
    const m = kubeRcMarket();
    const ts = new Date(Date.now() - 3600e3).toISOString();
    const note = buildReleaseRaceNote(m, baseEvent("tag_only", ts));
    expect(note).not.toBeNull();
    expect(note).toContain("tag v1.38.0-rc.1");
    expect(note).toContain("pushed at");
    expect(note).toContain("GitHub release not yet published");
    expect(note).toContain("Source: https://github.com/kubernetes/kubernetes/releases/tag/v1.38.0-rc.1");
    expect(note).not.toMatch(/release v1\.38\.0-rc\.1 was published/i);
    expect(containsUnfilledPlaceholder(note!)).toBe(false);
    expect(note!.length).toBeGreaterThanOrEqual(120);
    expect(note!.length).toBeLessThanOrEqual(1500);
    // TAG_PUSHED_POSITIVE_RE fires on the exact wording the builder emits.
    expect(TAG_PUSHED_POSITIVE_RE.test(note!)).toBe(true);
    const cand = {
      claim: note!.split(". ")[0],
      direction: "yes" as const,
      dateUtc: ts,
      sourceUrl: "https://github.com/kubernetes/kubernetes/releases/tag/v1.38.0-rc.1",
      note: note!,
    };
    expect(failsAbsenceAsProofCheck(m, cand)).toBe(false);
    expect(failsReleaseMarketCheck(m, cand)).toBe(false);
  });

  it("pure absence ('no tag yet; release not yet published') STILL fails both gates", () => {
    const m = kubeRcMarket();
    const cand = {
      claim: "No tag yet for v1.38.0-rc.1",
      direction: "yes" as const,
      dateUtc: new Date().toISOString(),
      sourceUrl: "https://github.com/kubernetes/kubernetes/releases",
      note: 'v1.38.0-rc.1 not yet released — checked git matching-refs: no tag exists; GitHub release not yet published. Source: https://github.com/kubernetes/kubernetes/releases — "v1.38.0-rc.1 absent as of 2026-12-07".',
    };
    expect(TAG_PUSHED_POSITIVE_RE.test(cand.note)).toBe(false);
    expect(failsAbsenceAsProofCheck(m, cand)).toBe(true);
    expect(failsReleaseMarketCheck(m, cand)).toBe(true);
  });

  it("release-published note wording passes all deterministic gates", () => {
    const m = kubeRcMarket();
    const ts = new Date(Date.now() - 3600e3).toISOString();
    const note = buildReleaseRaceNote(m, baseEvent("release_published", ts));
    expect(note).not.toBeNull();
    expect(note).toContain("GitHub release v1.38.0-rc.1 was published at");
    expect(note).toContain("(non-draft official release)");
    const cand = {
      claim: note!.split(". ")[0],
      direction: "yes" as const,
      dateUtc: ts,
      sourceUrl: "https://github.com/kubernetes/kubernetes/releases/tag/v1.38.0-rc.1",
      note: note!,
    };
    expect(failsAbsenceAsProofCheck(m, cand)).toBe(false);
    expect(failsReleaseMarketCheck(m, cand)).toBe(false);
  });

  it("draft release (draft:true) is NOT release_published; missing ts → null note", async () => {
    const m = kubeRcMarket();
    const guard = new HostGuard({ minSpacingMs: 0 });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (u: unknown) => {
        const url = String(u);
        if (url.includes("/releases/tags/")) {
          return jsonRes({ tag_name: "v1.38.0-rc.1", draft: true, published_at: null });
        }
        if (url.includes("/git/tags/")) {
          return jsonRes({ tagger: { date: "2026-12-07T14:00:00Z" } });
        }
        return jsonRes([]);
      }),
    );
    const ev = await detectReleaseEventFromPayload({
      market: m,
      url: "https://api.github.com/repos/kubernetes/kubernetes/git/matching-refs/tags/v1.38.0-rc",
      rawText: JSON.stringify([
        { ref: "refs/tags/v1.38.0-rc.1", object: { sha: "s1", type: "tag", url: "https://api.github.com/repos/kubernetes/kubernetes/git/tags/s1" } },
      ]),
      guard,
    });
    // draft:true → tag_only, never release_published.
    expect(ev?.kind).toBe("tag_only");
    // A note with no API timestamp can never be built.
    expect(
      buildReleaseRaceNote(m, { ...baseEvent("tag_only", ""), eventTimestampUtc: "" }),
    ).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// 12. Late-skip via pot drop
// ---------------------------------------------------------------------------
describe("late-skip via pot drop", () => {
  it("skips when pot dropped after event & no distinct new fact; allows new facts", () => {
    // Pot dropped $0.75 after event vs baseline → skip.
    expect(
      shouldSkipLateReleaseEvent({
        potTotalUsd: 20,
        potRemainingUsd: 19.25,
        potBeforeEventUsd: 20,
        hasDistinctNewFact: false,
      }),
    ).toBe(true);
    // Same drop but this IS a distinct new fact → never skip.
    expect(
      shouldSkipLateReleaseEvent({
        potTotalUsd: 20,
        potRemainingUsd: 19.25,
        potBeforeEventUsd: 20,
        hasDistinctNewFact: true,
      }),
    ).toBe(false);
    // No baseline: pot drained >= $2 total → skip.
    expect(
      shouldSkipLateReleaseEvent({
        potTotalUsd: 20,
        potRemainingUsd: 17,
        potBeforeEventUsd: null,
        hasDistinctNewFact: false,
      }),
    ).toBe(true);
    // Small/no drain → keep racing.
    expect(
      shouldSkipLateReleaseEvent({
        potTotalUsd: 20,
        potRemainingUsd: 19.9,
        potBeforeEventUsd: 20,
        hasDistinctNewFact: false,
      }),
    ).toBe(false);
    expect(
      shouldSkipLateReleaseEvent({
        potTotalUsd: 20,
        potRemainingUsd: 19,
        potBeforeEventUsd: null,
        hasDistinctNewFact: false,
      }),
    ).toBe(false);
  });

  // --- handleReleaseRaceTrigger integration --------------------------------
  const relUrl =
    "https://api.github.com/repos/kubernetes/kubernetes/releases?per_page=10";

  const mkRaceDeps = (m: CompetitionMarket, db: DelphiDb) => {
    const submitEvidence = vi.fn(
      async (_a: { note?: string }) => ({ submission: { id: "s-1" } }),
    );
    const deps = {
      db,
      cfg: {
        dryRun: false,
        artifactsDir: mkdtempSync(join(tmpdir(), "rr-")),
      } as unknown as Cfg,
      delphi: {
        getLimits: async () => ({ data: { submitsLeftThisHour: 9 } }),
        getEntryState: async () => ({
          data: {
            canSubmit: true,
            remainingOnMarket: 1,
            judgementPotRemainingBaseUnits: "15000000",
          },
        }),
        submitEvidence,
      },
      router: {
        checkGateJson: vi.fn(async () => ({
          data: {
            source_supports_fact: true,
            exact_entity_match: true,
            exact_event_match: true,
            matches_resolution_criteria: 0.95,
            adds_new_fact: true,
            likely_duplicate: false,
            adds_material_value: true,
            expected_verdict: "paid",
            confidence: 0.95,
          },
          provider: "gemini_lite",
        })),
        writeJson: vi.fn(async () => null),
      },
    } as unknown as import("../src/pipeline/researcher.js").ResearchDeps;
    return { deps, submitEvidence };
  };

  const stubReadableGhPage = (tsList: string[]) => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (u: unknown) => {
        const url = String(u);
        if (url.startsWith("https://github.com/")) {
          const page = `<html><body><main><h1>Kubernetes release v1.38.0-rc.1</h1>
<p>GitHub release v1.38.0-rc.1 was published at ${tsList.join(" ")} UTC
non-draft official release Direct quote published_at Source upstream
release-pipeline evidence exact target version signed annotated tag
object exists upstream Measured resolution criteria Kubernetes.</p></main></body></html>`;
          return new Response(page, {
            status: 200,
            headers: { "content-type": "text/html; charset=utf-8" },
          });
        }
        return jsonRes({});
      }),
    );
  };

  const insertSnapshot = (db: DelphiDb, addr: string, iso: string, rem: string) => {
    const inner = (db as unknown as {
      db: { prepare: (q: string) => { run: (...a: unknown[]) => unknown } };
    }).db;
    inner
      .prepare(
        `INSERT INTO market_snapshots (captured_at, market_address, judgement_remaining) VALUES (?,?,?)`,
      )
      .run(iso, addr, rem);
  };

  const releasePayload = (pubTs: string) =>
    JSON.stringify([
      {
        tag_name: "v1.38.0-rc.1",
        draft: false,
        published_at: pubTs,
        html_url:
          "https://github.com/kubernetes/kubernetes/releases/tag/v1.38.0-rc.1",
      },
    ]);

  it("(a) late release_published with post-event pot drop → skipped (no prior tag_only)", async () => {
    const nowMs = Date.now();
    const pubTs = new Date(nowMs - 20 * 60e3).toISOString();
    const m = kubeRcMarket(nowMs);
    m.potsRemaining = { ...m.potsRemaining, judgement: "15000000" };
    const db = new DelphiDb(":memory:");
    db.upsertMarket(m);
    // Full pot just BEFORE the event; $5 drained since.
    insertSnapshot(
      db,
      m.address,
      new Date(Date.parse(pubTs) - 60e3).toISOString(),
      "20000000",
    );
    stubReadableGhPage([pubTs]);
    const { deps, submitEvidence } = mkRaceDeps(m, db);
    const handled = await handleReleaseRaceTrigger(
      deps,
      m,
      { url: relUrl, text: releasePayload(pubTs), detectedAtMs: Date.now() },
      new HostGuard({ minSpacingMs: 0 }),
      { matchCriteria: async () => 0.95, mainstreamHeadlines: async () => [], nowMs: Date.parse(pubTs) + 90e3 },
    );
    expect(handled).toBe(true);
    expect(
      db.getState(
        `release_event_seen_${m.address}_release_published_v1.38.0-rc.1`,
      ),
    ).toBe("pot_dropped");
    expect(submitEvidence).not.toHaveBeenCalled();
  });

  it("(b) release_published after our own tag_only → NOT skipped", async () => {
    const nowMs = Date.now();
    const pubTs = new Date(nowMs - 20 * 60e3).toISOString();
    const m = kubeRcMarket(nowMs);
    m.potsRemaining = { ...m.potsRemaining, judgement: "15000000" };
    const db = new DelphiDb(":memory:");
    db.upsertMarket(m);
    insertSnapshot(
      db,
      m.address,
      new Date(Date.parse(pubTs) - 60e3).toISOString(),
      "20000000",
    );
    // Our tag_only submit already landed for this exact tag.
    db.setState(
      `release_event_seen_${m.address}_tag_only_v1.38.0-rc.1`,
      "submitted",
    );
    stubReadableGhPage([pubTs]);
    const { deps, submitEvidence } = mkRaceDeps(m, db);
    const handled = await handleReleaseRaceTrigger(
      deps,
      m,
      { url: relUrl, text: releasePayload(pubTs), detectedAtMs: Date.now() },
      new HostGuard({ minSpacingMs: 0 }),
      { matchCriteria: async () => 0.95, mainstreamHeadlines: async () => [], nowMs: Date.parse(pubTs) + 90e3 },
    );
    expect(handled).toBe(true);
    expect(submitEvidence).toHaveBeenCalledTimes(1);
  });

  it("(c) pot drained BEFORE the event (snapshot) → fresh event NOT falsely skipped", async () => {
    const nowMs = Date.now();
    const pubTs = new Date(nowMs - 20 * 60e3).toISOString();
    const m = kubeRcMarket(nowMs);
    m.potsRemaining = { ...m.potsRemaining, judgement: "15000000" };
    const db = new DelphiDb(":memory:");
    db.upsertMarket(m);
    // Baseline says $20, but the $5 drain happened 3h BEFORE published_at —
    // the snapshot-at-event (15) equals current (15): no post-event drop.
    db.setState(`release_pot_baseline_${m.address}`, "20");
    insertSnapshot(
      db,
      m.address,
      new Date(Date.parse(pubTs) - 3 * 3600e3).toISOString(),
      "15000000",
    );
    stubReadableGhPage([pubTs]);
    const { deps, submitEvidence } = mkRaceDeps(m, db);
    const handled = await handleReleaseRaceTrigger(
      deps,
      m,
      { url: relUrl, text: releasePayload(pubTs), detectedAtMs: Date.now() },
      new HostGuard({ minSpacingMs: 0 }),
      { matchCriteria: async () => 0.95, mainstreamHeadlines: async () => [], nowMs: Date.parse(pubTs) + 90e3 },
    );
    expect(handled).toBe(true);
    expect(submitEvidence).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// 13. End-to-end Kubernetes v1.38.0-rc.1 replay — tag → release 2h30m later
// ---------------------------------------------------------------------------
describe("end-to-end kubernetes v1.38.0-rc.1 replay", () => {
  it("tag-detected → submit <1000ms, then release_published submits distinctly", async () => {
    const nowMs = Date.now();
    // Real K8s-style timeline: tag pushed at T, release published T+2h30m.
    // Detection happens ~90s after each event (inside the 30m raced-feed
    // staleness window), simulated via trigger.detectedAtMs + deps.nowMs —
    // wall-clock detect→submit latency is still measured for real.
    const tagTs = new Date(nowMs - 3 * 3600e3).toISOString();
    const pubTs = new Date(Date.parse(tagTs) + 2.5 * 3600e3).toISOString();
    const tagDetectMs = Date.parse(tagTs) + 90_000;
    const pubDetectMs = Date.parse(pubTs) + 90_000;
    const m = kubeRcMarket(nowMs);

    const db = new DelphiDb(":memory:");
    db.upsertMarket(m);
    db.setState(`release_pot_baseline_${m.address}`, "20");

    // Phase flag: refs list gains rc.1 in phase>=1; /releases/tags/ answers
    // 404 until phase 3 when the release is published.
    let phase = 1;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (u: unknown) => {
        const url = String(u);
        if (url.includes("/git/matching-refs/")) {
          const refs = [
            { ref: "refs/tags/v1.38.0-rc.0", object: { sha: "old", type: "tag", url: "https://api.github.com/x" } },
          ];
          if (phase >= 1) {
            refs.push({
              ref: "refs/tags/v1.38.0-rc.1",
              object: {
                sha: "sha-rc1",
                type: "tag",
                url: "https://api.github.com/repos/kubernetes/kubernetes/git/tags/sha-rc1",
              },
            });
          }
          return jsonRes(refs);
        }
        if (url.includes("/git/tags/sha-rc1")) {
          return jsonRes({
            tagger: { date: tagTs },
            object: { sha: "commit-rc1", type: "commit" },
          });
        }
        if (url.includes("/releases/tags/v1.38.0-rc.1")) {
          return phase >= 3
            ? jsonRes({
                tag_name: "v1.38.0-rc.1",
                draft: false,
                published_at: pubTs,
                html_url:
                  "https://github.com/kubernetes/kubernetes/releases/tag/v1.38.0-rc.1",
              })
            : jsonRes({ message: "Not Found" }, 404);
        }
        if (url.includes("/releases?")) {
          return phase >= 3
            ? jsonRes([
                { tag_name: "v1.38.0-rc.1", draft: false, published_at: pubTs, name: "v1.38.0-rc.1" },
              ])
            : jsonRes([]);
        }
        if (url.includes("/commits/")) {
          return jsonRes({ commit: { committer: { date: tagTs }, author: { date: tagTs } } });
        }
        // Judge-readability fetch of the cited github.com release page —
        // serve a readable HTML page carrying the note's key terms so the
        // check returns plain_http_ok without a Playwright screenshot.
        if (url.startsWith("https://github.com/")) {
          const page = `<!doctype html><html><body><main>
<h1>Kubernetes release v1.38.0-rc.1</h1>
<p>Git tag v1.38.0-rc.1 was pushed at ${tagTs} UTC; GitHub release not yet published.
GitHub release v1.38.0-rc.1 was published at ${pubTs} UTC (non-draft official release).
Direct quote git tag v1.38.0-rc.1 pushed at ${tagTs} GitHub release published_at ${pubTs}.
Source upstream release-pipeline evidence exact target version 1.38.0-rc.1 signed annotated
tag object exists upstream. Measured against the resolution criteria Kubernetes GitHub
release tag published pushed Source Direct Kubernetes releases.</p>
</main></body></html>`;
          return new Response(page, {
            status: 200,
            headers: { "content-type": "text/html; charset=utf-8" },
          });
        }
        if (url.includes("/milestones") || url.includes("labels=release-blocker") || url.includes("/branches") || url.includes("search/issues")) {
          return jsonRes(Array.isArray([]) ? [] : {});
        }
        return jsonRes({});
      }),
    );

    const writeJson = vi.fn(async () => null);
    const checkGateJson = vi.fn(async () => ({
      data: {
        source_supports_fact: true,
        exact_entity_match: true,
        exact_event_match: true,
        matches_resolution_criteria: 0.95,
        adds_new_fact: true,
        likely_duplicate: false,
        adds_material_value: true,
        expected_verdict: "paid",
        confidence: 0.95,
      },
      provider: "gemini_lite",
    }));
    const submitEvidence = vi.fn(
      async (_args: { note?: string; links?: string[] }) => ({
        submission: { id: "sub-1", status: "queued" },
      }),
    );
    const deps = {
      db,
      cfg: {
        dryRun: false,
        artifactsDir: mkdtempSync(join(tmpdir(), "rr-")),
      } as unknown as Cfg,
      delphi: {
        getLimits: async () => ({ data: { submitsLeftThisHour: 9 } }),
        getEntryState: async () => ({
          data: {
            canSubmit: true,
            remainingOnMarket: 1,
            judgementPotRemainingBaseUnits: "20000000",
          },
        }),
        submitEvidence,
      },
      router: { checkGateJson, writeJson },
    } as unknown as import("../src/pipeline/researcher.js").ResearchDeps;

    const guard = new HostGuard({ minSpacingMs: 0, githubToken: "t" });
    const refsUrl =
      "https://api.github.com/repos/kubernetes/kubernetes/git/matching-refs/tags/v1.38.0-rc";

    // --- Poll 1: baseline refs, NO rc.1 → no event ------------------------
    phase = 0;
    const raw1 = await (await globalThis.fetch(refsUrl)).text();
    expect(
      await detectReleaseEventFromPayload({
        market: m,
        url: refsUrl,
        rawText: raw1,
        guard,
        nowMs,
      }),
    ).toBeNull();

    // --- Poll 2: rc.1 tag pushed, release still 404 → tag_only submit -----
    phase = 1;
    const raw2 = await (await globalThis.fetch(refsUrl)).text();
    const t0 = Date.now();
    const handled2 = await handleReleaseRaceTrigger(
      deps,
      m,
      { url: refsUrl, text: raw2, detectedAtMs: tagDetectMs },
      guard,
      {
        matchCriteria: async () => 0.95,
        mainstreamHeadlines: async () => [],
        nowMs: tagDetectMs,
      },
    );
    const detectToSubmitMs = Date.now() - t0;
    expect(handled2).toBe(true);
    expect(detectToSubmitMs).toBeLessThan(1000);
    expect(submitEvidence).toHaveBeenCalledTimes(1);
    const note1 = submitEvidence.mock.calls[0]![0]!.note as string;
    expect(note1).toContain(`Git tag v1.38.0-rc.1 was pushed at ${tagTs}`);
    expect(note1).toContain("GitHub release not yet published");
    expect(note1).not.toContain("release v1.38.0-rc.1 was published");
    // ZERO LLM writer calls — deterministic note fill only.
    expect(writeJson).not.toHaveBeenCalled();
    expect(db.getState("last_release_race_latency_ms")).not.toBeNull();
    expect(Number(db.getState("last_release_race_latency_ms"))).toBeLessThan(1000);

    // --- Poll 3: non-draft release published → second distinct submit ------
    phase = 3;
    const raw3 = await (await globalThis.fetch(refsUrl)).text();
    const handled3 = await handleReleaseRaceTrigger(
      deps,
      m,
      { url: refsUrl, text: raw3, detectedAtMs: pubDetectMs },
      guard,
      {
        matchCriteria: async () => 0.95,
        mainstreamHeadlines: async () => [],
        nowMs: pubDetectMs,
      },
    );
    expect(handled3).toBe(true);
    expect(submitEvidence).toHaveBeenCalledTimes(2);
    const note2 = submitEvidence.mock.calls[1]![0]!.note as string;
    expect(note2).toContain(`GitHub release v1.38.0-rc.1 was published at ${pubTs}`);
    expect(writeJson).not.toHaveBeenCalled();

    // Re-firing the same event is a no-op (seen-key dedupe).
    const handled4 = await handleReleaseRaceTrigger(
      deps,
      m,
      { url: refsUrl, text: raw3, detectedAtMs: Date.now() },
      guard,
      { matchCriteria: async () => 0.95, mainstreamHeadlines: async () => [] },
    );
    expect(handled4).toBe(true);
    expect(submitEvidence).toHaveBeenCalledTimes(2);
    db.close();
  });
});

// ---------------------------------------------------------------------------
// Watcher wiring — discovery + drafts + leading signals
// ---------------------------------------------------------------------------
describe("watcher wiring", () => {
  it("release markets get 6 slots + all 4 GitHub endpoints + pot baseline", () => {
    const db = new DelphiDb(":memory:");
    const m = kubeRcMarket();
    expect(maxWatchedForMarket(m)).toBe(6);
    const urls = discoverWatchedSourcesForMarket(m, db);
    expect(urls).toContain(
      "https://api.github.com/repos/kubernetes/kubernetes/git/matching-refs/tags/v1.38.0-rc",
    );
    expect(urls).toContain(
      "https://api.github.com/repos/kubernetes/kubernetes/releases?per_page=10",
    );
    expect(urls).toContain("https://github.com/kubernetes/kubernetes/releases.atom");
    expect(urls.some((u) => u.includes("/pulls?state=closed"))).toBe(true);
    expect(db.getState(`release_pot_baseline_${m.address}`)).toBe("20");
    expect(prepareReleaseRaceDraftsForMarket(m, db)).toBe(1);
    db.close();
  });

  it("non-release markets keep the 4-slot cap", () => {
    expect(maxWatchedForMarket(makeMarket())).toBe(4);
  });

  it("extractLeadingReleaseSignals — merged release/changelog PRs only", () => {
    const pulls = JSON.stringify([
      { number: 1, title: "cut v1.38.0-rc.1 release", merged_at: "2026-12-07T00:00:00Z", html_url: "u" },
      { number: 2, title: "fix flaky test", merged_at: "2026-12-07T00:00:00Z", html_url: "u" },
      { number: 3, title: "changelog for v1.38.0", merged_at: null, html_url: "u" },
    ]);
    const sig = extractLeadingReleaseSignals(pulls, "1.38.0-rc.1");
    expect(sig.map((s) => s.number)).toEqual([1]);
    expect(extractLeadingReleaseSignals("not json", "1.38.0-rc.1")).toEqual([]);
  });

  it("findVersionOnReleasePage — prerelease exact + orLater on JSON index", () => {
    const idx = JSON.stringify([
      { version: "v1.37.0", date: "2026-12-04" },
      { version: "v1.38.0-rc.10", date: "2026-12-05" },
    ]);
    expect(findVersionOnReleasePage(idx, "1.38.0-rc.1", false)).toBeNull();
    expect(findVersionOnReleasePage(idx, "1.38.0-rc.1", true)?.version).toBe(
      "v1.38.0-rc.10",
    );
  });
});
