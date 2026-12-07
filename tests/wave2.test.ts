import { describe, expect, it, vi, afterEach } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DelphiDb } from "../src/db/sqlite.js";
import type { ProviderRouter } from "../src/llm/providerRouter.js";
import {
  drainSubmitQueue,
  gatherPrimaryContent,
  runResearchCycle,
} from "../src/pipeline/researcher.js";
import {
  closeWarmBrowser,
  fetchPageContent,
} from "../src/sources/playwrightFetch.js";
import { rankOpenMarkets } from "../src/delphi/markets.js";
import { getDelphiPrivateDashboard } from "../src/web/data.js";
import {
  fetchSoftwareRelease,
  matchSoftwareRelease,
} from "../src/sources/recipes/softwareReleases.js";
import { replayUrlCache } from "../src/pipeline/urlCacheReplay.js";
import type { DelphiEvidenceClient } from "../src/delphi/client.js";
import type { Config } from "../src/config/env.js";
import type { MarketRanking } from "../src/types.js";
import { makeMarket } from "./helpers.js";

// ---------------------------------------------------------------------------
// Playwright mock — a fake warm browser that records launches + exposes the
// disconnected handler so tests can simulate a crash.
// ---------------------------------------------------------------------------
const pw = vi.hoisted(() => {
  const browsers: {
    connected: boolean;
    handlers: Record<string, () => void>;
  }[] = [];
  const makeBrowser = () => {
    const handlers: Record<string, () => void> = {};
    const b = {
      connected: true,
      handlers,
      on: (evt: string, fn: () => void) => {
        handlers[evt] = fn;
      },
      isConnected: () => b.connected,
      newContext: async () => ({
        newPage: async () => ({
          goto: async () => undefined,
          waitForTimeout: async () => undefined,
          evaluate: async () => "rendered body text",
          screenshot: async () => undefined,
          url: () => "http://x.test/final",
        }),
        close: async () => undefined,
      }),
      close: async () => {
        b.connected = false;
      },
    };
    browsers.push(b);
    return b;
  };
  return { browsers, makeBrowser };
});
vi.mock("playwright", () => ({
  chromium: { launch: async () => pw.makeBrowser() },
}));

const cfgStub = (over: Partial<Config> = {}) =>
  ({
    dryRun: true,
    artifactsDir: mkdtempSync(join(tmpdir(), "w2-art-")),
    ...over,
  }) as Config;

const rankingStub = (over: Partial<MarketRanking> = {}): MarketRanking => ({
  eligible: true,
  score: 10,
  priorityTier: 1,
  isNewMarket: false,
  isUrgentCutoff: false,
  hoursToCutoff: 48,
  judgementRemainingUsd: 10,
  ...over,
});

function judgedSubmission(
  db: DelphiDb,
  marketAddress: string,
  bounty: string,
  extra: {
    sourceType?: string;
    sourceLanguage?: string;
    marketCategory?: string;
    verdict?: string;
  } = {},
): void {
  const delphiId = `d-${marketAddress.slice(2, 8)}-${Math.random().toString(36).slice(2, 8)}`;
  db.recordSubmission({
    delphiId,
    marketAddress,
    direction: "yes",
    note: `note for ${marketAddress.slice(0, 10)} ${delphiId}`,
    status: "judged",
    sourceType: extra.sourceType,
    sourceLanguage: extra.sourceLanguage,
    marketCategory: extra.marketCategory,
  });
  db.updateSubmissionByDelphiId(delphiId, {
    status: "judged",
    verdict: extra.verdict ?? "accepted",
    bountyAmount: bounty,
    judged: true,
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// H6 — speed: immediate dispatch, page caching, warm browser.
// ---------------------------------------------------------------------------
describe("H6 speed", () => {
  it("queued_ready dispatches inside the cycle — submitted with last_submit_latency_ms < 1s", async () => {
    const db = new DelphiDb(":memory:");
    const fresh = new Date(Date.now() - 2 * 3600e3).toISOString();
    const pageUrl = "https://cityhall.example.gov/records/harbor-lease";
    const market = makeMarket({
      address: "0x" + "d".repeat(40),
      category: "cities_local",
      question:
        "Will the Example City Council publish the harbor lease decision by December 11, 2026?",
      resolutionCriteria:
        "Resolves YES if the council record shows the harbor lease decision was published on or before December 11, 2026.",
      dataSources: ["https://cityhall.example.gov/records"],
    });
    db.upsertMarket(market);
    const pageHtml =
      `<html><body><article>` +
      "official council record: the harbor lease decision was approved and published. ".repeat(
        12,
      ) +
      `</article></body></html>`;
    const fetchMock = vi.fn(async (input: unknown) => {
      const u = String(input);
      if (u.includes("sx.test")) {
        return new Response(
          JSON.stringify({
            results: [
              { title: "Council record", url: pageUrl, content: "snippet" },
            ],
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (u.includes("news.google.com")) {
        return new Response(
          `<rss><channel><item><title>Unrelated headline</title>` +
            `<link>https://news.example.com/x</link><pubDate>${fresh}</pubDate></item></channel></rss>`,
          { headers: { "content-type": "application/rss+xml" } },
        );
      }
      if (u.includes("api.github.com") || u.endsWith(".json")) {
        return new Response(JSON.stringify([]), {
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(pageHtml, {
        headers: { "content-type": "text/html" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const router = {
      generateGateJson: vi.fn(async (_p: string, o?: { label?: string }) => {
        if (o?.label === "fact_check_criteria") {
          return { data: { matches_resolution_criteria: 0.9 }, provider: "gemini_lite" };
        }
        if (o?.label === "exact_subject") {
          return { data: { exact_entity_match: true, exact_event_match: true, confidence: 0.95 }, provider: "gemini_lite" };
        }
        if (o?.label === "minimum_value") {
          return { data: { adds_material_value: true, expected_verdict: "paid", confidence: 0.95 }, provider: "gemini_lite" };
        }
        return { data: { adds_new_fact: true, likely_duplicate: false, confidence: 0.95 }, provider: "gemini_lite" };
      }),
      generateReaderJson: vi.fn(
        async (_p: string, o?: { label?: string }) => {
          if (o?.label === "plan") {
            return {
              data: {
                localQueries: ["council harbor lease decision record"],
                englishQueries: [],
              },
              provider: "gemini_lite",
            };
          }
          if (o?.label === "fact_check_criteria") {
            return {
              data: { matches_resolution_criteria: 0.9 },
              provider: "gemini_lite",
            };
          }
          return {
            data: {
              candidates: [
                {
                  claim:
                    `The Example City Council published the harbor lease decision ` +
                    `record on the official site on ${fresh.slice(0, 10)}`,
                  dateUtc: fresh,
                  direction: "yes",
                  sourceUrl: pageUrl,
                  sourceTitle: "Council record",
                  publisher: "Example City",
                  originalQuote: "the harbor lease decision was approved",
                  englishQuote: "the harbor lease decision was approved",
                  isLocalLanguage: false,
                  appearsInDataSources: false,
                  appearsInMainstreamNews: false,
                  passesPreFilter: true,
                  sourceType: "council_records",
                },
              ],
            },
            provider: "gemini_lite",
          };
        },
      ),
      writeNoteJson: vi.fn(async () => ({
        data: {
          note:
            "Dated fact: the council published the harbor lease decision " +
            `record on the official city site on ${fresh.slice(0, 10)}. ` +
            "Primary source: official record, published recently. This " +
            "addresses the resolution criteria named in the market question.",
          summaryOneLine: "council published record",
        },
        provider: "gemini_lite",
      })),
    } as unknown as ProviderRouter;

    const submitSpy = vi.fn(async () => ({
      submission: { id: "s-1", status: "queued" },
    }));
    const delphi = {
      getLimits: vi.fn(async () => ({
        data: { submitsLeftThisHour: 5, submitsPerHour: 5 },
      })),
      getEntryState: vi.fn(async () => ({
        data: {
          canSubmit: true,
          remainingOnMarket: 3,
          judgementPotRemainingBaseUnits: "5000000",
        },
      })),
      listSubmissions: vi.fn(async () => ({ data: { items: [] } })),
      submitEvidence: submitSpy,
    } as unknown as DelphiEvidenceClient;

    await runResearchCycle(
      [{ market, ranking: rankingStub() }],
      {
        db,
        cfg: cfgStub({ dryRun: false, searxngUrl: "http://sx.test/" }),
        delphi,
        router,
      },
      { concurrency: 1 },
    );
    // The immediate drain is fire-and-forget — poll for the submission.
    const raw = (db as unknown as { db: import("better-sqlite3").Database })
      .db;
    let status = "";
    for (let i = 0; i < 60 && status !== "submitted"; i++) {
      await new Promise((r) => setTimeout(r, 50));
      status =
        (
          raw
            .prepare(
              "SELECT status FROM candidates ORDER BY id DESC LIMIT 1",
            )
            .get() as { status: string } | undefined
        )?.status ?? "";
    }
    expect(status).toBe("submitted");
    expect(submitSpy).toHaveBeenCalled();
    const latency = Number(db.getState("last_submit_latency_ms"));
    expect(latency).toBeGreaterThanOrEqual(0);
    expect(latency).toBeLessThan(1000);
    db.close();
  }, 20_000);

  it("drainSubmitQueue in-flight guard prevents concurrent double-submit", async () => {
    const db = new DelphiDb(":memory:");
    const market = makeMarket({ address: "0x" + "e".repeat(40) });
    db.upsertMarket(market);
    const scores = {
      novelty: 9,
      relevance: 9,
      sourceStrength: 9,
      overall: 9,
      direction: "yes" as const,
      contradictsStrongOdds: false,
      safetyPassed: true,
    };
    db.insertCandidate({
      marketAddress: market.address,
      direction: "yes",
      note: "guarded note",
      status: "queued_ready",
      queuePriority: 10,
      scores,
    });
    // A slow submit keeps the first drain in-flight while a second drain
    // fires — the guard must make the second call a no-op.
    let resolveSubmit: (() => void) | null = null;
    const submitSpy = vi.fn(
      () =>
        new Promise<{ submission: { id: string; status: string } }>((res) => {
          resolveSubmit = () => res({ submission: { id: "s", status: "queued" } });
        }),
    );
    const delphi = {
      getLimits: vi.fn(async () => ({
        data: { submitsLeftThisHour: 5, submitsPerHour: 5 },
      })),
      getEntryState: vi.fn(async () => ({
        data: {
          canSubmit: true,
          remainingOnMarket: 3,
          judgementPotRemainingBaseUnits: "5000000",
        },
      })),
      submitEvidence: submitSpy,
    } as unknown as DelphiEvidenceClient;
    const deps = {
      db,
      cfg: cfgStub({ dryRun: false }),
      delphi,
    };
    const first = drainSubmitQueue(deps, { utcMinute: 40 });
    // Let the first drain get underway, then fire a concurrent one.
    await new Promise((r) => setTimeout(r, 20));
    const second = await drainSubmitQueue(deps, { utcMinute: 40 });
    expect(second).toBe(0);
    resolveSubmit!();
    expect(await first).toBe(1);
    expect(submitSpy).toHaveBeenCalledTimes(1);
    db.close();
  });

  it("gatherPrimaryContent caches fetched pages — second call makes zero network fetches", async () => {
    const db = new DelphiDb(":memory:");
    const market = makeMarket({ dataSources: [] });
    const pageUrl = "https://example.gov/record-one";
    const pageHtml = `<p>${"council record content block ".repeat(40)}</p>`;
    const fetchMock = vi.fn(async (input: unknown) => {
      const u = String(input);
      if (u.includes("sx.test")) {
        return new Response(
          JSON.stringify({
            results: [{ title: "t", url: pageUrl, content: "s" }],
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      return new Response(pageHtml, {
        headers: { "content-type": "text/html" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    const deps = { db, cfg: cfgStub({ searxngUrl: "http://sx.test/" }) };
    const plan = { localQueries: ["example gov record"], englishQueries: [] };
    const first = await gatherPrimaryContent(
      market,
      plan as never,
      [],
      deps as never,
    );
    expect(first).toContain(pageUrl);
    const callsAfterFirst = fetchMock.mock.calls.length;
    expect(callsAfterFirst).toBeGreaterThan(0);
    const second = await gatherPrimaryContent(
      market,
      plan as never,
      [],
      deps as never,
    );
    expect(second).toContain(pageUrl);
    // search_cache + url_cache serve everything — zero new fetches.
    expect(fetchMock.mock.calls.length).toBe(callsAfterFirst);
    db.close();
  });

  it("warm Chromium reuses one instance and auto-recovers after disconnect", async () => {
    const dir = mkdtempSync(join(tmpdir(), "w2-pw-"));
    await fetchPageContent("http://x.test/a", {
      captureScreenshot: true,
      artifactsDir: dir,
    });
    await fetchPageContent("http://x.test/b", {
      captureScreenshot: true,
      artifactsDir: dir,
    });
    expect(pw.browsers).toHaveLength(1); // warm reuse, no relaunch
    // Simulate a crash: disconnect clears the singleton; next render relaunches.
    pw.browsers[0].connected = false;
    pw.browsers[0].handlers["disconnected"]?.();
    await fetchPageContent("http://x.test/c", {
      captureScreenshot: true,
      artifactsDir: dir,
    });
    expect(pw.browsers).toHaveLength(2);
    await closeWarmBrowser();
    expect(pw.browsers[1].connected).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// C4 — software release: tag URL, tag timestamp, positive deadline.
// ---------------------------------------------------------------------------
describe("C4 softwareReleases", () => {
  it("target tag hit -> /releases/tag/<tag> sourceUrl + tag published_at + positive daysToDeadline", async () => {
    const market = makeMarket({
      category: "releases_standards",
      question:
        "Will acme-co/widget ship release v1.37.4 (in development since January 2025) by December 15, 2026?",
      resolutionCriteria:
        "Resolves YES if github.com/acme-co/widget publishes release v1.37.4.",
      dataSources: ["https://github.com/acme-co/widget"],
      closesAt: new Date(Date.now() + 8 * 86400e3).toISOString(),
      evidenceCutoffAt: new Date(Date.now() + 6 * 86400e3).toISOString(),
      listedAt: new Date(Date.now() - 48 * 3600e3).toISOString(),
    });
    const p = matchSoftwareRelease(market);
    expect(p).toEqual({
      owner: "acme-co",
      repo: "widget",
      version: "1.37.4",
    });
    const tagAt = "2026-12-06T10:00:00Z";
    const fetchMock = vi.fn(async (input: unknown) => {
      const u = String(input);
      const json = (v: unknown) =>
        new Response(JSON.stringify(v), {
          headers: { "content-type": "application/json" },
        });
      if (u.includes("/releases?")) {
        return json([
          { tag_name: "v1.37.4", published_at: tagAt, name: "r" },
          {
            tag_name: "v1.37.3",
            published_at: "2026-10-01T00:00:00Z",
            name: "r",
          },
        ]);
      }
      if (u.includes("/search/issues")) {
        return json({
          items: [
            {
              number: 7,
              title: "old tracking issue",
              state: "open",
              updated_at: "2025-01-01T00:00:00Z",
              created_at: "2025-01-01T00:00:00Z",
            },
          ],
        });
      }
      return json([]);
    });
    vi.stubGlobal("fetch", fetchMock);
    const dir = mkdtempSync(join(tmpdir(), "w2-rel-"));
    const [res] = await fetchSoftwareRelease(market, p!, dir);
    expect(res.sourceUrl).toBe(
      "https://github.com/acme-co/widget/releases/tag/v1.37.4",
    );
    // Tag timestamp, never the stale issue's updated_at.
    expect(res.sourceUpdatedAtUtc).toBe("2026-12-06T10:00:00.000Z");
    const m = /days_to_deadline=(-?\d+(?:\.\d+)?)/.exec(
      res.mathSummary ?? "",
    );
    expect(m).toBeTruthy();
    // Positive even though a past window-start date appears in the question.
    expect(Number(m![1])).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// H1 — single shared rankOpenMarkets.
// ---------------------------------------------------------------------------
describe("H1 shared ranking", () => {
  it("rankOpenMarkets and dashboard topMarkets produce identical order & scores", () => {
    const db = new DelphiDb(":memory:");
    for (const [i, q] of [
      "Market alpha question one?",
      "Market beta question two?",
      "Market gamma question three?",
    ].entries()) {
      db.upsertMarket(
        makeMarket({
          address: "0x" + String(i + 6).repeat(40),
          question: q,
        }),
      );
    }
    const ranked = rankOpenMarkets(db, db.listOpenMarkets(), {});
    const dash = getDelphiPrivateDashboard(db);
    expect(dash.topMarkets.map((t) => t.question)).toEqual(
      ranked.slice(0, 15).map((r) => r.market.question.slice(0, 90)),
    );
    expect(dash.topMarkets.map((t) => t.score)).toEqual(
      ranked.slice(0, 15).map((r) => Math.round(r.ranking.score)),
    );
    db.close();
  });

  it("already-submitted market gets the 0.4x discount and ranks below an equal untouched market", () => {
    const db = new DelphiDb(":memory:");
    const a = makeMarket({
      address: "0x" + "4".repeat(40),
      question: "Identical market question?",
    });
    const b = makeMarket({
      address: "0x" + "5".repeat(40),
      question: "Identical market question?",
    });
    db.upsertMarket(a);
    db.upsertMarket(b);
    db.recordSubmission({
      delphiId: "x1",
      marketAddress: a.address,
      direction: "yes",
      note: "n",
      status: "queued",
    });
    const ranked = rankOpenMarkets(db, [b, a], {});
    const ra = ranked.find((r) => r.market.address === a.address)!;
    const rb = ranked.find((r) => r.market.address === b.address)!;
    expect(rb.ranking.score).toBeGreaterThan(ra.ranking.score);
    expect(ra.ranking.score).toBeCloseTo(rb.ranking.score * 0.4, 1);
    expect(ranked[0].market.address).toBe(b.address);
    db.close();
  });
});

// ---------------------------------------------------------------------------
// H4 — smarter learn loop: >=3 non-duplicate $0 verdicts, 0.6 floor.
// ---------------------------------------------------------------------------
describe("H4 learn loop", () => {
  it("2 duplicate $0 verdicts stay neutral 1.0", () => {
    const db = new DelphiDb(":memory:");
    for (let i = 0; i < 2; i++) {
      judgedSubmission(db, `0x${String(i + 1).repeat(40)}`, "0", {
        sourceType: "press_wire",
        sourceLanguage: "en",
        verdict: "duplicate",
      });
    }
    expect(db.learnMultiplier("press_wire", "en", "unseen")).toBe(1.0);
    db.close();
  });

  it("2 non-duplicate $0 verdicts stay neutral 1.0", () => {
    const db = new DelphiDb(":memory:");
    for (let i = 0; i < 2; i++) {
      judgedSubmission(db, `0x${String(i + 1).repeat(40)}`, "0", {
        sourceType: "press_wire",
        sourceLanguage: "en",
      });
    }
    expect(db.learnMultiplier("press_wire", "en", "unseen")).toBe(1.0);
    db.close();
  });

  it("3 non-duplicate $0 sourceType verdicts penalize to 0.65 (>=0.6 floor)", () => {
    const db = new DelphiDb(":memory:");
    for (let i = 0; i < 3; i++) {
      judgedSubmission(db, `0x${String(i + 1).repeat(40)}`, "0", {
        sourceType: "press_wire",
        sourceLanguage: "en",
      });
    }
    const mult = db.learnMultiplier("press_wire", "en", "unseen");
    expect(mult).toBeLessThanOrEqual(0.65);
    expect(mult).toBeGreaterThanOrEqual(0.6);
    db.close();
  });

  it("3 non-dup $0 in BOTH sourceType AND category hold the 0.6 combined floor", () => {
    const db = new DelphiDb(":memory:");
    for (let i = 0; i < 3; i++) {
      judgedSubmission(db, `0x${String(i + 1).repeat(40)}`, "0", {
        sourceType: "press_wire",
        sourceLanguage: "en",
        marketCategory: "sports",
      });
    }
    // 0.65 * 0.70 = 0.455 -> clamped to the 0.60 floor.
    const mult = db.learnMultiplier("press_wire", "en", "sports");
    expect(mult).toBeCloseTo(0.6);
    db.close();
  });
});

// ---------------------------------------------------------------------------
// 3-market-type dry-run — prompt -> extract -> write -> fact-check on the
// free reader chain, dryRun: true, zero Delphi submits.
// ---------------------------------------------------------------------------
describe("3-market-type dry-run", () => {
  it("votes_government + official_statistics + releases_standards pass all gates in dry-run", async () => {
    const db = new DelphiDb(":memory:");
    const freshFact = new Date(Date.now() - 2 * 3600e3).toISOString();
    const votes = makeMarket({
      address: "0x" + "a".repeat(40),
      category: "votes_government",
      question:
        "Will the German Bundestag pass the housing bill at third reading by December 10, 2026?",
      resolutionCriteria:
        "Resolves YES if the German Bundestag passes the housing bill at third reading on or before December 10, 2026.",
      dataSources: ["https://www.bundestag.de/dokumente"],
    });
    const stats = makeMarket({
      address: "0x" + "b".repeat(40),
      category: "official_statistics",
      question:
        "Will the national statistics office publish CPI for November 2026 at or above 0.3%?",
      resolutionCriteria:
        "Resolves YES if headline CPI for November 2026 is published at or above 0.3%.",
      dataSources: ["https://www.ons.gov.uk/economy"],
    });
    const release = makeMarket({
      address: "0x" + "c".repeat(40),
      category: "releases_standards",
      question:
        "Will the Kubernetes project publish the v1.35.0 release on kubernetes.io by December 11, 2026?",
      resolutionCriteria:
        "Resolves YES if kubernetes.io publishes the v1.35.0 release notes on or before December 11, 2026.",
      dataSources: ["https://kubernetes.io/releases"],
    });
    const markets = [votes, stats, release];
    for (const m of markets) db.upsertMarket(m);

    const pageFor = (m: (typeof markets)[number]) => {
      const url = `${m.dataSources[0]}/fresh-record`;
      db.putUrlCache(
        url,
        `Official record published ${freshFact}: the target event has occurred with figures 312, 0.4, and v1.35.0.`,
      );
      db.putSearchCache(
        `${m.question.slice(0, 60).toLowerCase()} official record`,
        "web",
        [{ title: "Official record", url }],
      );
    };
    markets.forEach(pageFor);

    const candByAddr: Record<string, object> = {
      [votes.address]: {
        claim:
          "The German Bundestag approved the housing bill at third reading with 312 votes in favor on December 7, 2026",
        dateUtc: freshFact,
        direction: "yes",
        sourceUrl: "https://www.bundestag.de/dokumente/fresh-record",
        sourceType: "votes_gov_local",
      },
      [stats.address]: {
        claim:
          "Headline CPI for November 2026 was published at 0.4% month-over-month on December 7, 2026",
        dateUtc: freshFact,
        direction: "yes",
        sourceUrl: "https://www.ons.gov.uk/economy/fresh-record",
        sourceType: "official_stats",
      },
      [release.address]: {
        claim:
          `Kubernetes v1.35.0 was published on kubernetes.io — index entry ` +
          `"v1.35.0 ${freshFact.slice(0, 10)}"`,
        dateUtc: freshFact,
        direction: "yes",
        sourceUrl: "https://kubernetes.io/releases/fresh-record",
        sourceType: "software-release",
      },
    };
    const noteFor = (claim: string, url: string) =>
      `Dated fact: ${claim}. ` +
      `Primary source: official publisher record, published ${freshFact.slice(0, 10)}, at ${url}. ` +
      `This directly addresses the resolution criteria named in the market question.`;

    const router = {
      generateGateJson: vi.fn(async (_p: string, o?: { label?: string }) => {
        if (o?.label === "fact_check_criteria") {
          return {
            data: { matches_resolution_criteria: 0.9 },
            provider: "gemini_lite",
          };
        }
        if (o?.label === "exact_subject") {
          return {
            data: { exact_entity_match: true, exact_event_match: true, confidence: 0.95 },
            provider: "gemini_lite",
          };
        }
        if (o?.label === "minimum_value") {
          return {
            data: { adds_material_value: true, expected_verdict: "paid", confidence: 0.95 },
            provider: "gemini_lite",
          };
        }
        return {
          data: { adds_new_fact: true, likely_duplicate: false, confidence: 0.95 },
          provider: "gemini_lite",
        };
      }),
      generateReaderJson: vi.fn(
        async (prompt: string, o?: { label?: string }) => {
          if (o?.label === "fact_check_criteria") {
            return {
              data: { matches_resolution_criteria: 0.9 },
              provider: "gemini_lite",
            };
          }
          const addr =
            Object.keys(candByAddr).find((a) =>
              prompt.includes(db.getMarket(a)!.question.slice(0, 60)),
            ) ?? "";
          const cand = candByAddr[addr];
          return {
            data: {
              candidates: cand ? [{ ...cand, passesPreFilter: true }] : [],
            },
            provider: "gemini_lite",
          };
        },
      ),
      writeNoteJson: vi.fn(async (prompt: string) => {
        const c = Object.values(candByAddr).find((x) =>
          prompt.includes((x as { claim: string }).claim.slice(0, 40)),
        ) as { claim: string; sourceUrl: string } | undefined;
        return {
          data: {
            note: c ? noteFor(c.claim, c.sourceUrl) : "no note",
            summaryOneLine: "s",
          },
          provider: "gemini_lite",
        };
      }),
    } as unknown as ProviderRouter;

    const dry = await replayUrlCache({ db, router }, { dryRun: true });
    expect(dry.marketsChecked).toBe(3);
    expect(dry.candidatesExtracted).toBe(3);
    expect(dry.queuedReady).toBe(3);
    // dryRun: zero rows inserted, zero Delphi submits.
    expect(db.getQueuedReserveCandidates(10)).toHaveLength(0);
    db.close();
  });
});
