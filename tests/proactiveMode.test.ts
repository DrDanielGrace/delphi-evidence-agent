import { describe, expect, it, vi, afterEach } from "vitest";
import type { Config } from "../src/config/env.js";
import { DelphiDb } from "../src/db/sqlite.js";
import {
  extractElexonRows,
  fetchOfficialGridTso,
  isFetcherErrorText,
  parseCaisoCsvRows,
  validateCaisoCsv,
} from "../src/sources/officialApis.js";
import {
  buildCleanFallbackQueryPlan,
  isAllowedEvidenceDomain,
  isOfficialPrimaryDomain,
  rewordQueryForRetry,
  searchWeb,
} from "../src/sources/search.js";
import {
  failsAbsenceAsProofCheck,
  isDistinctProceduralStep,
  publishedAfterMarketOpened,
  runFactChecks,
} from "../src/pipeline/factChecks.js";
import {
  autoSubmitAllowed,
  checkStanding,
  runResearchCycle,
  STRIKE_AUTO_STOP_LIMIT,
  updateStrikeCount,
  watchdogStuckCandidates,
} from "../src/pipeline/researcher.js";
import { scoreOddsOpportunity } from "../src/config/scoring.js";
import {
  runSelfReportingAlerts,
  selectNextSweepBatch,
} from "../src/scheduler.js";
import { renderDashboardHtml } from "../src/notify/uiV2.js";
import { makeMarket } from "./helpers.js";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const hrs = (h: number) =>
  new Date(Date.now() + h * 3600e3).toISOString();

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
const checkRouter = (verdict: unknown = ALL_PASS_CHECK) => ({
  checkGateJson: vi.fn(async () => ({
    data: verdict,
    provider: "gemini_lite" as const,
  })),
});

const artifactsDir = mkdtempSync(join(tmpdir(), "delphi-proactive-"));

afterEach(() => vi.unstubAllGlobals());

// ===========================================================================
// Replay #551 — Austrian Parliament SPKMG "Beschlossen" (positive status)
// ===========================================================================
describe("replay #551 — Austrian SPKMG 'Beschlossen' passes absence gate", () => {
  const market = () =>
    makeMarket({
      category: "votes_government",
      question:
        "Will the Austrian National Council adopt the SPKMG bill by the deadline?",
      resolutionCriteria:
        "Resolves YES if parlament.gv.at shows the SPKMG bill adopted (Beschluss) before the deadline.",
      dataSources: ["https://www.parlament.gv.at/"],
    });
  it("an official page recording Status 'Beschlossen' is NOT absence-as-proof", () => {
    const c = {
      claim:
        "parlament.gv.at shows no recorded vote tally yet for SPKMG, but the bill page now lists Status 'Beschlossen' (adopted) as of 03.12.2026.",
      note: "The official parlament.gv.at dossier for the SPKMG bill lists Status 'Beschluss' / 'Beschlossen' dated 03.12.2026.",
      dateUtc: hrs(-2),
      direction: "yes" as const,
      sourceUrl: "https://www.parlament.gv.at/gegenstand/XXVII/ME/1",
    };
    expect(failsAbsenceAsProofCheck(market(), c)).toBe(false);
  });
  it("pure pre-deadline absence without a positive status still fails", () => {
    const c = {
      claim:
        "parlament.gv.at has not yet published any vote or record for the SPKMG bill.",
      note: "The official dossier does not yet list a vote.",
      dateUtc: hrs(-2),
      direction: "yes" as const,
      sourceUrl: "https://www.parlament.gv.at/gegenstand/XXVII/ME/1",
    };
    expect(failsAbsenceAsProofCheck(market(), c)).toBe(true);
  });
});

// ===========================================================================
// Replay #576 — Estonia err.ee Finance Committee note (trusted broadcaster)
// ===========================================================================
describe("replay #576 — err.ee credible-press path + junk-source ban", () => {
  const market = () =>
    makeMarket({
      category: "votes_government",
      question:
        "Will the Riigikogu Finance Committee advance the budget bill by the deadline?",
      resolutionCriteria: "Per err.ee / riigikogu.ee reporting.",
      dataSources: ["https://news.err.ee/"],
      listedAt: hrs(-48),
    });
  it("www.err.ee upgrades to official-primary via registrable-domain equivalence", () => {
    // Market lists news.err.ee — www.err.ee shares registrable err.ee.
    expect(
      isOfficialPrimaryDomain("https://www.err.ee/123/article", market()),
    ).toBe(true);
  });
  it("credible press is allowed even when NOT market-listed; junk stays banned", () => {
    for (const u of [
      "https://www.err.ee/123/x",
      "https://orf.at/stories/1",
      "https://yna.co.kr/view/1",
      "https://www.jpost.com/israel-news/article-1",
      "https://www.reuters.com/world/x-2026-12-04/",
      "https://www.bbc.com/news/articles/abc",
      "https://www.nytimes.com/2026/12/04/world/x.html",
    ]) {
      expect(isAllowedEvidenceDomain(u, market())).toBe(true);
    }
    // Social, blogs, wikis, prediction markets, aggregators — all banned.
    for (const u of [
      "https://x.com/user/status/1",
      "https://twitter.com/user/status/1",
      "https://www.reddit.com/r/x/comments/1",
      "https://medium.com/@x/y",
      "https://x.substack.com/p/y",
      "https://myblog.blogspot.com/x",
      "https://en.wikipedia.org/wiki/X",
      "https://polymarket.com/event/x",
      "https://kalshi.com/markets/x",
      "https://www.mutualart.com/Artwork/x",
      "https://news.google.com/articles/x",
      "https://www.msn.com/en-us/news/x",
      "https://liquipedia.net/dota2/X",
    ]) {
      expect(isAllowedEvidenceDomain(u, market())).toBe(false);
    }
    // Homepages are never evidence, even on an allowed host.
    expect(isAllowedEvidenceDomain("https://www.err.ee/", market())).toBe(false);
    expect(isAllowedEvidenceDomain("not-a-url", market())).toBe(false);
  });
  it("a wire note passes all gates at the 0.65 confidence bar", async () => {
    const res = await runFactChecks(
      {
        db: new DelphiDb(":memory:"),
        router: checkRouter({
          ...ALL_PASS_CHECK,
          matches_resolution_criteria: 0.87,
          confidence: 0.87,
        }) as never,
        mainstreamHeadlines: async () => [],
      },
      market(),
      {
        claim:
          "ERR News reported the Riigikogu Finance Committee voted 7-2 to send budget bill 123 to plenary on 04.12.2026.",
        dateUtc: hrs(-0.1),
        direction: "yes",
        sourceUrl: "https://www.err.ee/1600999/finance-committee-budget",
        sourceType: "news",
        note: "ERR News (err.ee) reported the Riigikogu Finance Committee voted 7-2 to advance budget bill 123 to plenary on 04.12.2026.",
      },
    );
    expect(res.failed).not.toContain("isOfficialPrimarySource");
    expect(res.pass).toBe(true);
  });
});

// ===========================================================================
// HARD source_supports_fact fabrication check
// ===========================================================================
describe("HARD source_supports_fact fabrication check", () => {
  const market = () =>
    makeMarket({
      category: "votes_government",
      question: "Will parliament pass bill X by the deadline?",
      resolutionCriteria: "Per the official parliament record.",
      dataSources: ["https://www.parlament.gv.at/"],
      listedAt: hrs(-48),
    });
  const cand = () => ({
    claim:
      "The National Council passed bill X by 96 votes to 74 on 04.12.2026.",
    dateUtc: hrs(-0.1),
    direction: "yes" as const,
    sourceUrl: "https://www.parlament.gv.at/gegenstand/XXVII/I/1",
    sourceType: "official",
    note: "parlament.gv.at records bill X passed 96 votes to 74 on 04.12.2026 with quorum present and publication pending in the official journal.",
    sourceExcerpt:
      "Beschluss des Nationalrates vom 04.12.2026: Gesetz X angenommen mit 96 zu 74 Stimmen.",
  });
  it("source_supports_fact:false ALWAYS fails even at 0.99 conf / 0.99 crit", async () => {
    const res = await runFactChecks(
      {
        db: new DelphiDb(":memory:"),
        router: checkRouter({
          ...ALL_PASS_CHECK,
          source_supports_fact: false,
          matches_resolution_criteria: 0.99,
          confidence: 0.99,
        }) as never,
        mainstreamHeadlines: async () => [],
      },
      market(),
      cand(),
    );
    expect(res.pass).toBe(false);
    expect(res.failed).toContain("sourceSupportsFact");
  });
  it("missing source_supports_fact fails closed (malformed -> unavailable)", async () => {
    const res = await runFactChecks(
      {
        db: new DelphiDb(":memory:"),
        router: checkRouter({
          exact_entity_match: true,
          matches_resolution_criteria: 0.95,
          confidence: 0.95,
          likely_duplicate: false,
          adds_material_value: true,
          // source_supports_fact deliberately absent — has other keys so
          // it is a real verdict, and the hard check must fail closed.
        }) as never,
        mainstreamHeadlines: async () => [],
      },
      market(),
      cand(),
    );
    expect(res.pass).toBe(false);
    expect(res.failed).toContain("sourceSupportsFact");
  });
});

// ===========================================================================
// Pre-event 0.55 / 0.65 checker bar — live #650 / #654 / #570 replays
// ===========================================================================
describe("pre-event 0.55/0.65 bar — mid-event leading facts pass", () => {
  const runWith = (
    verdict: unknown,
    market: ReturnType<typeof makeMarket>,
    cand: Record<string, unknown>,
  ) =>
    runFactChecks(
      {
        db: new DelphiDb(":memory:"),
        router: checkRouter(verdict) as never,
        mainstreamHeadlines: async () => [],
      },
      market,
      cand as never,
    );

  it("#650 USGS Kilauea tiltmeter (crit 0.55, conf 0.72) passes", async () => {
    const m = makeMarket({
      category: "official_statistics",
      question:
        "Will USGS HVO report Kilauea summit tiltmeter inflation above threshold by the deadline?",
      resolutionCriteria:
        "Resolves YES per a dated USGS HVO monitoring notice for Kilauea summit tilt.",
      dataSources: ["https://www.usgs.gov/volcanoes/kilauea"],
      listedAt: hrs(-48),
    });
    const res = await runWith(
      {
        source_supports_fact: true,
        exact_entity_match: true,
        matches_resolution_criteria: 0.55,
        adds_new_fact: true,
        likely_duplicate: false,
        adds_material_value: true,
        confidence: 0.72,
        reason: "dated mid-event tilt reading",
      },
      m,
      {
        claim:
          "USGS HVO posted a new monitoring notice: Kilauea summit tiltmeter UWD recorded 12.4 microradians of inflationary tilt over the past 48 hours.",
        dateUtc: hrs(-0.1),
        direction: "yes",
        sourceUrl: "https://www.usgs.gov/volcanoes/kilauea/monitoring",
        sourceType: "usgs",
        note: "USGS HVO's monitoring page shows a dated tiltmeter measurement: UWD recorded 12.4 microradians inflation over 48h.",
        sourceExcerpt:
          "HVO monitoring notice 04.12.2026: UWD tiltmeter recorded 12.4 microradians of inflationary tilt.",
      },
    );
    expect(res.pass).toBe(true);
    expect(res.failed).toEqual([]);
  });

  it("#654 FIDE Game 10 mid-match score (crit 0.55, conf 0.72) passes", async () => {
    const m = makeMarket({
      category: "niche_communities",
      question: "Will Player A win the FIDE match by game 14?",
      resolutionCriteria:
        "Resolves YES if Player A clinches the match within 14 games per fide.com.",
      dataSources: ["https://www.fide.com/"],
      listedAt: hrs(-96),
    });
    const res = await runWith(
      {
        source_supports_fact: true,
        exact_entity_match: true,
        matches_resolution_criteria: 0.55,
        adds_new_fact: true,
        likely_duplicate: false,
        adds_material_value: true,
        confidence: 0.72,
        reason: "mid-match official score shifts probability",
      },
      m,
      {
        claim:
          "FIDE published the Game 10 result: Player A won and leads 6-4 with 4 games remaining.",
        dateUtc: hrs(-0.1),
        direction: "yes",
        sourceUrl: "https://www.fide.com/match/game10",
        sourceType: "official",
        note: "fide.com shows Player A won Game 10 to lead 6-4; needs 1.5 more points of 4 remaining games to clinch.",
        sourceExcerpt:
          "Game 10 result: Player A wins. Match score: 6-4 after 10 of 14 games.",
      },
    );
    expect(res.pass).toBe(true);
    expect(res.failed).toEqual([]);
  });

  it("#570 Knesset 7-day clock procedural step (crit 0.55, conf 0.72) passes", async () => {
    const m = makeMarket({
      category: "votes_government",
      question: "Will the Knesset pass bill 556 by the deadline?",
      resolutionCriteria:
        "Resolves YES if knesset.gov.il records passage of bill 556.",
      dataSources: ["https://main.knesset.gov.il/"],
      listedAt: hrs(-72),
    });
    const res = await runWith(
      {
        source_supports_fact: true,
        exact_entity_match: true,
        matches_resolution_criteria: 0.55,
        adds_new_fact: true,
        likely_duplicate: false,
        adds_material_value: true,
        confidence: 0.72,
        reason: "new dated procedural step starts the clock",
      },
      m,
      {
        claim:
          "The Knesset agenda published on 04.12.2026 lists bill 556 for first reading, starting the 7-day procedural clock.",
        dateUtc: hrs(-0.1),
        direction: "yes",
        sourceUrl: "https://main.knesset.gov.il/Activity/plenum/agenda",
        sourceType: "official",
        note: "knesset.gov.il agenda dated 04.12.2026 schedules bill 556 for first reading — the 7-day clock to passage begins.",
        sourceExcerpt:
          "Knesset plenum agenda 04.12.2026: bill 556 scheduled for first reading.",
      },
    );
    expect(res.pass).toBe(true);
    expect(res.failed).toEqual([]);
  });
});

// ===========================================================================
// Replay #540/#541 — USGS HVO Kilauea tiltmeter notices + checker-zero
// ===========================================================================
describe("replay #540/#541 — USGS tiltmeter notice + checker-zero handling", () => {
  const market = () =>
    makeMarket({
      category: "official_statistics",
      question:
        "Will USGS HVO report Kilauea summit tiltmeter inflation above threshold by the deadline?",
      resolutionCriteria:
        "Resolves YES per a dated USGS HVO monitoring notice for Kilauea summit tilt.",
      dataSources: ["https://www.usgs.gov/volcanoes/kilauea"],
      listedAt: hrs(-48),
    });
  it("a fresh dated USGS monitoring notice passes deterministic gates + all-pass checker", async () => {
    const res = await runFactChecks(
      {
        db: new DelphiDb(":memory:"),
        router: checkRouter() as never,
        mainstreamHeadlines: async () => [],
      },
      market(),
      {
        claim:
          "USGS HVO posted a new monitoring notice: Kilauea summit tiltmeter UWD recorded 12.4 microradians of inflationary tilt over the past 48 hours.",
        dateUtc: hrs(-0.1),
        direction: "yes",
        sourceUrl: "https://www.usgs.gov/volcanoes/kilauea/monitoring",
        sourceType: "usgs",
        note: "USGS HVO's monitoring page shows a new dated tiltmeter measurement: UWD recorded 12.4 microradians inflation over 48h.",
      },
    );
    expect(res.pass).toBe(true);
  });
  it("malformed/empty checker JSON logs [checker-zero] and sets checkerUnavailable", async () => {
    const logs: string[] = [];
    const orig = console.log;
    console.log = (m: unknown) => logs.push(String(m));
    try {
      const router = {
        checkGateJson: vi.fn(async () => ({
          data: {}, // valid JSON but missing every required key
          provider: "gemini_lite" as const,
        })),
      };
      const res = await runFactChecks(
        {
          db: new DelphiDb(":memory:"),
          router: router as never,
          mainstreamHeadlines: async () => [],
        },
        market(),
        {
          claim:
            "USGS HVO posted a new monitoring notice: tiltmeter UWD recorded 12.4 microradians of inflation on 2026-12-04.",
          dateUtc: hrs(-0.1),
          direction: "yes",
          sourceUrl: "https://www.usgs.gov/volcanoes/kilauea/monitoring",
          note: "USGS HVO posted a dated tiltmeter measurement: UWD recorded 12.4 microradians of inflationary tilt on 2026-12-04.",
        },
      );
      expect(res.checkerUnavailable).toBe(true);
      expect(res.pass).toBe(false);
      expect(logs.some((l) => l.includes("[checker-zero]"))).toBe(true);
      expect(
        logs.some((l) => l.includes("malformed_or_empty_json")),
      ).toBe(true);
    } finally {
      console.log = orig;
    }
  });
});

// ===========================================================================
// Replay #570 — stuck awaiting_checker watchdog
// ===========================================================================
describe("replay #570 — stuck candidate watchdog", () => {
  const seedStuck = (db: DelphiDb, market: ReturnType<typeof makeMarket>) => {
    db.upsertMarket(market);
    const id = db.insertCandidate({
      marketAddress: market.address,
      claim:
        "The Knesset Constitution Committee voted 9-3 to advance bill 556 on 04.12.2026.",
      direction: "yes",
      sourceUrl: "https://main.knesset.gov.il/Activity/committees/constitution/123",
      note: "The Knesset Constitution Committee voted 9-3 to advance bill 556 to the plenary on 04.12.2026.",
      status: "awaiting_checker",
      blockReason: "awaiting_checker:2099-01-01T00:00:00.000Z",
      scores: {
        rationale: JSON.stringify({ dateUtc: hrs(-2) }),
      } as never,
    });
    // Age it past the 10-min stuck threshold.
    (db as unknown as { db: { prepare: (s: string) => { run: (...a: unknown[]) => unknown } } }).db
      .prepare("UPDATE candidates SET created_at = ? WHERE id = ?")
      .run(new Date(Date.now() - 15 * 60_000).toISOString(), id);
    return id;
  };

  it("requeues once, runs the checker, promotes to queued_ready", async () => {
    const db = new DelphiDb(":memory:");
    const market = makeMarket({
      category: "votes_government",
      question: "Will the Knesset pass bill 556 by the deadline?",
      resolutionCriteria:
        "Resolves YES per knesset.gov.il records for bill 556.",
      dataSources: ["https://knesset.gov.il/"],
      listedAt: hrs(-48),
    });
    const id = seedStuck(db, market);
    const res = await watchdogStuckCandidates({
      db,
      router: checkRouter() as never,
      cfg: { dryRun: true } as never,
    } as never);
    expect(res.requeued).toBe(1);
    expect(res.promoted).toBe(1);
    const row = (db as unknown as { db: { prepare: (s: string) => { get: (a: unknown) => { status: string } } } }).db
      .prepare("SELECT status FROM candidates WHERE id = ?")
      .get(id);
    expect(row.status).toBe("queued_ready");
  });

  it("a candidate already requeued once drops to stale/watchdog_stuck_timeout", async () => {
    const db = new DelphiDb(":memory:");
    const market = makeMarket({ listedAt: hrs(-48) });
    db.upsertMarket(market);
    const id = db.insertCandidate({
      marketAddress: market.address,
      claim: "stuck",
      direction: "yes",
      note: "n",
      status: "awaiting_checker",
    });
    const raw = (db as unknown as { db: { prepare: (s: string) => { run: (...a: unknown[]) => unknown } } }).db;
    raw
      .prepare("UPDATE candidates SET created_at = ?, rationale = ? WHERE id = ?")
      .run(
        new Date(Date.now() - 30 * 60_000).toISOString(),
        JSON.stringify({ watchdogRequeues: 1 }),
        id,
      );
    const res = await watchdogStuckCandidates({ db, cfg: { dryRun: true } as never } as never);
    expect(res.dropped).toBe(1);
    const row = (db as unknown as { db: { prepare: (s: string) => { get: (a: unknown) => { status: string; block_reason: string } } } }).db
      .prepare("SELECT status, block_reason FROM candidates WHERE id = ?")
      .get(id);
    expect(row.status).toBe("stale");
    expect(row.block_reason).toBe("watchdog_stuck_timeout");
  });
});

// ===========================================================================
// A1 — fetcher-error firewall + grid fetchers
// ===========================================================================
describe("fetcher-error firewall", () => {
  it("isFetcherErrorText flags exceptions/HTTP errors/stack traces", () => {
    expect(isFetcherErrorText("Fetcher error: (data ?? []) is not iterable")).toBe(true);
    expect(isFetcherErrorText("HTTP 404")).toBe(true);
    expect(isFetcherErrorText("TypeError: x is undefined")).toBe(true);
    expect(isFetcherErrorText("ECONNREFUSED")).toBe(true);
    expect(isFetcherErrorText("at fetchOfficialGridTso (officialApis.ts:238)")).toBe(true);
    expect(isFetcherErrorText("USGS tiltmeter recorded 12.4 µrad inflation")).toBe(false);
    expect(isFetcherErrorText(null)).toBe(false);
    expect(isFetcherErrorText("")).toBe(false);
  });
});

describe("grid fetchers — Elexon BMRS + CAISO live shapes", () => {
  it("Elexon { metadata, data: [...] } object shape parses", () => {
    const rows = extractElexonRows({
      metadata: { count: 2 },
      data: [
        {
          startTime: "2026-12-04T12:00:00Z",
          publishTime: "2026-12-04T11:30:00Z",
          nationalDemand: 38500,
          transmissionSystemDemand: 36100,
        },
        {
          startTime: "2026-12-04T12:30:00Z",
          publishTime: "2026-12-04T11:30:00Z",
          nationalDemand: 39200,
        },
      ],
    });
    expect(rows.length).toBe(2);
    expect(rows[0]!.mw).toBe(38500);
  });
  it("Elexon bare-array outturn/summary shape also parses (demand field)", () => {
    const rows = extractElexonRows([
      { recordType: "FOO", startTime: "2026-12-04T12:00:00Z", demand: 37000 },
      { recordType: "FOO", startTime: "bad", demand: 37000 },
      { recordType: "FOO", startTime: "2026-12-04T12:30:00Z", demand: 5 }, // <100 rejected
    ]);
    expect(rows.length).toBe(1);
  });
  it("CAISO HH:MM Pacific CSV parses Current demand column first", () => {
    const csv =
      "Time,Day ahead forecast,Hour ahead forecast,Current demand,Demand response\n" +
      "00:00,22864,22372,22276,\n" +
      "00:05,22870,22400,22310,\n";
    const rows = parseCaisoCsvRows(csv);
    expect(rows.length).toBe(2);
    expect(rows[0]!.mw).toBe(22276); // Current demand, not the forecasts
    // HH:MM Pacific converted to a parseable ISO instant (UTC).
    expect(Number.isFinite(Date.parse(rows[0]!.at))).toBe(true);
    expect(rows[0]!.at).toMatch(/T\d{2}:00:00\.000Z$/);
  });
  it("CAISO falls back to Hour ahead when Current demand is missing", () => {
    const csv =
      "Time,Day ahead forecast,Hour ahead forecast,Current demand\n" +
      "00:00,22864,22372,\n";
    const rows = parseCaisoCsvRows(csv);
    expect(rows[0]!.mw).toBe(22372);
  });
  it("HTML/404 page is rejected by validateCaisoCsv", () => {
    expect(validateCaisoCsv("<!DOCTYPE html><html><body>404</body></html>")).toBe(false);
    expect(validateCaisoCsv("Time,Current demand\n00:00,22276\n")).toBe(true);
  });
  it("fetchOfficialGridTso falls back to netdemand.csv when primary 404s and never returns 'Fetcher error'", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (u: unknown) => {
        const url = String(u);
        if (url.includes("/outlook/current/demand.csv"))
          return new Response("<!DOCTYPE html><html>404</html>", { status: 404 });
        if (url.includes("/outlook/current/netdemand.csv"))
          return new Response(
            "Time,Hour ahead forecast,Current demand,Net demand\n00:00,22372,22276,20000\n",
            { status: 200 },
          );
        throw new Error(`unexpected ${url}`);
      }),
    );
    const market = makeMarket({
      question: "Will CAISO demand exceed 22000 MW?",
      dataSources: ["https://www.caiso.com/outlook"],
    });
    const res = await fetchOfficialGridTso(market, artifactsDir);
    expect(res.length).toBe(1);
    expect(res[0]!.summary).toContain("22276");
    expect(isFetcherErrorText(res[0]!.summary)).toBe(false);
    expect(res[0]!.sourceUrl).toContain("netdemand.csv");
  });
  it("fetchOfficialGridTso returns [] (never an error summary) when everything fails", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("x", { status: 500 })));
    const market = makeMarket({
      question: "Will CAISO demand exceed 22000 MW?",
      dataSources: ["https://www.caiso.com/outlook"],
    });
    const res = await fetchOfficialGridTso(market, artifactsDir);
    expect(res).toEqual([]);
  });
});

// ===========================================================================
// A2c — updated-old-page rule
// ===========================================================================
describe("publishedAfterMarketOpened — updated-old-page rule", () => {
  const market = () => makeMarket({ listedAt: hrs(-48), evidenceCutoffAt: hrs(72) });
  it("page published before listing but UPDATED after listing passes", () => {
    const m = market();
    expect(
      publishedAfterMarketOpened(m, {
        dateUtc: hrs(-72), // published before listedAt
        updatedAtUtc: hrs(-1), // updated inside the window
      }),
    ).toBe(true);
  });
  it("truly stale page (no post-listing update) still fails", () => {
    const m = market();
    expect(
      publishedAfterMarketOpened(m, {
        dateUtc: hrs(-72),
        updatedAtUtc: hrs(-60), // update predates listing too
      }),
    ).toBe(false);
    expect(publishedAfterMarketOpened(m, { dateUtc: hrs(-72) })).toBe(false);
  });
});

// ===========================================================================
// A2e — distinct procedural step != duplicate
// ===========================================================================
describe("isDistinctProceduralStep", () => {
  it("a committee referral after a first-reading note is a NEW step", () => {
    expect(
      isDistinctProceduralStep(
        "The bill was referred to the Finance Committee for review on 03.12.2026.",
        ["The bill passed its first reading on 2026-11-20."],
      ),
    ).toBe(true);
  });
  it("a new dated tiltmeter measurement is a NEW step vs an older reading", () => {
    expect(
      isDistinctProceduralStep(
        "USGS tiltmeter UWD recorded 18.2 microradians inflation on 2026-12-04.",
        ["USGS tiltmeter UWD recorded 12.4 microradians inflation on 2026-12-02."],
      ),
    ).toBe(true);
  });
  it("a verbatim restatement of the same step is NOT distinct", () => {
    const same =
      "The Riigikogu published the final vote tally for bill 123: 58 for, 40 against.";
    expect(
      isDistinctProceduralStep(same, [
        "The Riigikogu published the final vote tally for bill 123: 58 for, 40 against.",
      ]),
    ).toBe(false);
  });
  it("non-procedural text returns false", () => {
    expect(isDistinctProceduralStep("markets moved today", [])).toBe(false);
  });
});

// ===========================================================================
// A4 — SearXNG empty/timeout retry + fallback
// ===========================================================================
describe("SearXNG retry + fallback", () => {
  it("rewordQueryForRetry strips operators/quotes, keeps core terms + site:", () => {
    expect(
      rewordQueryForRetry('"Riigikogu vote" site:riigikogu.ee after:2026-12-01'),
    ).toContain("site:riigikogu.ee");
    expect(
      rewordQueryForRetry('"Riigikogu vote" site:riigikogu.ee after:2026-12-01'),
    ).not.toContain("after:");
    expect(rewordQueryForRetry("site:only.com")).toBe(""); // bare site: dropped
    const r = rewordQueryForRetry('a OR b AND c "quoted phrase" after:2026-01-01');
    expect(r).not.toMatch(/\bOR\b|\bAND\b|"|after:/);
  });
  it("empty SearXNG retries once with the reworded query, then falls back to Serper", async () => {
    const db = new DelphiDb(":memory:");
    const urls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (u: unknown) => {
        const url = String(u);
        urls.push(url);
        if (url.includes("8888")) {
          return new Response(JSON.stringify({ results: [] }), { status: 200 });
        }
        if (url.includes("serper.dev")) {
          return new Response(
            JSON.stringify({
              organic: [{ title: "T", link: "https://a.example/x", snippet: "s" }],
            }),
            { status: 200 },
          );
        }
        throw new Error(`unexpected ${url}`);
      }),
    );
    const cfg = {
      searxngUrl: "http://127.0.0.1:8888",
      serperApiKey: "k",
    } as never;
    const res = await searchWeb(
      '"Riigikogu vote" bill 123 after:2026-12-01',
      db,
      cfg,
      { allowPaidSearch: true },
    );
    // Two SearXNG calls (original + one reworded retry), then Serper hit.
    const sxCalls = urls.filter((u) => u.includes("8888"));
    expect(sxCalls.length).toBe(2);
    expect(res[0]?.source).toBe("serper");
    db.close();
  });
});

// ===========================================================================
// B6 — odds targeting
// ===========================================================================
describe("odds targeting — scoreOddsOpportunity (ranking hint only)", () => {
  it("a contrarian big-shift fact scores far above a priced-in confirmation", () => {
    const contrarian = scoreOddsOpportunity({
      potRemainingUsd: 20,
      currentOddsYes: 0.9,
      impliedProbYes: 0.3,
      confidence: 0.8,
      freshness: 1,
    });
    const pricedIn = scoreOddsOpportunity({
      potRemainingUsd: 20,
      currentOddsYes: 0.9,
      impliedProbYes: 0.88,
      confidence: 0.8,
      freshness: 1,
    });
    expect(contrarian).toBeGreaterThan(pricedIn * 10);
  });
});

// ===========================================================================
// C11 — duplicate-refund tally + yield ALERT-ONLY
// ===========================================================================
describe("duplicate tally + yield alert-only", () => {
  it("duplicatesInLast24h counts duplicate verdicts only", () => {
    const db = new DelphiDb(":memory:");
    const raw = (db as unknown as { db: { prepare: (s: string) => { run: (...a: unknown[]) => unknown } } }).db;
    const now = new Date().toISOString();
    raw
      .prepare(
        "INSERT INTO submissions (market_address, verdict, created_at, updated_at) VALUES (?,?,?,?)",
      )
      .run("0x1", "duplicate", now, now);
    raw
      .prepare(
        "INSERT INTO submissions (market_address, verdict, created_at, updated_at) VALUES (?,?,?,?)",
      )
      .run("0x2", "accepted", now, now);
    raw
      .prepare(
        "INSERT INTO submissions (market_address, verdict, created_at, updated_at) VALUES (?,?,?,?)",
      )
      .run("0x3", "duplicate", new Date(Date.now() - 30 * 3600e3).toISOString(), now);
    expect(db.duplicatesInLast24h()).toBe(1);
    db.close();
  });
  it("rolling yield < 0 sends ONE deduped alert and NEVER throttles; yield >= 0 sends none", async () => {
    const db = new DelphiDb(":memory:");
    const telegram = { sendUrgent: vi.fn(async (_m: string) => true) };
    const deps = { db, telegram } as never;
    const limits = (yv: number, pairs: number) => ({
      standing: {
        tier: "standard",
        yield: { value: yv, judgedPairs: pairs },
        strikes: { inWindow: 0 },
      },
      duplicateRefundsLeft: 10,
    });
    // Negative yield over >=5 judged pairs -> exactly one alert.
    await checkStanding(deps, limits(-0.002, 8));
    expect(telegram.sendUrgent).toHaveBeenCalledTimes(1);
    expect(telegram.sendUrgent.mock.calls[0]![0]).toContain(
      "Rolling yield below 0",
    );
    // Deduped for 24h — repeat checkStanding fires nothing new.
    await checkStanding(deps, limits(-0.005, 9));
    expect(telegram.sendUrgent).toHaveBeenCalledTimes(1);
    // NEVER throttles: no pause flag, no tighten state, submits untouched.
    expect(db.getState("auto_submit_paused")).toBeNull();
    expect(autoSubmitAllowed(db)).toBe(true);
    // Yield >= 0 -> no alert at all.
    const db2 = new DelphiDb(":memory:");
    const telegram2 = { sendUrgent: vi.fn(async () => true) };
    await checkStanding(
      { db: db2, telegram: telegram2 } as never,
      limits(0.01, 8),
    );
    expect(telegram2.sendUrgent).not.toHaveBeenCalled();
    // Fewer than 5 judged pairs -> no alert even when negative.
    const db3 = new DelphiDb(":memory:");
    const telegram3 = { sendUrgent: vi.fn(async () => true) };
    await checkStanding(
      { db: db3, telegram: telegram3 } as never,
      limits(-0.01, 3),
    );
    expect(telegram3.sendUrgent).not.toHaveBeenCalled();
    db.close();
    db2.close();
    db3.close();
  });
});

// ===========================================================================
// 8-strike auto-stop (Delphi ban threshold is 10)
// ===========================================================================
describe("8-strike auto-stop", () => {
  const insertRejected = (db: DelphiDb, n: number) => {
    const raw = (db as unknown as { db: { prepare: (s: string) => { run: (...a: unknown[]) => unknown } } }).db;
    const now = new Date().toISOString();
    for (let i = 0; i < n; i++) {
      raw
        .prepare(
          `INSERT INTO submissions (market_address, status, created_at, updated_at)
           VALUES (?, 'rejected', ?, ?)`,
        )
        .run(`m${i}`, now, now);
    }
  };
  it("STRIKE_AUTO_STOP_LIMIT is 8", () => {
    expect(STRIKE_AUTO_STOP_LIMIT).toBe(8);
  });
  it("7 strikes does NOT stop auto-submit; the 8th pauses + alerts", async () => {
    const db = new DelphiDb(":memory:");
    const telegram = { sendUrgent: vi.fn(async (_m: string) => true) };
    const d = { db, telegram } as never;
    insertRejected(db, 7);
    expect(await updateStrikeCount(d)).toBe(7);
    expect(db.getState("auto_submit_paused")).toBeNull();
    expect(autoSubmitAllowed(db)).toBe(true);
    expect(telegram.sendUrgent).not.toHaveBeenCalled();
    insertRejected(db, 1);
    expect(await updateStrikeCount(d)).toBe(8);
    expect(db.getState("auto_submit_paused")).toBe("1");
    expect(autoSubmitAllowed(db)).toBe(false);
    expect(telegram.sendUrgent).toHaveBeenCalledTimes(1);
    expect(telegram.sendUrgent.mock.calls[0]![0]).toContain("8/8 strikes");
    db.close();
  });
});

// ===========================================================================
// CAISO future-timestamp fix — sourceUpdatedAtUtc is the latest OBSERVED row
// ===========================================================================
describe("CAISO observed-timestamp fix", () => {
  it("sourceUpdatedAtUtc uses the latest <= now row, never a future forecast row", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (u: unknown) => {
        const url = String(u);
        if (url.includes("/outlook/current/demand.csv")) {
          // All day rows incl. future day-ahead forecast rows (ISO stamps).
          const past = new Date(Date.now() - 10 * 60_000).toISOString();
          const future = new Date(Date.now() + 8 * 3600e3).toISOString();
          return new Response(
            "Time,Day ahead forecast,Hour ahead forecast,Current demand\n" +
              `${past},22864,22372,22276,\n` +
              `${future},23000,22900,22950,\n`,
            { status: 200 },
          );
        }
        throw new Error(`unexpected ${url}`);
      }),
    );
    const market = makeMarket({
      question: "Will CAISO demand exceed 22000 MW?",
      dataSources: ["https://www.caiso.com/outlook"],
    });
    const res = await fetchOfficialGridTso(market, artifactsDir);
    expect(res.length).toBe(1);
    expect(res[0]!.sourceUpdatedAtUtc).toBeDefined();
    // Never a future forecast stamp.
    expect(Date.parse(res[0]!.sourceUpdatedAtUtc!)).toBeLessThanOrEqual(
      Date.now(),
    );
    // Summary reports the OBSERVED reading, not the 23:55 forecast.
    expect(res[0]!.summary).toContain("latest observed demand");
    expect(res[0]!.summary).toContain("22276");
    expect(isFetcherErrorText(res[0]!.summary)).toBe(false);
  });
});

// ===========================================================================
// Dead-guard removal — deleted symbols are COMPLETELY ABSENT from src/
// ===========================================================================
describe("deleted guards are gone from src/", () => {
  it("no deleted guard symbol remains in any src file", () => {
    const srcDir = fileURLToPath(new URL("../src", import.meta.url));
    const files = readdirSync(srcDir, {
      recursive: true,
      encoding: "utf8",
    }).filter((f) => f.endsWith(".ts"));
    const all = files
      .map((f) => readFileSync(join(srcDir, f), "utf8"))
      .join("\n");
    for (const sym of [
      "isPricedInByOdds",
      "planMarketSlot",
      "evaluateYieldGuard",
      "duplicateBudgetPolicy",
      "failsRacedPublicFeedCheck",
      "isFastRacedPublicFeed",
      "RACED_PUBLIC_FEED_MAX_AGE_MS",
      "notStalePublicFeed",
      "yield_guard_tighten",
      "trustedNewsMode",
      "isTrustedNewsDomain",
      "TRUSTED_NEWS_RE",
      "noveltyBarBump",
      "thresholdBump",
      "requireNewerThanOddsMove",
    ]) {
      expect(all, `symbol ${sym} still present in src/`).not.toContain(sym);
    }
  });
});

// ===========================================================================
// Empty-markets-first sweep blitz
// ===========================================================================
describe("selectNextSweepBatch — empty markets first", () => {
  it("0-submission markets lead the batch ahead of already-submitted ones", () => {
    const db = new DelphiDb(":memory:");
    const submitted = makeMarket({ address: "0xsub" });
    const empty1 = makeMarket({ address: "0xempty1" });
    const empty2 = makeMarket({ address: "0xempty2" });
    for (const m of [submitted, empty1, empty2]) db.upsertMarket(m);
    const raw = (db as unknown as { db: { prepare: (s: string) => { run: (...a: unknown[]) => unknown } } }).db;
    const now = new Date().toISOString();
    raw
      .prepare(
        "INSERT INTO submissions (market_address, note, created_at, updated_at) VALUES (?,?,?,?)",
      )
      .run(submitted.address, "note", now, now);
    // Empty market with the LOWEST score must still outrank the submitted
    // market with the HIGHEST score.
    const ranked = [
      { market: submitted, ranking: { score: 999 } },
      { market: empty1, ranking: { score: 1 } },
      { market: empty2, ranking: { score: 500 } },
    ];
    const batch = selectNextSweepBatch(ranked, db, 3);
    expect(batch[0]!.market.address).toBe("0xempty2"); // empty, higher score
    expect(batch[1]!.market.address).toBe("0xempty1"); // empty, lower score
    expect(batch[2]!.market.address).toBe("0xsub"); // submitted -> last
    db.close();
  });
});

// ===========================================================================
// B9 — deterministic query builder + zero query-plan LLM calls
// ===========================================================================
describe("clean fallback query plan", () => {
  it("produces English + local queries with 0 LLM calls", () => {
    const market = makeMarket({
      question: "Will the Riigikogu pass bill 123 by 2026-12-10?",
      resolutionCriteria: "Per riigikogu.ee records for bill 123.",
      dataSources: ["https://www.riigikogu.ee/"],
    });
    const plan = buildCleanFallbackQueryPlan(
      market,
      { queries: ["site:riigikogu.ee seadus 123"], sourceLanguage: "et" },
      null,
    );
    expect(plan.keyEntity.length).toBeGreaterThan(0);
    expect(plan.localQueries).toContain("site:riigikogu.ee seadus 123");
    expect(plan.localLanguage).toBe("et");
    expect(plan.englishQueries.length).toBeGreaterThanOrEqual(1);
    expect(plan.englishQueries.some((q) => q.includes("site:riigikogu.ee"))).toBe(true);
    // No raw-question garbage ever leaks into a query.
    for (const q of [...plan.localQueries, ...plan.englishQueries]) {
      expect(q).not.toMatch(/^(will|does|did|is|are)\b/i);
      expect(q).not.toContain("2026-12-10");
    }
  });
  it("runResearchCycle plans queries via the free-only cached resolver (source audit)", () => {
    const src = readFileSync(
      join(__dirname, "..", "src", "pipeline", "researcher.ts"),
      "utf8",
    );
    expect(src).toContain("resolveMarketQueryPlan");
    expect(src).toContain("buildCleanFallbackQueryPlan");
    expect(src).toContain("writeFreeJson");
    // The old raw-question deterministic builder is gone for good.
    expect(src).not.toContain("buildDeterministicQueryPlan");
  });
});

// ===========================================================================
// C14 — self-reporting alerts + pinned card
// ===========================================================================
describe("self-reporting alerts + pinned card", () => {
  const seedCandidates = (
    db: DelphiDb,
    blockReason: string,
    n: number,
    ageMin: number,
  ) => {
    const raw = (db as unknown as { db: { prepare: (s: string) => { run: (...a: unknown[]) => unknown } } }).db;
    const stmt = raw.prepare(
      "INSERT INTO candidates (market_address, claim, status, block_reason, created_at) VALUES (?,?,?,?,?)",
    );
    const at = new Date(Date.now() - ageMin * 60_000).toISOString();
    for (let i = 0; i < n; i++) {
      stmt.run(`0x${i}`, `claim ${i}`, "rejected_factcheck", blockReason, at);
    }
  };
  const tg = () => ({ sendUrgent: vi.fn(async () => true) });

  it("fires a >60% single-gate-kill alert, deduped for 2h", async () => {
    const db = new DelphiDb(":memory:");
    seedCandidates(db, "noAbsenceAsProof", 6, 30);
    const telegram = tg();
    const r1 = await runSelfReportingAlerts({ db, telegram: telegram as never });
    expect(r1.gateAlerts).toContain("noAbsenceAsProof");
    // Gate alert + dry-spell alert (0 submissions with candidates) both fire.
    expect(telegram.sendUrgent).toHaveBeenCalledTimes(2);
    const r2 = await runSelfReportingAlerts({ db, telegram: telegram as never });
    expect(r2.gateAlerts).toEqual([]); // deduped
    expect(r2.dryAlert).toBe(false);
    expect(telegram.sendUrgent).toHaveBeenCalledTimes(2);
    db.close();
  });

  it("fires a dry-spell alert when 0 submits in 3h with candidates, deduped 3h", async () => {
    const db = new DelphiDb(":memory:");
    seedCandidates(db, "varied_gate_" , 6, 120); // >3h window candidates
    const telegram = tg();
    const r1 = await runSelfReportingAlerts({ db, telegram: telegram as never });
    expect(r1.dryAlert).toBe(true);
    const r2 = await runSelfReportingAlerts({ db, telegram: telegram as never });
    expect(r2.dryAlert).toBe(false); // deduped
    db.close();
  });

  it("pinned dashboard shows 'Markets with notes X/Y'", async () => {
    const db = new DelphiDb(":memory:");
    const m = makeMarket();
    db.upsertMarket(m);
    const raw = (db as unknown as { db: { prepare: (s: string) => { run: (...a: unknown[]) => unknown } } }).db;
    const now = new Date().toISOString();
    raw
      .prepare(
        "INSERT INTO submissions (market_address, note, created_at, updated_at) VALUES (?,?,?,?)",
      )
      .run(m.address, "note", now, now);
    const html = renderDashboardHtml(db, "overview");
    expect(html).toContain("Markets with notes 1/1");
    // existing coverage line preserved
    expect(html).toContain("Coverage ");
    db.close();
  });
});
