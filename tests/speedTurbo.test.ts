/**
 * HFT Speed Turbo — 7-part coverage:
 * 1. buildStructuredFastNote for all 4 official fetchers (0 LLM).
 * 2. writeHedgedJson SubQ->Groq hedge (fast win / slow hedge / cap gate).
 * 3. checkGateJson instant Gemini->DeepSeek failover (429/500 + capped).
 * 4. drainSubmitQueue: <3m candidates skip rebuildFreshBeforeSubmit.
 * 5. Submits carry only sanitized links + <3KB CSV (no shot_*.png).
 * 6. Event-driven drainPending re-drain while a drain is in flight.
 * 7. Scheduler helpers: 5s poll, 30s backoff, hot watchlist, RSS 304.
 */
import { describe, expect, it, vi } from "vitest";
import type { Config } from "../src/config/env.js";
import { DelphiDb } from "../src/db/sqlite.js";
import type { DelphiEvidenceClient } from "../src/delphi/client.js";
import { DeepSeekClient } from "../src/llm/deepseek.js";
import {
  ProviderRouter,
  CheckerUnavailableError,
} from "../src/llm/providerRouter.js";
import {
  buildStructuredFastNote,
  drainSubmitQueue,
  FRESH_CANDIDATE_SKIP_REBUILD_MS,
} from "../src/pipeline/researcher.js";
import {
  buildHotWatchlist,
  isMarketsBackoffStatus,
  MAX_WORKER_CONCURRENCY,
  nextMarketsPollIntervalMs,
  RSS_WATCH_INTERVAL_MS,
  SEARCH_SWEEP_INTERVAL_MS,
} from "../src/scheduler.js";
import { POLL_MARKETS_INTERVAL_MS } from "../src/config/scoring.js";
import { pollOfficialRssFeeds } from "../src/pipeline/sourceWatcher.js";
import type { OfficialApiResult, ScoreCandidate } from "../src/types.js";
import { makeMarket } from "./helpers.js";

const cfg = {
  dryRun: true,
  artifactsDir: "./artifacts",
  dataDir: "./data",
} as Config;

const liveCfg = { ...cfg, dryRun: false } as Config;

const score = (overrides: Partial<ScoreCandidate> = {}): ScoreCandidate => ({
  novelty: 8,
  relevance: 8,
  sourceStrength: 8,
  overall: 8,
  direction: "yes",
  contradictsStrongOdds: false,
  safetyPassed: true,
  ...overrides,
});

const official = (over: Partial<OfficialApiResult>): OfficialApiResult => ({
  fetcher: "software-release-pipeline",
  title: "t",
  summary: "s",
  sourceUrl: "https://github.com/o/r/releases/tag/v1",
  publisher: "GitHub",
  retrievedAtUtc: new Date().toISOString(),
  ...over,
});

const mkMarket = () =>
  makeMarket({
    listedAt: new Date(Date.now() - 72 * 3600e3).toISOString(),
    evidenceCutoffAt: new Date(Date.now() + 24 * 3600e3).toISOString(),
    resolutionCriteria: "rc",
  });

// ---------------------------------------------------------------------------
// 1. Structured fast-path note builder — 0 LLM, all four fetchers
// ---------------------------------------------------------------------------
describe("buildStructuredFastNote", () => {
  it("github software-release-pipeline: materialDelta release -> yes", () => {
    const b = buildStructuredFastNote(
      mkMarket(),
      official({
        summary: "v2.0.0 published 2026-01-01T00:00:00Z",
        materialDelta: true,
      }),
    );
    expect(b?.direction).toBe("yes");
    expect(b?.note).toContain("published");
    expect(b?.sourceType).toBe("software-release-pipeline");
    expect(b!.note.length).toBeLessThanOrEqual(1500);
  });

  it("github: 'no matching' release does NOT fire yes", () => {
    expect(
      buildStructuredFastNote(
        mkMarket(),
        official({ summary: "no matching releases yet" }),
      ),
    ).toBeNull();
  });

  it("wikipedia-siteinfo: gap <= 0 -> yes; pace math decides otherwise", () => {
    const met = buildStructuredFastNote(
      mkMarket(),
      official({
        fetcher: "wikipedia-siteinfo",
        summary: "gap to 6,000,000 = -5 articles",
      }),
    );
    expect(met?.direction).toBe("yes");
    const pace = buildStructuredFastNote(
      mkMarket(),
      official({
        fetcher: "wikipedia-siteinfo",
        summary: "gap to 6,000,000 = 1,000; 14d=80.0/day; required rate 50.0/day",
      }),
    );
    expect(pace?.direction).toBe("yes");
    const behind = buildStructuredFastNote(
      mkMarket(),
      official({
        fetcher: "wikipedia-siteinfo",
        summary: "gap to 6,000,000 = 1,000; 14d=30.0/day; required rate 50.0/day",
      }),
    );
    expect(behind?.direction).toBe("no");
  });

  it("usdm + metar: materialDelta + currently MET -> yes; not met -> no", () => {
    for (const fetcher of ["usdm", "metar"]) {
      expect(
        buildStructuredFastNote(
          mkMarket(),
          official({ fetcher, summary: "X currently MET", materialDelta: true }),
        )?.direction,
      ).toBe("yes");
      expect(
        buildStructuredFastNote(
          mkMarket(),
          official({
            fetcher,
            summary: "X currently not met",
            materialDelta: true,
          }),
        )?.direction,
      ).toBe("no");
      // No materialDelta -> no fast path at all.
      expect(
        buildStructuredFastNote(
          mkMarket(),
          official({ fetcher, summary: "X currently MET" }),
        ),
      ).toBeNull();
    }
  });

  it("contextOnly + fetcher-error text + unknown fetchers return null", () => {
    expect(
      buildStructuredFastNote(
        mkMarket(),
        official({ contextOnly: true, materialDelta: true }),
      ),
    ).toBeNull();
    expect(
      buildStructuredFastNote(
        mkMarket(),
        official({ fetcher: "rss", summary: "anything", materialDelta: true }),
      ),
    ).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// 2. writeHedgedJson — 4s SubQ->Groq hedge
// ---------------------------------------------------------------------------
describe("writeHedgedJson", () => {
  const hedgeCfg = {
    ...cfg,
    geminiApiKey: "gk",
    geminiModel: "g",
    groqApiKey: "k",
    groqModel: "g",
    openrouterApiKey: "k",
    deepseekApiKey: "dk",
    deepseekModel: "d",
    subqApiKey: "sk",
    subqMode: "primary",
    subqModel: "s",
  } as Config;

  const groqOk = {
    ok: true,
    status: 200,
    headers: { get: () => null },
    text: async () =>
      JSON.stringify({
        choices: [
          {
            message: { content: JSON.stringify({ v: 1 }) },
            finish_reason: "stop",
          },
        ],
      }),
    json: async () => ({
      choices: [
        {
          message: { content: JSON.stringify({ v: 1 }) },
          finish_reason: "stop",
        },
      ],
    }),
  } as unknown as Response;

  const mkRouter = (
    subqImpl: (a: { signal?: AbortSignal }) => Promise<{ data: { v: number } }>,
    specOverrides?: Partial<
      Record<string, Partial<{ dailyCap: number }>>
    >,
  ) => {
    const db = new DelphiDb(":memory:");
    const groqUrls: string[] = [];
    const fetchFn = (async (input: unknown) => {
      const url = String(input);
      if (url.includes("api.groq.com")) {
        groqUrls.push(url);
        return groqOk;
      }
      throw new Error("unexpected url " + url);
    }) as typeof fetch;
    const subq = {
      generateJson: vi.fn(subqImpl),
      isBillingDisabled: () => false,
    };
    const router = new ProviderRouter(hedgeCfg, db, {
      fetchFn,
      subq: subq as never,
      deepseek: new DeepSeekClient(hedgeCfg, db, { fetchFn }),
      sleep: async () => {},
      specOverrides,
    });
    return { router, subq, groqUrls, db };
  };

  it("fast SubQ wins before the hedge delay — Groq never fires", async () => {
    const { router, subq, groqUrls, db } = mkRouter(async () => ({
      data: { v: 1 },
    }));
    const r = await router.writeHedgedJson<{ v: number }>("p", {
      label: "t",
      hedgeDelayMs: 50,
    });
    expect(r.fastPath).toBe("hedged_subq");
    expect(r.provider).toBe("subq");
    expect(r.data.v).toBe(1);
    await new Promise((r2) => setTimeout(r2, 80));
    expect(groqUrls).toHaveLength(0);
    expect(subq.generateJson).toHaveBeenCalledTimes(1);
    db.close();
  });

  it("slow SubQ triggers Groq after hedgeDelayMs; Groq win aborts SubQ", async () => {
    let subqSignal: AbortSignal | undefined;
    const { router, groqUrls, db } = mkRouter(
      (a) =>
        new Promise<{ data: { v: number } }>((_, rej) => {
          subqSignal = a.signal;
          a.signal?.addEventListener("abort", () =>
            rej(new Error("aborted")),
          );
        }),
    );
    const r = await router.writeHedgedJson<{ v: number }>("p", {
      label: "t",
      hedgeDelayMs: 10,
    });
    expect(r.fastPath).toBe("hedged_groq");
    expect(r.provider).toBe("groq");
    expect(groqUrls).toHaveLength(1);
    expect(subqSignal?.aborted).toBe(true);
    db.close();
  });

  it("SubQ failing early launches Groq immediately (no waiting the delay)", async () => {
    const { router, groqUrls, db } = mkRouter(async () => {
      throw new Error("subq down");
    });
    const t0 = Date.now();
    const r = await router.writeHedgedJson<{ v: number }>("p", {
      label: "t",
      hedgeDelayMs: 60_000, // would hang if the early-fail path didn't fire
    });
    expect(Date.now() - t0).toBeLessThan(5_000);
    expect(r.fastPath).toBe("hedged_groq");
    expect(groqUrls).toHaveLength(1);
    db.close();
  });

  it("Groq hedge is NOT launched when groqUsedToday >= 900 (falls to openrouter/deepseek)", async () => {
    const { router, groqUrls, db } = mkRouter(async () => {
      throw new Error("subq down");
    }, { groq: { dailyCap: 80 } }); // usedToday = 980-80 = 900 -> ineligible
    const fetchFail = (async () => {
      throw new Error("net down");
    }) as typeof fetch;
    // openrouter/deepseek share the router fetchFn which throws — expect
    // the standard-chain fallback to fail rather than call groq.
    (router as unknown as { fetchFn: typeof fetch }).fetchFn = fetchFail;
    await expect(
      router.writeHedgedJson<{ v: number }>("p", { label: "t" }),
    ).rejects.toThrow();
    expect(groqUrls).toHaveLength(0);
    db.close();
  });

  it("subqMode != primary delegates to writeJson with fastPath standard", async () => {
    const db = new DelphiDb(":memory:");
    const fetchFn = (async (input: unknown) => {
      const url = String(input);
      if (url.includes("api.groq.com")) return groqOk;
      throw new Error("unexpected " + url);
    }) as typeof fetch;
    const router = new ProviderRouter(
      { ...hedgeCfg, subqMode: "off" },
      db,
      { fetchFn, sleep: async () => {} },
    );
    const r = await router.writeHedgedJson<{ v: number }>("p", { label: "t" });
    expect(r.fastPath).toBe("standard");
    expect(r.provider).toBe("groq");
    db.close();
  });
});

// ---------------------------------------------------------------------------
// 3. checkGateJson — instant Gemini -> DeepSeek failover
// ---------------------------------------------------------------------------
describe("checkGateJson instant failover", () => {
  const gateCfg = {
    ...cfg,
    geminiApiKey: "gk",
    geminiModel: "g",
    deepseekApiKey: "dk",
    deepseekModel: "d",
  } as Config;

  const geminiOkBody = JSON.stringify({
    source_supports_fact: true,
    confidence: 0.9,
  });
  const geminiOk = (body: string) =>
    ({
      ok: true,
      status: 200,
      headers: { get: () => null },
      text: async () =>
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [{ text: body }],
              },
            },
          ],
        }),
      json: async () => ({
        candidates: [{ content: { parts: [{ text: body }] } }],
      }),
    }) as unknown as Response;

  const deepseekOk = (body: unknown) =>
    ({
      ok: true,
      status: 200,
      headers: { get: () => null },
      text: async () =>
        JSON.stringify({
          choices: [
            {
              message: {
                content:
                  typeof body === "string" ? body : JSON.stringify(body),
              },
            },
          ],
        }),
      json: async () => ({
        choices: [
          {
            message: {
              content: typeof body === "string" ? body : JSON.stringify(body),
            },
          },
        ],
      }),
    }) as unknown as Response;

  const mkGateRouter = (
    route: (url: string) => Response | Promise<Response>,
  ) => {
    const db = new DelphiDb(":memory:");
    const urls: string[] = [];
    const fetchFn = (async (input: unknown) => {
      const url = String(input);
      urls.push(url);
      return route(url);
    }) as typeof fetch;
    const router = new ProviderRouter(gateCfg, db, {
      fetchFn,
      deepseek: new DeepSeekClient(gateCfg, db, { fetchFn }),
      sleep: async () => {},
    });
    return { router, urls, db };
  };

  it("Gemini HTTP 429 instantly falls to DeepSeek in the same call", async () => {
    const { router, urls, db } = mkGateRouter((url) =>
      url.includes("generativelanguage")
        ? ({ ok: false, status: 429, headers: { get: () => null }, text: async () => "rate" }) as unknown as Response
        : deepseekOk(geminiOkBody),
    );
    const r = await router.checkGateJson<Record<string, unknown>>("p", {
      label: "t",
    });
    expect(r.provider).toBe("deepseek");
    expect(urls.some((u) => u.includes("generativelanguage"))).toBe(true);
    expect(urls.some((u) => u.includes("api.deepseek.com"))).toBe(true);
    // One gemini attempt only — zero retry sleep on the fast path.
    expect(
      urls.filter((u) => u.includes("generativelanguage")),
    ).toHaveLength(1);
    db.close();
  });

  it("Gemini HTTP 500 also fails over instantly", async () => {
    const { router, urls, db } = mkGateRouter((url) =>
      url.includes("generativelanguage")
        ? ({ ok: false, status: 500, headers: { get: () => null }, text: async () => "err" }) as unknown as Response
        : deepseekOk(geminiOkBody),
    );
    const r = await router.checkGateJson<Record<string, unknown>>("p", {
      label: "t",
    });
    expect(r.provider).toBe("deepseek");
    expect(urls.filter((u) => u.includes("generativelanguage"))).toHaveLength(1);
    db.close();
  });

  it("throws CheckerUnavailableError only when BOTH checkers fail", async () => {
    const { router, db } = mkGateRouter(
      () =>
        ({
          ok: false,
          status: 500,
          headers: { get: () => null },
          text: async () => "down",
        }) as unknown as Response,
    );
    await expect(
      router.checkGateJson<Record<string, unknown>>("p", { label: "t" }),
    ).rejects.toBeInstanceOf(CheckerUnavailableError);
    db.close();
  });
});

// ---------------------------------------------------------------------------
// 4+5+6. drainSubmitQueue — skip-rebuild, payload shape, pending re-drain
// ---------------------------------------------------------------------------
describe("drainSubmitQueue turbo", () => {
  const delphi = (left = 5) =>
    ({
      getLimits: vi.fn(async () => ({
        data: {
          submitsLeftThisHour: left,
          submitsPerHour: 5,
          standing: { tier: "standard" },
        },
      })),
      getEntryState: vi.fn(async () => ({
        data: {
          canSubmit: true,
          remainingOnMarket: 3,
          judgementPotRemainingBaseUnits: "5000000",
        },
      })),
      submitEvidence: vi.fn(async () => ({
        submission: { id: "sub-1", status: "queued" },
      })),
    }) as unknown as DelphiEvidenceClient & {
      submitEvidence: ReturnType<typeof vi.fn>;
      getEntryState: ReturnType<typeof vi.fn>;
    };

  const seedQueued = (db: DelphiDb, ageMs = 0, addr?: string) => {
    const m = addr ? makeMarket({ ...mkMarket(), address: addr }) : mkMarket();
    db.upsertMarket(m);
    const id = db.insertCandidate({
      marketAddress: m.address,
      direction: "yes",
      note: "Official docket records the verified reading.",
      claim: "c",
      sourceUrl: "https://official.example/report",
      status: "queued_ready",
      scores: score(),
      queuePriority: 10,
      queueFlag: "sniper",
    });
    if (ageMs > 0) {
      (
        db as unknown as { db: import("better-sqlite3").Database }
      ).db
        .prepare("UPDATE candidates SET created_at = ? WHERE id = ?")
        .run(new Date(Date.now() - ageMs).toISOString(), id);
    }
    return id;
  };

  it("<3m candidate skips rebuild (no getEntryState/official refetch)", async () => {
    const db = new DelphiDb(":memory:");
    seedQueued(db, 0);
    const d = delphi();
    const sent = await drainSubmitQueue(
      { db, cfg: liveCfg, delphi: d },
      { utcMinute: 40 },
    );
    expect(sent).toBe(1);
    expect(d.submitEvidence).toHaveBeenCalledTimes(1);
    // rebuildFreshBeforeSubmit would have called getEntryState first.
    expect(d.getEntryState).not.toHaveBeenCalled();
    db.close();
  });

  it(">=3m candidate still rebuilds (getEntryState consulted)", async () => {
    const db = new DelphiDb(":memory:");
    seedQueued(db, FRESH_CANDIDATE_SKIP_REBUILD_MS + 60_000);
    const d = delphi();
    vi.stubGlobal("fetch", async () => {
      throw new Error("offline");
    });
    try {
      await drainSubmitQueue(
        { db, cfg: liveCfg, delphi: d },
        { utcMinute: 40 },
      );
      expect(d.getEntryState).toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
    db.close();
  });

  it("submit payload = sanitized links + CSV only (no shot_*.png)", async () => {
    const db = new DelphiDb(":memory:");
    const id = seedQueued(db, 0);
    (
      db as unknown as { db: import("better-sqlite3").Database }
    ).db
      .prepare("UPDATE candidates SET attachment_path = NULL WHERE id = ?")
      .run(id);
    const d = delphi();
    await drainSubmitQueue({ db, cfg: liveCfg, delphi: d }, { utcMinute: 40 });
    const arg = d.submitEvidence.mock.calls[0]![0] as {
      links: string[];
      files: { name: string }[];
    };
    expect(arg.links).toEqual(["https://official.example/report"]);
    for (const f of arg.files) expect(f.name).not.toMatch(/shot_.*\.png/);
    db.close();
  });

  it("concurrent drainSubmitQueue call re-drains instantly (drainPending)", async () => {
    const db = new DelphiDb(":memory:");
    seedQueued(db, 0);
    let release: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let getLimitsCalls = 0;
    const d = delphi();
    d.getLimits = vi.fn((async () => {
      getLimitsCalls++;
      if (getLimitsCalls === 1) await gate;
      return {
        data: {
          submitsLeftThisHour: 5,
          submitsPerHour: 5,
          standing: { tier: "standard" },
        },
      };
    }) as never);
    const deps = { db, cfg: liveCfg, delphi: d };
    const p1 = drainSubmitQueue(deps, { utcMinute: 40 });
    // While drain 1 is parked inside getLimits, seed a second candidate
    // (different market — same-market 6h cooldown is real) and fire
    // another drain — it must queue a re-drain, not deadlock.
    seedQueued(db, 0, "0x" + "c".repeat(40));
    const p2 = drainSubmitQueue(deps, { utcMinute: 40 });
    expect(await p2).toBe(0); // deferred onto the pending slot
    release!();
    const sent = await p1;
    expect(sent).toBe(2); // A + B both pushed, same event loop turn
    expect(d.submitEvidence).toHaveBeenCalledTimes(2);
    db.close();
  });
});

// ---------------------------------------------------------------------------
// 7. Scheduler turbo helpers + RSS conditional fetch
// ---------------------------------------------------------------------------
describe("scheduler turbo", () => {
  it("interval constants: 5s markets, 15s RSS, 2m sweep, 4 workers", () => {
    expect(POLL_MARKETS_INTERVAL_MS).toBe(5_000);
    expect(RSS_WATCH_INTERVAL_MS).toBe(15_000);
    expect(SEARCH_SWEEP_INTERVAL_MS).toBe(120_000);
    expect(MAX_WORKER_CONCURRENCY).toBe(4);
  });

  it("isMarketsBackoffStatus: 429 + 5xx only", () => {
    expect(isMarketsBackoffStatus(429)).toBe(true);
    expect(isMarketsBackoffStatus(500)).toBe(true);
    expect(isMarketsBackoffStatus(599)).toBe(true);
    expect(isMarketsBackoffStatus(404)).toBe(false);
    expect(isMarketsBackoffStatus(200)).toBe(false);
  });

  it("nextMarketsPollIntervalMs: 30s in backoff, 5s after", () => {
    const now = Date.now();
    expect(nextMarketsPollIntervalMs(now, now + 60_000)).toBe(30_000);
    expect(nextMarketsPollIntervalMs(now, now - 1)).toBe(5_000);
    expect(nextMarketsPollIntervalMs(now, 0)).toBe(5_000);
  });

  it("buildHotWatchlist maps address -> market/ranking/threshold/odds", () => {
    const m = mkMarket();
    const wl = buildHotWatchlist([
      { market: m, ranking: { isSettlementSniper: true } as never },
    ]);
    const e = wl.get(m.address);
    expect(e?.market.address).toBe(m.address);
    expect(e?.odds.yes).toBe(m.odds.yes);
    expect(e?.ranking.isSettlementSniper).toBe(true);
  });
});

describe("pollOfficialRssFeeds conditional fetch", () => {
  const RSS_XML = `<?xml version="1.0"?><rss version="2.0"><channel>
    <item><title>Pflegeneuordnungsgesetz Ausschuss</title>
    <link>https://www.bundestag.de/x/1</link>
    <pubDate>${new Date().toUTCString()}</pubDate>
    <guid>g1</guid></item></channel></rss>`;

  it("sends If-None-Match on the 2nd poll and skips parse on 304", async () => {
    const db = new DelphiDb(":memory:");
    const m = makeMarket({
      ...mkMarket(),
      question: "Will the Bundestag pass the Pflegeneuordnungsgesetz by June?",
      dataSources: ["https://www.bundestag.de/dokumente/21/886"],
    });
    const reqs: { url: string; headers: Record<string, string> }[] = [];
    const fetchFn = (async (u: unknown, init?: RequestInit) => {
      const url = String(u);
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const firstTime = !reqs.some((r) => r.url === url);
      reqs.push({ url, headers });
      if (firstTime) {
        return new Response(RSS_XML, {
          status: 200,
          headers: { ETag: '"e1"', "Last-Modified": "Mon, 01 Jan 2026" },
        });
      }
      return new Response("", { status: 304 });
    }) as typeof fetch;

    const r1 = await pollOfficialRssFeeds(db, [m], { fetchFn });
    expect(r1.activeFeedCount).toBeGreaterThan(0);
    // Second poll: conditional headers + 304 -> zero re-parse, no triggers.
    const r2 = await pollOfficialRssFeeds(db, [m], { fetchFn });
    expect(r2.triggers).toHaveLength(0);
    // Every feed's SECOND request must carry the conditional headers its
    // first response supplied.
    const urls = [...new Set(reqs.map((r) => r.url))];
    expect(urls.length).toBeGreaterThan(0);
    for (const url of urls) {
      const second = reqs.filter((r) => r.url === url)[1]!;
      expect(second.headers["If-None-Match"]).toBe('"e1"');
      expect(second.headers["If-Modified-Since"]).toBe("Mon, 01 Jan 2026");
    }
    db.close();
  });
});
