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
  buildDeterministicQueryPlan,
  isOfficialPrimaryDomain,
  isTrustedNewsDomain,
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
  watchdogStuckCandidates,
  runResearchCycle,
} from "../src/pipeline/researcher.js";
import {
  duplicateBudgetPolicy,
  evaluateYieldGuard,
  isPricedInByOdds,
  planMarketSlot,
  scoreOddsOpportunity,
} from "../src/config/scoring.js";
import { runSelfReportingAlerts } from "../src/scheduler.js";
import { renderDashboardHtml } from "../src/notify/uiV2.js";
import { makeMarket } from "./helpers.js";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const hrs = (h: number) =>
  new Date(Date.now() + h * 3600e3).toISOString();

const ALL_PASS_CHECK = {
  exact_entity_match: true,
  exact_event_match: true,
  matches_resolution_criteria: 0.91,
  adds_new_fact: true,
  likely_duplicate: false,
  adds_material_value: true,
  expected_verdict: "paid",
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
describe("replay #576 — err.ee trusted-news path", () => {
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
  it("err.ee is a trusted news domain even when NOT market-listed", () => {
    expect(isTrustedNewsDomain("https://www.err.ee/123/x")).toBe(true);
    expect(isTrustedNewsDomain("https://orf.at/stories/1")).toBe(true);
    expect(isTrustedNewsDomain("https://yna.co.kr/view/1")).toBe(true);
    // blogs/social still untrusted
    expect(isTrustedNewsDomain("https://myblog.blogspot.com/x")).toBe(false);
    expect(isTrustedNewsDomain("https://medium.com/@x/y")).toBe(false);
  });
  it("a wire note at 0.87 confidence passes the >=0.85 trusted-news bar", async () => {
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
describe("odds targeting — scoreOddsOpportunity + isPricedInByOdds", () => {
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
  it("isPricedInByOdds skips weak confirms at >=0.82 / <=0.18 but never decisive outcomes", () => {
    expect(
      isPricedInByOdds({
        currentOddsYes: 0.9,
        direction: "yes",
        evidenceStrength: 0.7,
      }),
    ).toBe(true); // implied 0.85 < 0.9+... only 0.05 gap — priced in
    expect(
      isPricedInByOdds({
        currentOddsYes: 0.9,
        direction: "yes",
        evidenceStrength: 0.7,
        isDecisiveOutcome: true,
      }),
    ).toBe(false);
    expect(
      isPricedInByOdds({
        currentOddsYes: 0.12,
        direction: "no",
        evidenceStrength: 0.7,
      }),
    ).toBe(true);
    // Genuine contrarian — NOT skipped.
    expect(
      isPricedInByOdds({
        currentOddsYes: 0.9,
        direction: "no",
        evidenceStrength: 0.7,
      }),
    ).toBe(false);
  });
});

// ===========================================================================
// B7 — 3-slot plan + no self-contradiction
// ===========================================================================
describe("planMarketSlot — 3-slot plan", () => {
  const base = {
    hoursToCutoff: 48,
    isNewDevelopment: false,
    isDecisiveEvent: false,
    lockedDirection: null,
    candidateDirection: "yes" as const,
  };
  it("slot 1 early; slot 2 needs new development; slot 3 decisive/near-cutoff; opposite direction blocked", () => {
    expect(planMarketSlot({ ...base, existingSubs: 0 })).toEqual({
      allowed: true,
      slot: 1,
    });
    expect(
      planMarketSlot({ ...base, existingSubs: 1 }),
    ).toEqual({
      allowed: false,
      slot: null,
      reason: "slot2_needs_new_development",
    });
    expect(
      planMarketSlot({ ...base, existingSubs: 1, isNewDevelopment: true }),
    ).toEqual({ allowed: true, slot: 2 });
    expect(
      planMarketSlot({ ...base, existingSubs: 2, hoursToCutoff: 48 }),
    ).toEqual({
      allowed: false,
      slot: null,
      reason: "slot3_reserved_decisive_or_near_cutoff",
    });
    expect(
      planMarketSlot({ ...base, existingSubs: 2, isDecisiveEvent: true }),
    ).toEqual({ allowed: true, slot: 3 });
    expect(
      planMarketSlot({ ...base, existingSubs: 2, hoursToCutoff: 10 }),
    ).toEqual({ allowed: true, slot: 3 });
    // Opposite direction ALWAYS blocked
    expect(
      planMarketSlot({
        ...base,
        existingSubs: 0,
        lockedDirection: "no",
        candidateDirection: "yes",
      }),
    ).toEqual({
      allowed: false,
      slot: null,
      reason: "opposite_direction_netting",
    });
    // Full
    expect(planMarketSlot({ ...base, existingSubs: 3 })).toEqual({
      allowed: false,
      slot: null,
      reason: "slots_full",
    });
  });
});

// ===========================================================================
// C11 + C12 — duplicate budget + yield guard
// ===========================================================================
describe("duplicate budget + yield guard", () => {
  it("duplicateBudgetPolicy: <7 normal, 7-8 elevated, >=9 strict_odds_move", () => {
    expect(duplicateBudgetPolicy(3).mode).toBe("normal");
    expect(duplicateBudgetPolicy(7)).toEqual({
      mode: "elevated",
      noveltyBarBump: 0.05,
      requireNewerThanOddsMove: false,
    });
    expect(duplicateBudgetPolicy(9)).toEqual({
      mode: "strict_odds_move",
      noveltyBarBump: 0.08,
      requireNewerThanOddsMove: true,
    });
  });
  it("latestOddsMoveAt finds the latest >=0.01 odds move", () => {
    const db = new DelphiDb(":memory:");
    const raw = (db as unknown as { db: { prepare: (s: string) => { run: (...a: unknown[]) => unknown } } }).db;
    const m = makeMarket();
    const ins = raw.prepare(
      "INSERT INTO market_snapshots (captured_at, market_address, odds_yes) VALUES (?,?,?)",
    );
    ins.run("2026-12-04T10:00:00Z", m.address, 0.5);
    ins.run("2026-12-04T10:05:00Z", m.address, 0.505); // <0.01 — not a move
    ins.run("2026-12-04T10:10:00Z", m.address, 0.53); // move!
    ins.run("2026-12-04T10:15:00Z", m.address, 0.532); // not a move
    expect(db.latestOddsMoveAt(m.address)).toBe("2026-12-04T10:10:00Z");
    db.close();
  });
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
  it("evaluateYieldGuard tightens on near-zero yield", () => {
    expect(
      evaluateYieldGuard({ judgedPairs: 8, yieldValue: 0.0005 }),
    ).toEqual({
      alert: true,
      tighten: true,
      minConfidenceBump: 0.05,
      maxSubmitsPerHour: 2,
      reason: "rolling_yield_near_zero",
    });
    expect(
      evaluateYieldGuard({ judgedPairs: 8, yieldValue: 0.004, prevYieldValue: 0.01 }),
    ).toMatchObject({ tighten: true, maxSubmitsPerHour: 2 });
    expect(
      evaluateYieldGuard({ judgedPairs: 8, yieldValue: 0.02 }),
    ).toEqual({
      alert: false,
      tighten: false,
      minConfidenceBump: 0,
      maxSubmitsPerHour: 5,
    });
    // too few judged pairs — never tighten
    expect(
      evaluateYieldGuard({ judgedPairs: 3, yieldValue: 0 }),
    ).toMatchObject({ tighten: false });
  });
});

// ===========================================================================
// B9 — deterministic query builder + zero query-plan LLM calls
// ===========================================================================
describe("deterministic query plan", () => {
  it("produces English + local queries with 0 LLM calls", () => {
    const market = makeMarket({
      question: "Will the Riigikogu pass bill 123 by 2026-12-10?",
      resolutionCriteria: "Per riigikogu.ee records for bill 123.",
      dataSources: ["https://www.riigikogu.ee/"],
    });
    const plan = buildDeterministicQueryPlan(
      market,
      { queries: ["site:riigikogu.ee seadus 123"], sourceLanguage: "et" },
      null,
      true,
    );
    expect(plan.keyEntity.length).toBeGreaterThan(0);
    expect(plan.localQueries).toContain("site:riigikogu.ee seadus 123");
    expect(plan.localLanguage).toBe("et");
    expect(plan.englishQueries.length).toBeGreaterThanOrEqual(1);
    expect(plan.englishQueries.some((q) => q.includes("site:riigikogu.ee"))).toBe(true);
    // potDropping -> fresh-angle terms appear
    expect(plan.englishQueries.some((q) => /statement|update|schedule|minutes|vote/.test(q))).toBe(true);
  });
  it("runResearchCycle never calls the query-plan LLM task (source audit)", () => {
    const src = readFileSync(
      join(__dirname, "..", "src", "pipeline", "researcher.ts"),
      "utf8",
    );
    // No query-plan LLM call: neither buildQueryPlanPrompt nor a
    // query-plan task call-site may appear in researcher.ts anymore.
    expect(src).not.toContain("buildQueryPlanPrompt");
    expect(src).not.toMatch(/task:\s*"query-plan"/);
    expect(src).toContain("buildDeterministicQueryPlan");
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
