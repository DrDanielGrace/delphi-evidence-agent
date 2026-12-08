/**
 * Directional Alpha & Zero-URL-Swap Fix — deterministic coverage:
 * 1. followThroughToOfficialSource fully deleted (no post-extraction URL swap)
 * 2. Real overnight $0 failures (#30/#32/#33/#34/#36/#1008) blocked BEFORE any
 *    writer/checker call — source_lacks_claim_admission + directionalSignal.
 * 3. Real directional facts (whip count, committee vote, union ballot, roster/
 *    H2H, target-date forecast) pass both deterministic gates.
 * 4. rejected_urls per-market 6h skip (incl. gather never re-fetches).
 * 5. zero_pay_same_source target-date official-feed bypass.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import {
  DelphiDb,
  REJECTED_URL_TTL_MS,
} from "../src/db/sqlite.js";
import { failsNoteIntegrityCheck } from "../src/utils/sanitize.js";
import {
  directionalSignalFailureReason,
  failsDirectionalSignalCheck,
  runFactChecks,
  type FactCheckCandidate,
} from "../src/pipeline/factChecks.js";
import { makeMarket } from "./helpers.js";

// --- gather-level mock: search/fetch can never leak out ----------------------
vi.mock("../src/sources/search.js", async (importOriginal) => {
  const orig =
    await importOriginal<typeof import("../src/sources/search.js")>();
  return {
    ...orig,
    searchWeb: vi.fn(async () => [
      {
        title: "Rejected schedule page",
        url: "https://www.bbc.com/sport/pgl-major-singapore",
        snippet: "s",
        source: "searxng",
      },
      {
        title: "Good page",
        url: "https://example.com/good",
        snippet: "s",
        source: "searxng",
      },
    ]),
    fetchSanitizedPage: vi.fn(
      async (url: string) =>
        `[UPDATED_UTC: 2026-12-08T10:00:00Z] ${url} ` +
        "Official body text with the verified figure. " +
        "x".repeat(300),
    ),
    searchBreakingNews: vi.fn(async () => []),
  };
});

import { gatherPrimaryContent } from "../src/pipeline/researcher.js";
import {
  fetchSanitizedPage,
  searchWeb,
} from "../src/sources/search.js";
import type { Config } from "../src/config/env.js";
import type { CompetitionMarket } from "../src/types.js";

const cfg = {
  dryRun: true,
  artifactsDir: "./artifacts",
  dataDir: "./data",
  competitionSiteUrl: "https://competition.example",
} as Config;

type QueryPlan = Parameters<typeof gatherPrimaryContent>[1];

const cand = (over: Partial<FactCheckCandidate>): FactCheckCandidate => ({
  dateUtc: new Date(Date.now() - 3600e3).toISOString(),
  direction: "yes",
  sourceUrl: "https://example.com/source",
  ...over,
});

// ---------------------------------------------------------------------------
// 1. Zero post-extraction URL swapping
// ---------------------------------------------------------------------------
describe("zero post-extraction URL swapping", () => {
  it("followThroughToOfficialSource no longer exists; sourceUrl is never reassigned", () => {
    const src = readFileSync("src/pipeline/researcher.ts", "utf8");
    expect(src).not.toContain("followThroughToOfficialSource");
    expect(src).not.toMatch(/candidate\.sourceUrl\s*=(?![=>])/);
  });
});

// ---------------------------------------------------------------------------
// 2. The real overnight failures die deterministically (0 checker calls)
// ---------------------------------------------------------------------------
const expectDeterministicBlock = async (
  market: CompetitionMarket,
  c: FactCheckCandidate,
  name: string,
) => {
  const checker = vi.fn();
  const db = new DelphiDb(":memory:");
  const fc = await runFactChecks(
    { db, router: { checkGateJson: checker } } as never,
    market,
    c,
  );
  expect(fc.pass).toBe(false);
  expect(checker).not.toHaveBeenCalled();
  db.close();
};

describe("deterministic blocks on the real overnight failures", () => {
  const market = makeMarket();

  it("#30 CAQM: 'no order is quoted / does not evidence' -> admission + directional", async () => {
    const c = cand({
      claim:
        "The quoted text is an IANS news report; no CAQM order invoking " +
        "Stage III or Stage IV is quoted. The article does not evidence a " +
        "Yes outcome and does not exclude one either.",
      sourceUrl: "https://ians.example/caqm",
    });
    expect(failsNoteIntegrityCheck(c.note ?? c.claim)).toBe(
      "source_lacks_claim_admission",
    );
    expect(directionalSignalFailureReason(market, c)).toBe(
      "inconclusive_admission",
    );
    await expectDeterministicBlock(market, c, "#30");
  });

  it("#32 agenda + absence of tally -> admission + directional", async () => {
    const c = cand({
      claim:
        "The Bundestag record shows an absence of a tally, not an observed " +
        "vote deficit; the agenda lists item 3a and records no Ja-Stimmen.",
      sourceUrl: "https://bundestag.example/x",
    });
    expect(failsNoteIntegrityCheck(c.claim)).toBe(
      "source_lacks_claim_admission",
    );
    expect(failsDirectionalSignalCheck(market, c)).toBe(true);
    await expectDeterministicBlock(market, c, "#32");
  });

  it("#33 METAR ~29h before target -> weather_reading_too_early", async () => {
    const metarMarket = makeMarket({
      question:
        "Will the Warsaw Chopin (EPWA) METAR at 12:00Z on 9 Dec 2026 report 23.0 C or higher?",
      listedAt: "2026-12-07T00:00:00Z",
    });
    const c = cand({
      claim:
        "EPWA METAR 2026-12-08T04:00Z reports temperature 5.0 C — a raw " +
        "observation ~29 hours before the target 12:00Z 2026-12-09.",
      sourceType: "metar",
      sourceUrl: "https://aviationweather.gov/api/data/metar?ids=EPWA",
      dateUtc: "2026-12-08T04:00:00Z",
    });
    expect(directionalSignalFailureReason(metarMarket, c)).toBe(
      "weather_reading_too_early",
    );
    await expectDeterministicBlock(metarMarket, c, "#33");
  });

  it("a METAR observation 6h before the target window PASSES the gate", () => {
    const metarMarket = makeMarket({
      question:
        "Will the Warsaw Chopin (EPWA) METAR at 12:00Z on 9 Dec 2026 report 23.0 C or higher?",
      listedAt: "2026-12-07T00:00:00Z",
    });
    const c = cand({
      claim:
        "EPWA METAR 2026-12-09T06:00Z reports temperature 21.4 C — the " +
        "observed temperature 6 hours before the 12:00Z target window.",
      sourceType: "metar",
      sourceUrl: "https://aviationweather.gov/api/data/metar?ids=EPWA",
      dateUtc: "2026-12-09T06:00:00Z",
    });
    expect(directionalSignalFailureReason(metarMarket, c)).toBeNull();
  });

  it("#34 CricRadar playoff list with undetermined winner -> blocked", async () => {
    const c = cand({
      claim:
        "CricRadar lists eight teams as having secured PGL Major Singapore " +
        "2026 playoff places, leaving the winner undetermined.",
      sourceUrl: "https://cricradar.in/pgl-major",
    });
    expect(failsDirectionalSignalCheck(market, c)).toBe(true);
    expect(failsNoteIntegrityCheck(c.claim)).toBe(
      "source_lacks_claim_admission",
    );
    await expectDeterministicBlock(market, c, "#34");
  });

  it("#36 Go-Ahead 'supports scheduling only' -> blocked", async () => {
    const c = cand({
      claim:
        "Go-Ahead (Unite) strike page lists 2 planned dates and the next on " +
        "Thursday 10 Dec 2026 — the source supports scheduling only.",
      sourceUrl: "https://unitestrike.example/go-ahead",
    });
    expect(directionalSignalFailureReason(market, c)).toBe(
      "inconclusive_admission",
    );
    await expectDeterministicBlock(market, c, "#36");
  });

  it("#1008 PGL format-only note -> qualification_or_format_only", async () => {
    const c = cand({
      claim:
        "The PGL Major Singapore 2026 playoffs are single-elimination at " +
        "the Singapore Indoor Stadium with no lower bracket — a " +
        "quarter-final loss ends a run.",
      sourceUrl: "https://pgl.example/format",
    });
    expect(directionalSignalFailureReason(market, c)).toBe(
      "qualification_or_format_only",
    );
    await expectDeterministicBlock(market, c, "#1008");
  });
});

// ---------------------------------------------------------------------------
// 3. Real directional facts PASS both deterministic gates
// ---------------------------------------------------------------------------
describe("real directional facts pass both gates", () => {
  const market = makeMarket();
  const passes = (c: FactCheckCandidate) => {
    expect(failsDirectionalSignalCheck(market, c)).toBe(false);
    expect(failsNoteIntegrityCheck(c.note ?? c.claim)).toBeNull();
  };

  it("NHK whip count (coalition ceiling 124, 1 vote short of 125)", () => {
    passes(
      cand({
        claim:
          "NHK whip count: the LDP-JIP coalition ceiling is 124 seats — " +
          "1 vote short of the 125-seat lower-house majority threshold.",
      }),
    );
  });

  it("committee vote tally (Gesundheitsausschuss 22-14)", () => {
    passes(
      cand({
        claim:
          "Gesundheitsausschuss voted 22-14 on 8 Dec 2026 to recommend " +
          "passage of the bill.",
      }),
    );
  });

  it("union pay-offer rejection (Unite 84%)", () => {
    passes(
      cand({
        claim:
          "Unite members voted 84% on 8 Dec 2026 to reject Go-Ahead's " +
          "revised 4.2% pay offer; the strike ballot result stands.",
      }),
    );
  });

  it("esports roster + head-to-head driver", () => {
    passes(
      cand({
        claim:
          "G2's star AWPer is sidelined with illness and a stand-in is " +
          "confirmed; NiP leads 4-1 across the last 5 maps.",
      }),
    );
  });

  it("target-date Elexon BMRS forecast (40,630 MW at 2026-12-09T17:30Z)", () => {
    const elexonMarket = makeMarket({
      question:
        "Will GB system demand peak above 39,700 MW at 17:30Z on 9 December 2026?",
      listedAt: "2026-12-07T00:00:00Z",
    });
    const c = cand({
      claim:
        "Elexon BMRS day-ahead forecast: GB demand peaks at 40,630 MW at " +
        "2026-12-09T17:30Z vs the 39,700 MW threshold.",
      sourceType: "elexon",
      sourceUrl: "https://data.elexon.co.uk/bmrs/api/v1/INDGEN",
    });
    expect(directionalSignalFailureReason(elexonMarket, c)).toBeNull();
    expect(failsNoteIntegrityCheck(c.claim)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// 4. rejected_urls — 6h per-market skip
// ---------------------------------------------------------------------------
describe("rejected_urls per-market 6h skip", () => {
  it("TTL window: true within 6h, false after, false for other markets", () => {
    const db = new DelphiDb(":memory:");
    const m = "0x" + "a".repeat(40);
    const other = "0x" + "b".repeat(40);
    db.markMarketUrlRejected(m, "https://cricradar.in/x", "directionalSignal");
    const now = Date.now();
    expect(db.isMarketUrlRejected(m, "https://cricradar.in/x")).toBe(true);
    expect(
      db.isMarketUrlRejected(
        m,
        "https://cricradar.in/x",
        REJECTED_URL_TTL_MS,
        now + REJECTED_URL_TTL_MS + 1,
      ),
    ).toBe(false);
    expect(db.isMarketUrlRejected(other, "https://cricradar.in/x")).toBe(false);
    db.close();
  });
});

describe("gatherPrimaryContent skips rejected URLs without fetching", () => {
  beforeEach(() => {
    vi.mocked(searchWeb).mockClear();
    vi.mocked(fetchSanitizedPage).mockClear();
  });

  it("a market-rejected URL is never fetched; allowed URLs still fetch", async () => {
    const db = new DelphiDb(":memory:");
    const market = makeMarket();
    db.markMarketUrlRejected(
      market.address,
      "https://www.bbc.com/sport/pgl-major-singapore",
      "directionalSignal",
    );
    const plan: QueryPlan = {
      keyEntity: "PGL Major Singapore",
      englishQueries: ["pgl major singapore playoffs"],
    };
    await gatherPrimaryContent(
      market,
      plan,
      [],
      { db, cfg } as never,
      null,
      null,
    );
    const fetched = vi.mocked(fetchSanitizedPage).mock.calls.map((c) =>
      String(c[0]),
    );
    expect(fetched.some((u) => u.includes("bbc.com"))).toBe(false);
    expect(fetched.some((u) => u.includes("example.com/good"))).toBe(true);
    db.close();
  });
});

// ---------------------------------------------------------------------------
// 5. zero_pay_same_source — target-date official feed bypass
// ---------------------------------------------------------------------------
describe("zero_pay_same_source target-date official feed bypass", () => {
  it("#1010 fresh Dec-9 Elexon reading bypasses the Dec-8 $0; repeats + news stay blocked", () => {
    const db = new DelphiDb(":memory:");
    const addr = "0x" + "9".repeat(40);
    const elexonMarket = makeMarket({
      question:
        "Will GB system demand peak above 39,700 MW at 17:30Z on 9 December 2026?",
      resolutionCriteria:
        "Resolves YES if the BMRS INDGEN peak on 2026-12-09 exceeds 39,700 MW.",
      listedAt: "2026-12-07T00:00:00Z",
    });
    const elexonUrl = "https://data.elexon.co.uk/bmrs/api/v1/INDGEN";

    // Earlier Dec-8 Elexon reading was judged $0 (duplicate).
    const c0 = db.insertCandidate({
      marketAddress: addr,
      sourceUrl: elexonUrl,
      sourceType: "elexon",
      claim: "Elexon BMRS forecast peak 39,100 MW for 2026-12-08.",
    });
    db.recordSubmission({
      delphiId: "e0",
      candidateId: c0,
      marketAddress: addr,
      sourceType: "elexon",
      note: "Elexon BMRS forecast peak 39,100 MW for 2026-12-08.",
    });
    db.updateSubmissionByDelphiId("e0", {
      status: "judged",
      verdict: "duplicate",
      bountyAmount: "0",
      judged: true,
    });

    // A regular news host was also judged $0.
    const cn = db.insertCandidate({
      marketAddress: addr,
      sourceUrl: "https://news.example/grid-peak",
      sourceType: "news",
    });
    db.recordSubmission({
      delphiId: "n0",
      candidateId: cn,
      marketAddress: addr,
      sourceType: "news",
      note: "Grid peak forecast.",
    });
    db.updateSubmissionByDelphiId("n0", {
      status: "judged",
      verdict: "duplicate",
      bountyAmount: "0",
      judged: true,
    });

    // Target-date bypass: candidate cites the exact 2026-12-09 settlement
    // date no prior $0 row cited -> NOT blocked.
    expect(
      db.hasZeroPaySameSource(addr, "elexon", elexonUrl, {
        market: elexonMarket,
        claim:
          "Elexon BMRS day-ahead forecast: peak 40,630 MW at 2026-12-09T17:30Z",
        note: "Target-date forecast 40,630 MW at 2026-12-09T17:30Z exceeds the 39,700 MW threshold.",
        createdAt: new Date().toISOString(),
      }),
    ).toBe(false);

    // Unchanged same-day repeat (same Dec-8 reading) stays blocked.
    expect(
      db.hasZeroPaySameSource(addr, "elexon", elexonUrl, {
        market: elexonMarket,
        note: "Elexon BMRS forecast peak 39,100 MW for 2026-12-08.",
        createdAt: new Date().toISOString(),
      }),
    ).toBe(true);

    // Non-official news host $0 stays blocked.
    expect(
      db.hasZeroPaySameSource(addr, "news", "https://news.example/other", {
        market: elexonMarket,
        note: "Peak will exceed 39,700 MW on 2026-12-09.",
        createdAt: new Date().toISOString(),
      }),
    ).toBe(true);

    db.close();
  });
});
