import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { Config } from "../src/config/env.js";
import { DelphiDb } from "../src/db/sqlite.js";
import { DeepSeekClient } from "../src/llm/deepseek.js";
import { ProviderRouter } from "../src/llm/providerRouter.js";
import { selectNextSweepBatch } from "../src/scheduler.js";
import {
  searchWeb,
  SEARCH_CACHE_TTL_MS,
} from "../src/sources/search.js";
import {
  discoverWatchedSourcesForMarket,
  officialFeedsForUrl,
} from "../src/pipeline/sourceWatcher.js";
import {
  failsProjectionCheck,
  isOfficialGridOperatorSource,
  runFactChecks,
  sameDirectionOnly,
  PROJECTION_RE,
} from "../src/pipeline/factChecks.js";
import {
  estimateDirectionConfidence,
  scoreMarketForRanking,
} from "../src/config/scoring.js";
import {
  followThroughToOfficialSource,
  gatherPrimaryContent,
  rebuildFreshBeforeSubmit,
} from "../src/pipeline/researcher.js";
import {
  getDelphiPrivateDashboard,
  getDelphiPublicShowcase,
} from "../src/web/data.js";
import { makeMarket } from "./helpers.js";

// Official-API fetch is stubbed file-wide — rebuild tests inject their own
// fresh readings; nothing else under test reaches the real fetchers.
const mockOfficial = vi.hoisted(() => ({ value: [] as unknown[] }));
vi.mock("../src/sources/officialApis.js", () => ({
  fetchOfficialEvidence: vi.fn(async () => mockOfficial.value),
  hasOfficialApiMatch: vi.fn(() => true),
  officialApiMatchName: vi.fn(() => "mock-official"),
  isUsNwsRiverMarket: vi.fn(() => false),
}));

const testCfg = (overrides: Partial<Config> = {}): Config =>
  ({
    delphiApiUrl: "https://delphi.test",
    delphiApiAccessKey: "k",
    delphiWallet: "0x" + "b".repeat(40),
    competitionSiteUrl: "https://c.test",
    geminiApiKey: "gk",
    geminiModel: "g",
    groqApiKey: "k",
    groqModel: "g",
    openrouterApiKey: "k",
    deepseekApiKey: "dk",
    deepseekModel: "d",
    subqApiKey: "",
    subqMode: "off",
    agentId: "t",
    agentDisplayName: "t",
    agentHarness: "t",
    agentModel: "t",
    dryRun: true,
    dataDir: "./data",
    artifactsDir: join(tmpdir(), "earn-mode-test"),
    searxngUrl: "http://sx.test",
    serperApiKey: "",
    tavilyApiKey: "",
    concordiumNetwork: "testnet",
    concordiumMcpUrl: "x",
    concordiumAgentUri: "x",
    concordiumX402PriceMicroCcd: "1",
    concordiumWalletProxyUrl: "x",
    ...overrides,
  }) as Config;

const hrs = (h: number) => new Date(Date.now() + h * 3600e3).toISOString();
const setResearchedAt = (db: DelphiDb, address: string, iso: string) =>
  (db as unknown as { db: import("better-sqlite3").Database }).db
    .prepare("UPDATE markets SET last_researched_at = ? WHERE address = ?")
    .run(iso, address);

const ALL_PASS_CHECK = {
  source_supports_fact: true,
  exact_entity_match: true,
  matches_resolution_criteria: 0.91,
  adds_new_fact: true,
  likely_duplicate: false,
  adds_material_value: true,
  confidence: 0.91,
  reason: "ok",
};

const checkRouter = (verdict = ALL_PASS_CHECK) => ({
  checkGateJson: vi.fn(async () => ({
    data: verdict,
    provider: "gemini_lite" as const,
  })),
});

/** Deterministically-clean market + candidate: post-listing official source,
 *  asserts a real new fact — every Phase-1 gate passes. */
const riigikoguMarket = () =>
  makeMarket({
    category: "votes_government",
    question: "Will the Riigikogu pass bill 123 by the deadline?",
    listedAt: hrs(-48),
    dataSources: ["https://api.riigikogu.ee/api/votings"],
  });
const riigikoguCandidate = (over: Record<string, unknown> = {}) => ({
  claim:
    "The Riigikogu published the final vote tally for bill 123: 58 for, 40 against",
  dateUtc: hrs(-1),
  direction: "yes" as const,
  sourceUrl: "https://api.riigikogu.ee/api/votings/123",
  sourceType: "riigikogu",
  note: `The Riigikogu's official API published the final vote tally for bill 123: 58 for, 40 against, recorded ${new Date().toISOString().slice(0, 10)}.`,
  ...over,
});

// ---------------------------------------------------------------------------
// 1. Full-market rotation — never-researched first, then least-recently.
// ---------------------------------------------------------------------------
describe("selectNextSweepBatch — full-market rotation", () => {
  it("never-researched first (score DESC), then least-recently-researched ASC", () => {
    const db = new DelphiDb(":memory:");
    const mk = (i: number, score: number) => ({
      market: makeMarket({
        address: `0x${String(i).padStart(40, "0")}`,
      }),
      ranking: { score },
    });
    const A = mk(1, 10); // never researched
    const B = mk(2, 90); // never researched
    const C = mk(3, 100); // researched 2h ago — highest score but stale rank
    const D = mk(4, 5); // researched 5h ago — oldest
    const E = mk(5, 50); // never researched
    for (const r of [C, D]) {
      db.upsertMarket(r.market);
    }
    setResearchedAt(db, C.market.address, hrs(-2));
    setResearchedAt(db, D.market.address, hrs(-5));

    const batch = selectNextSweepBatch([A, B, C, D, E], db, 5);
    // Never-researched first by score: B(90) > E(50) > A(10).
    // Then least-recently-researched ASC: D(-5h) before C(-2h) — a
    // zero-starvation rotation, not a score-only top-N slice.
    expect(batch.map((r) => r.market.address)).toEqual([
      B.market.address,
      E.market.address,
      A.market.address,
      D.market.address,
      C.market.address,
    ]);
  });

  it("rotates all 50+ markets within a few sweeps — no slice(0,20) starvation", () => {
    const db = new DelphiDb(":memory:");
    const ranked = Array.from({ length: 55 }, (_, i) => ({
      market: makeMarket({
        address: `0x${String(100 + i).padStart(40, "0")}`,
      }),
      ranking: { score: 1000 - i }, // first 20 outscore the rest
    }));
    for (const r of ranked) db.upsertMarket(r.market);
    // First 20 researched an hour ago; the low-scoring tail never seen.
    for (const r of ranked.slice(0, 20)) {
      setResearchedAt(db, r.market.address, hrs(-1));
    }
    const batch = selectNextSweepBatch(ranked, db, 20);
    // The OLD slice(0,20) would have re-picked the same top-20 forever —
    // the 35 never-researched tail markets must come FIRST now.
    expect(batch).toHaveLength(20);
    const picked = new Set(batch.map((r) => r.market.address));
    expect(picked.has(ranked[20]!.market.address)).toBe(true);
    expect(picked.has(ranked[54]!.market.address)).toBe(false); // > batch
    expect(picked.has(ranked[0]!.market.address)).toBe(false); // stale top
    // Next sweep: the remaining 15 never-researched + 5 oldest-researched.
    for (const r of batch) setResearchedAt(db, r.market.address, hrs(0));
    const batch2 = selectNextSweepBatch(ranked, db, 20);
    const picked2 = new Set(batch2.map((r) => r.market.address));
    expect(picked2.has(ranked[54]!.market.address)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 2. Search freshness (listedAt windows + after:) + 20-min TTL + rejected URLs.
// ---------------------------------------------------------------------------
describe("search freshness + rejected-URL memory", () => {
  const searxngHit = {
    results: [
      { title: "t", url: "https://x.example/a", content: "snippet" },
    ],
  };

  beforeEach(() => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown) => {
        void input;
        return new Response(JSON.stringify(searxngHit), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }),
    );
  });
  afterEach(() => vi.unstubAllGlobals());

  it("search cache TTL is 20 minutes (the 6h cache is gone)", () => {
    expect(SEARCH_CACHE_TTL_MS).toBe(20 * 60 * 1000);
  });

  it("listedAt <=48h -> time_range=day + after:YYYY-MM-DD on SearXNG", async () => {
    const db = new DelphiDb(":memory:");
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown) => {
        calls.push(String(input));
        return new Response(JSON.stringify(searxngHit), { status: 200 });
      }),
    );
    const listed = hrs(-24);
    await searchWeb("vote tally", db, testCfg(), { listedAt: listed });
    const url = decodeURIComponent(calls[0]!);
    expect(url).toContain("time_range=day");
    expect(url).toContain(`after:${listed.slice(0, 10)}`);
  });

  it("listedAt >48h -> still time_range=day first, anchored by after:YYYY-MM-DD", async () => {
    const db = new DelphiDb(":memory:");
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown) => {
        calls.push(String(input));
        return new Response(JSON.stringify(searxngHit), { status: 200 });
      }),
    );
    const listed = hrs(-96);
    await searchWeb("older vote tally", db, testCfg(), { listedAt: listed });
    const url = decodeURIComponent(calls[0]!);
    expect(url).toContain("time_range=day");
    expect(url).toContain(`after:${listed.slice(0, 10)}`);
    expect(url).not.toContain("time_range=month");
    expect(url).not.toContain("qdr:m");
  });

  it("rejected_urls memory: same URL+hash stays out, a new hash passes", async () => {
    const db = new DelphiDb(":memory:");
    const PAGE = "https://osrc.example/report";
    const textV1 = "official vote tally published ".repeat(10);
    const hashV1 = (await import("node:crypto"))
      .createHash("sha256")
      .update(textV1.slice(0, 20_000))
      .digest("hex");
    db.markUrlRejected(PAGE, hashV1, "publishedAfterMarketOpened");
    expect(db.isUrlRejected(PAGE, hashV1)).toBe(true);
    expect(db.isUrlRejected(PAGE, "differenthash")).toBe(false);
    expect(db.isUrlRejected("https://other.example/x", hashV1)).toBe(false);
  });

  it("gatherPrimaryContent drops a rejected URL+hash from the bundle", async () => {
    const db = new DelphiDb(":memory:");
    const PAGE = "https://osrc.example/report";
    const body = "official vote tally published ".repeat(10);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown) => {
        const u = String(input);
        if (u.includes("sx.test")) {
          return new Response(
            JSON.stringify({
              results: [{ title: "r", url: PAGE, content: "s" }],
            }),
            { status: 200 },
          );
        }
        return new Response(body, {
          status: 200,
          headers: { "content-type": "text/plain" },
        });
      }),
    );
    const deps = { db, cfg: testCfg() } as never;
    const m = makeMarket();
    const urlHashes = new Map<string, string>();
    const c1 = await gatherPrimaryContent(
      m,
      { englishQueries: ["osrc report one"] },
      [],
      deps,
      null,
      null,
      { urlHashes },
    );
    expect(c1).toContain(`[PAGE ${PAGE}]`);
    const h = urlHashes.get(PAGE)!;
    expect(h).toBeTruthy();
    // Same content now rejected — the bundle must not re-feed it to SubQ.
    db.markUrlRejected(PAGE, h, "publishedAfterMarketOpened");
    const c2 = await gatherPrimaryContent(
      m,
      { englishQueries: ["osrc report two"] }, // fresh query bypasses search cache
      [],
      deps,
      null,
      null,
      { urlHashes: new Map() },
    );
    expect(c2).not.toContain(`[PAGE ${PAGE}]`);
  });
});

// ---------------------------------------------------------------------------
// 3. Official grid/TSO data allowed; weather + river forecasts still banned.
// ---------------------------------------------------------------------------
describe("official grid/system-operator sources", () => {
  it("isOfficialGridOperatorSource recognizes every TSO host", () => {
    for (const u of [
      "https://data.elexon.co.uk/bmrs/api/v1/demand/outturn",
      "https://bmrs.elexon.co.uk/x",
      "https://apidatos.ree.es/en/datos/demanda/evolucion",
      "https://esios.ree.es/x",
      "https://oasis.caiso.com/mrioasis/x",
      "https://www.eia.gov/electricity/x",
      "https://transparency.entsoe.eu/x",
      "https://www.rte-france.com/x",
      "https://www.netztransparenz.de/x",
      "https://data.fingrid.fi/x",
      "https://www.svk.se/x",
      "https://energinet.dk/x",
      "https://aemo.com.au/x",
      "https://www.ercot.com/x",
      "https://www.pjm.com/x",
      "https://www.nyiso.com/x",
      "https://www.iso-ne.com/x",
      "https://www.misoenergy.org/x",
    ]) {
      expect(isOfficialGridOperatorSource(u), u).toBe(true);
    }
    expect(isOfficialGridOperatorSource("https://blog.example.com/x")).toBe(false);
    expect(isOfficialGridOperatorSource(null)).toBe(false);
    expect(isOfficialGridOperatorSource(undefined)).toBe(false);
  });

  it("failsProjectionCheck allows TSO primaries, still bans weather/river", () => {
    const m = makeMarket({
      question: "Will GB day-ahead demand exceed 40 GW?",
      dataSources: ["https://data.elexon.co.uk/"],
    });
    const cand = (sourceUrl: string) => ({
      claim: "The operator published day-ahead national demand of 40.2 GW",
      sourceUrl,
    });
    expect(
      failsProjectionCheck(
        m,
        cand("https://data.elexon.co.uk/bmrs/api/v1/forecast/demand/day-ahead"),
      ),
    ).toBe(false);
    expect(
      failsProjectionCheck(m, cand("https://apidatos.ree.es/datos/demanda")),
    ).toBe(false);
    expect(
      failsProjectionCheck(m, cand("https://www.caiso.com/outlook/x.csv")),
    ).toBe(false);
    // Public weather/river forecast restatements stay banned forever.
    expect(
      failsProjectionCheck(m, cand("https://api.open-meteo.com/v1/forecast")),
    ).toBe(true);
    expect(
      failsProjectionCheck(m, cand("https://water.noaa.gov/gauges/x")),
    ).toBe(true);
    expect(
      failsProjectionCheck(m, cand("https://nwps.example/rfc/x")),
    ).toBe(true);
    // A river-gauge market bans everything, TSO or not.
    const river = makeMarket({
      question: "Will the Rhine gauge at Kaub read below 85 cm?",
    });
    expect(
      failsProjectionCheck(
        river,
        cand("https://data.elexon.co.uk/bmrs/api/v1/x"),
      ),
    ).toBe(true);
  });

  it("officialFeedsForUrl registers the real TSO data feeds", () => {
    const elexon = officialFeedsForUrl("https://www.elexon.co.uk/x", makeMarket());
    expect(
      elexon.some(
        (f) =>
          f.kind === "api" && f.url.includes("data.elexon.co.uk/bmrs/api/v1"),
      ),
    ).toBe(true);
    const ree = officialFeedsForUrl("https://www.ree.es/x", makeMarket());
    expect(
      ree.some((f) => f.kind === "api" && f.url.includes("apidatos.ree.es")),
    ).toBe(true);
    const caiso = officialFeedsForUrl("https://www.caiso.com/x", makeMarket());
    expect(
      caiso.some(
        (f) => f.kind === "api" && f.url.includes("caiso.com/outlook"),
      ),
    ).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 4. Direction-confidence ranking + multi-note rules.
// ---------------------------------------------------------------------------
describe("direction confidence + multi-note", () => {
  it("estimateDirectionConfidence: 0.4 at 50/50, ~1.0 at skewed odds", () => {
    expect(estimateDirectionConfidence(makeMarket())).toEqual({
      direction: "yes",
      confidence: 0.4,
    });
    expect(
      estimateDirectionConfidence(makeMarket({ odds: { yes: 0.97, no: 0.03 } }))
        .confidence,
    ).toBeCloseTo(0.964);
    expect(
      estimateDirectionConfidence(makeMarket({ odds: { yes: 0.2, no: 0.8 } })),
    ).toEqual({ direction: "no", confidence: 0.76 });
    // Verified evidence blends with the odds lean.
    expect(
      estimateDirectionConfidence(makeMarket(), 1).confidence,
    ).toBeCloseTo(0.7);
  });

  it("score = pot x directionConfidence x clamped time x multipliers", () => {
    const baseCtx = {
      nowMs: Date.now(),
      isNewMarket: false,
      hasOfficialApi: false,
      existingAcceptedOnMarket: 0,
      remainingSlotsOnMarket: 3,
      existingSubmissionsOnMarket: 1, // isolate score math from the +200k blitz boost
    };
    // 75/25 odds -> contested 1.8x, oddsDistance 0.5, cat focus 1.1:
    // 20 * 72 * 1.8 * 0.5 * 1.1 * 1.35 = 1924.56
    const r = scoreMarketForRanking(
      makeMarket({ odds: { yes: 0.75, no: 0.25 } }),
      baseCtx,
    );
    expect(r.score).toBeCloseTo(20 * 72 * 1.8 * 0.5 * 1.1 * 1.35, 0);
  });

  it("high-confidence multi-note softens the resubmit discount to 0.85", () => {
    const ctx = {
      nowMs: Date.now(),
      isNewMarket: false,
      hasOfficialApi: false,
      existingAcceptedOnMarket: 1,
      remainingSlotsOnMarket: 2,
      alreadySubmitted: true,
      multiNoteEnabled: true,
      existingSubmissionsOnMarket: 1,
    };
    // conf 0.964 >= 0.7 -> 0.85x discount, not 0.7x. 97/3 odds: contested
    // 0.35x & oddsDistance 0.06, cat focus 1.1.
    const hi = scoreMarketForRanking(
      makeMarket({ odds: { yes: 0.97, no: 0.03 } }),
      ctx,
    );
    expect(hi.score).toBeCloseTo(20 * 72 * 0.35 * 0.06 * 1.1 * 0.85 * 1.35, 0);
    // 50/50 -> conf 0.4 -> standard 0.7x; base 2851.2.
    const lo = scoreMarketForRanking(makeMarket(), ctx);
    expect(lo.score).toBeCloseTo(2851.2 * 0.7 * 1.35, 0);
  });

  it("sameDirectionOnly blocks the opposite side via chosen AND estimated locks", () => {
    const db = new DelphiDb(":memory:");
    const m = makeMarket();
    db.upsertMarket(m);
    expect(sameDirectionOnly(db, m, "no")).toBe(true);
    // Verified official reading fixes the side even before any submit.
    db.setState(`estimated_direction_${m.address}`, "yes");
    expect(sameDirectionOnly(db, m, "yes")).toBe(true);
    expect(sameDirectionOnly(db, m, "no")).toBe(false); // netting penalty guard
    db.setChosenDirection(m.address, "yes");
    expect(sameDirectionOnly(db, m, "no")).toBe(false);
  });

  it("multi-note: distinct facts pass, a duplicate is blocked", async () => {
    const db = new DelphiDb(":memory:");
    const m = riigikoguMarket();
    const distinct = await runFactChecks(
      {
        db,
        router: checkRouter() as never,
        mainstreamHeadlines: async () => [],
        knownMarketNotes: [
          "The justice committee scheduled bill 123 for a third reading.",
        ],
      },
      m,
      riigikoguCandidate(),
    );
    expect(distinct.failed).not.toContain("notAlreadyKnown");
    const dup = await runFactChecks(
      {
        db,
        router: checkRouter() as never,
        mainstreamHeadlines: async () => [],
        knownMarketNotes: [
          "The Riigikogu published the final vote tally for bill 123: 58 for, 40 against.",
        ],
      },
      m,
      riigikoguCandidate(),
    );
    expect(dup.pass).toBe(false);
    expect(dup.failed).toContain("notAlreadyKnown");
  });
});

// ---------------------------------------------------------------------------
// 5. Primary follow-through: secondary fact -> 1 site:<official> search -> upgrade.
// ---------------------------------------------------------------------------
describe("followThroughToOfficialSource", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("upgrades a secondary claim to the verified official primary URL", async () => {
    const db = new DelphiDb(":memory:");
    const m = makeMarket({
      question: "Will Christie's Evening Sale exceed $5 million?",
      dataSources: ["https://www.christies.com/en/auction/evening-sale-12345"],
    });
    const OFFICIAL = "https://www.christies.com/results/evening-sale";
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown) => {
        const u = String(input);
        if (u.includes("sx.test")) {
          return new Response(
            JSON.stringify({
              results: [
                {
                  title: "Evening Sale results",
                  url: OFFICIAL,
                  content:
                    "christies evening sale realised million pounds results",
                },
              ],
            }),
            { status: 200 },
          );
        }
        return new Response(
          ("Christie's evening sale realised million pounds results announced. " +
            "The sale set new records across categories. ").repeat(6),
          { status: 200, headers: { "content-type": "text/plain" } },
        );
      }),
    );
    const res = await followThroughToOfficialSource(
      m,
      {
        claim: "Christie's evening sale realised million pounds results",
        sourceUrl: "https://www.mutualart.com/auction/x",
      },
      { db, cfg: testCfg() } as never,
    );
    expect(res).toMatchObject({ url: OFFICIAL, verifiedPrimary: true });
  });

  it("returns null when no official page backs the claim", async () => {
    const db = new DelphiDb(":memory:");
    const m = makeMarket({
      question: "Will Christie's Evening Sale exceed $5 million?",
      dataSources: [],
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(JSON.stringify({ results: [] }), { status: 200 }),
      ),
    );
    const res = await followThroughToOfficialSource(
      m,
      { claim: "unrelated rumor", sourceUrl: "https://blog.example/x" },
      { db, cfg: testCfg() } as never,
    );
    expect(res).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// 6. No invented organizer domains — an aggregator-only market never conjures
//    a .com out of the question text.
// ---------------------------------------------------------------------------
describe("no invented organizer domains", () => {
  it("mutualart-only market watches nothing — never invents christies.com", () => {
    const db = new DelphiDb(":memory:");
    const m = makeMarket({
      question: "Will Christie's Evening Sale exceed $5 million?",
      dataSources: ["https://www.mutualart.com/auction/christies"],
    });
    discoverWatchedSourcesForMarket(m, db);
    const rows = db.listWatchedSourcesForMarket(m.address);
    expect(rows.some((r) => r.url.includes("christies"))).toBe(false);
    expect(rows.some((r) => r.url.includes("mutualart"))).toBe(false);
    // A market listing the real organizer domain gets it watched.
    const m2 = makeMarket({
      address: "0x" + "c".repeat(40),
      question: "Will Christie's Evening Sale exceed $5 million?",
      dataSources: ["https://www.christies.com/en/auction/evening-sale-12345"],
    });
    discoverWatchedSourcesForMarket(m2, db);
    const rows2 = db.listWatchedSourcesForMarket(m2.address);
    expect(rows2.some((r) => r.url.includes("christies.com"))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 7. Credible-press evidence — wires pass at the 0.65 confidence bar,
//    junk sources always fail.
// ---------------------------------------------------------------------------
describe("credible-press source gate", () => {
  const reutersCand = (over: Record<string, unknown> = {}) => ({
    claim:
      "Reuters reported that the Riigikogu passed bill 123 with 58 votes in favour",
    dateUtc: hrs(-0.1),
    direction: "yes" as const,
    sourceUrl: "https://www.reuters.com/world/riigikogu-bill-123",
    sourceType: "news",
    note: `Reuters reported that the Riigikogu passed bill 123 with 58 votes in favour on ${new Date().toISOString().slice(0, 10)}.`,
    ...over,
  });

  it("a wire/national outlet passes at 0.91", async () => {
    const res = await runFactChecks(
      {
        db: new DelphiDb(":memory:"),
        router: checkRouter() as never,
        mainstreamHeadlines: async () => [],
      },
      riigikoguMarket(),
      reutersCand(),
    );
    expect(res.failed).not.toContain("isOfficialPrimarySource");
    expect(res.pass).toBe(true);
  });

  it("the same outlet PASSES at 0.65 (the confidence bar) but FAILS at 0.60", async () => {
    const at65 = await runFactChecks(
      {
        db: new DelphiDb(":memory:"),
        router: checkRouter({
          ...ALL_PASS_CHECK,
          matches_resolution_criteria: 0.7,
          confidence: 0.65,
        }) as never,
        mainstreamHeadlines: async () => [],
      },
      riigikoguMarket(),
      reutersCand(),
    );
    expect(at65.pass).toBe(true);
    const at60 = await runFactChecks(
      {
        db: new DelphiDb(":memory:"),
        router: checkRouter({
          ...ALL_PASS_CHECK,
          matches_resolution_criteria: 0.7,
          confidence: 0.6,
        }) as never,
        mainstreamHeadlines: async () => [],
      },
      riigikoguMarket(),
      reutersCand(),
    );
    expect(at60.pass).toBe(false);
    // Confidence below the bar fails the LLM gates, never the source gate.
    expect(at60.failed).not.toContain("isOfficialPrimarySource");
    expect(at60.failed).toContain("matchesExactSubject");
  });

  it("blogs/forums/aggregators ALWAYS fail, even at 0.99", async () => {
    for (const host of [
      "https://myblog.blogspot.com/x",
      "https://www.reddit.com/r/x",
      "https://www.mutualart.com/auction/x",
      "https://medium.com/@x/y",
      "https://news.google.com/articles/x",
    ]) {
      const router = checkRouter({ ...ALL_PASS_CHECK, confidence: 0.99 });
      const res = await runFactChecks(
        {
          db: new DelphiDb(":memory:"),
          router: router as never,
          mainstreamHeadlines: async () => [],
        },
        riigikoguMarket(),
        reutersCand({ sourceUrl: host }),
      );
      expect(res.pass, host).toBe(false);
      expect(res.failed, host).toContain("isOfficialPrimarySource");
      // Deterministic rejection never even spends a checker call.
      expect(router.checkGateJson).not.toHaveBeenCalled();
    }
  });
});

// ---------------------------------------------------------------------------
// 8. Single-checker rebuild — fresh candidates skip rewrite + re-check;
//    changed notes re-check with ONLY the original checker provider.
// ---------------------------------------------------------------------------
describe("single-checker rebuild", () => {
  beforeEach(() => {
    mockOfficial.value = [
      {
        fetcher: "riigikogu-votes",
        summary:
          "The Riigikogu published the final vote tally for bill 123: 58 for, 40 against",
        sourceUrl: "https://api.riigikogu.ee/api/votings/123",
        title: "votings",
        publisher: "Riigikogu API",
        retrievedAtUtc: new Date().toISOString(),
        sourceUpdatedAtUtc: hrs(-3),
        csvPath: undefined,
      },
    ];
  });

  const routerMocks = () => ({
    writeJson: vi.fn(async () => ({
      data: {
        note: `The Riigikogu's official API published the final vote tally for bill 123: 58 for, 40 against, recorded ${new Date().toISOString().slice(0, 10)}.`,
        summaryOneLine: "vote tally",
      },
      provider: "gemini_lite",
    })),
    checkGateJson: vi.fn(
      async (_prompt: string, _opts?: { onlyProvider?: string }) => ({
        data: ALL_PASS_CHECK,
        provider: "gemini_lite" as const,
      }),
    ),
  });

  it("fresh <2m candidate on unchanged feed: no rewrite, NO LLM re-check", async () => {
    const router = routerMocks();
    const res = await rebuildFreshBeforeSubmit(
      riigikoguMarket(),
      {
        direction: "yes",
        note: "existing note",
        sourceUrl: "https://api.riigikogu.ee/api/votings/123",
        createdAt: hrs(-0.016), // ~58s ago
        checkerProvider: "gemini_lite",
      },
      {
        db: new DelphiDb(":memory:"),
        cfg: testCfg(),
        router: router as never,
      } as never,
    );
    expect(res.ok).toBe(true);
    expect(res.note).toBe("existing note");
    expect(res.reason).toContain("skipped rewrite");
    expect(router.writeJson).not.toHaveBeenCalled();
    expect(router.checkGateJson).not.toHaveBeenCalled();
  });

  it("changed note re-runs ONLY the same checkerProvider (never DeepSeek)", async () => {
    const router = routerMocks();
    const res = await rebuildFreshBeforeSubmit(
      riigikoguMarket(),
      {
        direction: "yes",
        note: "old note",
        sourceUrl: "https://api.riigikogu.ee/api/votings/123",
        createdAt: hrs(-1), // stale enough to rebuild
        checkerProvider: "gemini_lite",
      },
      {
        db: new DelphiDb(":memory:"),
        cfg: testCfg(),
        router: router as never,
      } as never,
    );
    expect(router.writeJson).toHaveBeenCalled();
    expect(router.checkGateJson).toHaveBeenCalled();
    const opts = router.checkGateJson.mock.calls[0]![1] as {
      onlyProvider?: string;
    };
    expect(opts.onlyProvider).toBe("gemini_lite");
    expect(res.ok).toBe(true);
  });

  it("ProviderRouter.checkGateJson onlyProvider never falls back across models", async () => {
    const calls: string[] = [];
    const res = (payload: unknown, status = 200) =>
      new Response(JSON.stringify(payload), {
        status,
        headers: { "content-type": "application/json" },
      });
    const chatOk = (payload: unknown) =>
      res({ choices: [{ message: { content: JSON.stringify(payload) } }] });
    const geminiOk = (payload: unknown) =>
      res({
        candidates: [
          { content: { parts: [{ text: JSON.stringify(payload) }] } },
        ],
        usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 },
      });
    const fetchFn = (async (input: unknown) => {
      const url = String(input);
      calls.push(url);
      if (url.includes("generativelanguage")) return geminiOk({ ok: true });
      if (url.includes("api.deepseek.com")) return chatOk({ ok: true });
      return chatOk({ ok: true });
    }) as typeof fetch;
    const cfg = testCfg();
    const db = new DelphiDb(":memory:");
    const router = new ProviderRouter(cfg, db, {
      fetchFn,
      deepseek: new DeepSeekClient(cfg, db, { fetchFn }),
      sleep: async () => {},
    });

    const g = await router.checkGateJson<{ ok: boolean }>("p", {
      label: "x",
      onlyProvider: "gemini_lite",
    });
    expect(g.provider).toBe("gemini_lite");
    expect(calls.some((u) => u.includes("api.deepseek.com"))).toBe(false);

    calls.length = 0;
    const d = await router.checkGateJson<{ ok: boolean }>("p", {
      label: "x",
      onlyProvider: "deepseek",
    });
    expect(d.provider).toBe("deepseek");
    expect(calls.some((u) => u.includes("generativelanguage"))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 9. Admin coverage stats — private dashboard only, zero public leak.
// ---------------------------------------------------------------------------
describe("coverage stats + public leak check", () => {
  it("coverageStats counts open / researched / accepted markets", () => {
    const db = new DelphiDb(":memory:");
    const m1 = makeMarket();
    const m2 = makeMarket({ address: "0x" + "c".repeat(40) });
    db.upsertMarket(m1);
    db.upsertMarket(m2);
    setResearchedAt(db, m1.address, hrs(-1));
    db.recordSubmission({ marketAddress: m1.address });
    (
      db as unknown as { db: import("better-sqlite3").Database }
    ).db.prepare("UPDATE submissions SET verdict = 'accepted'").run();
    expect(db.coverageStats()).toEqual({
      openMarkets: 2,
      researchedMarkets: 1,
      marketsWithAccepted: 1,
    });
  });

  it("private dashboard exposes watcher.coverage; public showcase leaks nothing", () => {
    const db = new DelphiDb(":memory:");
    db.upsertMarket(makeMarket());
    const priv = getDelphiPrivateDashboard(db);
    expect(priv.watcher.coverage).toEqual({
      openMarkets: 1,
      researchedMarkets: 0,
      marketsWithAccepted: 0,
    });
    const pub = getDelphiPublicShowcase(db);
    expect(JSON.stringify(pub)).not.toContain("coverage");
    expect(JSON.stringify(pub)).not.toContain("researchedMarkets");
  });
});

// ---------------------------------------------------------------------------
// 10. Cleanup regression scan — the replaced paths must stay gone.
// ---------------------------------------------------------------------------
describe("cleanup regression scan", () => {
  const walk = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory()
        ? walk(join(dir, e.name))
        : e.name.endsWith(".ts")
          ? [join(dir, e.name)]
          : [],
    );
  const files = walk(join(process.cwd(), "src"));

  it("no latestRanked.slice(0, 20) starvation cap remains in src/", () => {
    for (const f of files) {
      const src = readFileSync(f, "utf8");
      expect(
        /latestRanked\.slice\(\s*0\s*,\s*20\s*\)/.test(src),
        f,
      ).toBe(false);
    }
  });

  it("no 6h search CACHE_TTL_MS remains in src/", () => {
    for (const f of files) {
      const src = readFileSync(f, "utf8");
      expect(/\bCACHE_TTL_MS\s*=\s*6\s*\*\s*60/.test(src), f).toBe(false);
    }
  });

  it("PROJECTION_RE no longer bans official TSO forecast endpoints", () => {
    // The BMRS day-ahead forecast IS official primary TSO data — the old
    // per-endpoint bans inside the projection regex are gone for good.
    expect(PROJECTION_RE.source).not.toContain("bmrs");
    expect(/forecast\\?\/demand/.test(PROJECTION_RE.source)).toBe(false);
    // ...but the weather/river bans are still there.
    expect(PROJECTION_RE.source).toContain("open-meteo");
    expect(PROJECTION_RE.source).toContain("pegelonline");
    expect(PROJECTION_RE.source).toContain("nwps");
  });
});
