import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DelphiDb } from "../src/db/sqlite.js";
import type { CompetitionMarket } from "../src/types.js";
import { makeMarket } from "./helpers.js";

// ---------------------------------------------------------------------------
// leaderboardSprint.test.ts — hard link-to-fact lock, trash-slot gates,
// high-EV ranking, language tagging, and self-reporting upgrades.
// ---------------------------------------------------------------------------

import {
  failsNoteIntegrityCheck,
  isErrorOrBlockPageText,
  sanitizeScrapedText,
  stripSiteChrome,
} from "../src/utils/sanitize.js";
import {
  failsFreshnessGate,
  failsNonEventCheck,
  failsReleaseCalendarOnlyCheck,
  failsSameMarketCooldown,
  runFactChecks,
  type FactCheckCandidate,
} from "../src/pipeline/factChecks.js";
import {
  contestedOddsMultiplier,
  CATEGORY_FOCUS_MULTIPLIERS,
  scoreMarketForRanking,
} from "../src/config/scoring.js";
import {
  selectNextSweepBatch,
  buildHostSummaryMessage,
  formatBadVerdictAlert,
} from "../src/scheduler.js";
import {
  fetchOfficialGridTso,
} from "../src/sources/officialApis.js";
import {
  inferSourceLanguage,
  matchLocalPrimary,
} from "../src/sources/recipes/localPrimary.js";
import { verifyJudgeReadability } from "../src/sources/judgeReadability.js";

// Mock ONLY the two network primitives followThroughToOfficialSource needs —
// every other search.js export (domain gates etc.) stays real.
const mockSearchWeb = vi.fn();
const mockFetchSanitizedPage = vi.fn();
vi.mock("../src/sources/search.js", async (importOriginal) => {
  const orig =
    await importOriginal<typeof import("../src/sources/search.js")>();
  return {
    ...orig,
    searchWeb: (...a: unknown[]) => mockSearchWeb(...a),
    fetchSanitizedPage: (...a: unknown[]) => mockFetchSanitizedPage(...a),
  };
});
import { followThroughToOfficialSource } from "../src/pipeline/researcher.js";

const hrs = (h: number) => new Date(Date.now() + h * 3600e3).toISOString();
const artifactsDir = mkdtempSync(join(tmpdir(), "lbs-"));

afterEach(() => {
  vi.unstubAllGlobals();
  mockSearchWeb.mockReset();
  mockFetchSanitizedPage.mockReset();
});

// ===========================================================================
// (a) followThroughToOfficialSource — never swaps on blocked/empty/thin text
// ===========================================================================
describe("followThroughToOfficialSource — HTTP-200 readable-body lock", () => {
  const market = () =>
    makeMarket({
      question:
        "Will Japan MoF publish the corporate capex quarterly survey figure?",
      dataSources: ["https://www.mof.go.jp/english/policy/corp.htm"],
    });
  const candidate = () => ({
    claim:
      "Japan corporate capex rose 1.2 percent in the quarterly survey published by the ministry",
    sourceUrl: "https://news.example.com/article/mof-capex",
  });
  const deps = () =>
    ({
      db: new DelphiDb(":memory:"),
      cfg: { artifactsDir } as never,
    }) as never;

  function setupHit() {
    mockSearchWeb.mockResolvedValue([
      {
        url: "https://mof.go.jp/english/pr/2026/capex.htm",
        title: "MoF release",
        snippet: "Japan corporate capex",
      },
    ]);
  }

  it("refuses a swap when the official page fetches empty (HTTP 474)", async () => {
    setupHit();
    mockFetchSanitizedPage.mockResolvedValue("");
    const ft = await followThroughToOfficialSource(
      market(),
      candidate(),
      deps(),
    );
    expect(ft).toBeNull();
  });

  it("refuses a swap when the fetched body is an Access Denied wall", async () => {
    setupHit();
    mockFetchSanitizedPage.mockResolvedValue(
      "Access Denied. You don't have permission to access this resource. Reference #18.x error 403 forbidden.",
    );
    const ft = await followThroughToOfficialSource(
      market(),
      candidate(),
      deps(),
    );
    expect(ft).toBeNull();
  });

  it("refuses a swap on a thin/snippet-only body (< 250 chars)", async () => {
    setupHit();
    mockFetchSanitizedPage.mockResolvedValue(
      "Japan corporate capex rose in the quarterly survey.",
    );
    const ft = await followThroughToOfficialSource(
      market(),
      candidate(),
      deps(),
    );
    expect(ft).toBeNull();
  });

  it("refuses when the real body does not overlap the claim tokens", async () => {
    setupHit();
    mockFetchSanitizedPage.mockResolvedValue(
      "Unrelated ministry release about taxation schedules and staffing. ".repeat(
        8,
      ),
    );
    const ft = await followThroughToOfficialSource(
      market(),
      candidate(),
      deps(),
    );
    expect(ft).toBeNull();
  });

  it("succeeds ONLY on a >=250-char readable body matching claim tokens", async () => {
    setupHit();
    const body =
      "Japan corporate capex rose 1.2 percent in the quarterly survey. " +
      "The ministry release details equipment investment across all industries. ".repeat(
        6,
      );
    mockFetchSanitizedPage.mockResolvedValue(body);
    const ft = await followThroughToOfficialSource(
      market(),
      candidate(),
      deps(),
    );
    expect(ft).not.toBeNull();
    expect(ft!.verifiedPrimary).toBe(true);
    expect(ft!.url).toContain("mof.go.jp");
    expect(ft!.text).toBe(body);
  });
});

// ===========================================================================
// (b) failsNoteIntegrityCheck + runFactChecks + judgeReadability blockedErrorPage
// ===========================================================================
describe("note-integrity lock — fetch-error admissions + site chrome", () => {
  it("hard-blocks fetch-error admissions in a note", () => {
    expect(
      failsNoteIntegrityCheck("The source returned HTTP status 474."),
    ).toBe("fetch_error_admission");
    expect(failsNoteIntegrityCheck("Access denied on the page.")).toBe(
      "fetch_error_admission",
    );
    expect(
      failsNoteIntegrityCheck(
        "Figure is not yet confirmed against the official release.",
      ),
    ).toBe("fetch_error_admission");
    expect(failsNoteIntegrityCheck("Fetcher error: timeout")).toBe(
      "fetch_error_admission",
    );
  });

  it("hard-blocks site chrome/footer text", () => {
    expect(failsNoteIntegrityCheck("… Manage cookies Preferences …")).toBe(
      "site_chrome_leak",
    );
    expect(
      failsNoteIntegrityCheck("Do not share my personal information"),
    ).toBe("site_chrome_leak");
    expect(failsNoteIntegrityCheck("Footer navigation © 2026 GitHub")).toBe(
      "site_chrome_leak",
    );
  });

  it("does NOT false-positive on ordinary numbers", () => {
    expect(failsNoteIntegrityCheck("Demand peaked at 403 MW today.")).toBeNull();
    expect(failsNoteIntegrityCheck("The bill won 404 votes in plenary.")).toBeNull();
    expect(
      failsNoteIntegrityCheck(
        "IPCA-15 rose 0.42% month over month per IBGE.",
      ),
    ).toBeNull();
    expect(failsNoteIntegrityCheck(null)).toBeNull();
  });

  it("blocks HTTP codes ONLY in error context — never bare numbers", () => {
    // Bare values (MW readings, bill numbers, vote counts) pass.
    expect(failsNoteIntegrityCheck("Demand reached 404 MW at noon.")).toBeNull();
    expect(failsNoteIntegrityCheck("Bill 403 advanced to plenary.")).toBeNull();
    expect(failsNoteIntegrityCheck("The motion carried 474 votes.")).toBeNull();
    expect(failsNoteIntegrityCheck("Output held steady at 502 MW.")).toBeNull();
    // Error-context phrasing is blocked — any 4xx/5xx code.
    expect(
      failsNoteIntegrityCheck("The page returned HTTP status 474."),
    ).toBe("fetch_error_admission");
    expect(failsNoteIntegrityCheck("Response showed status 403.")).toBe(
      "fetch_error_admission",
    );
    expect(failsNoteIntegrityCheck("The endpoint gave HTTP 404.")).toBe(
      "fetch_error_admission",
    );
    expect(failsNoteIntegrityCheck("The fetch returned 474.")).toBe(
      "fetch_error_admission",
    );
    expect(failsNoteIntegrityCheck("The fetch returned 502.")).toBe(
      "fetch_error_admission",
    );
    expect(failsNoteIntegrityCheck("The call returned HTTP 429.")).toBe(
      "fetch_error_admission",
    );
  });

  it("stripSiteChrome removes banner/footer boilerplate inside sanitize", () => {
    const dirty =
      "Real body text. Accept all cookies. Manage cookies. © 2026 GitHub, Inc. Skip to content";
    expect(stripSiteChrome(dirty)).not.toMatch(/cookies/i);
    const sanitized = sanitizeScrapedText(dirty);
    expect(sanitized).not.toMatch(/accept all cookies/i);
    expect(sanitized).not.toMatch(/© 2026 GitHub/i);
  });

  it("runFactChecks records noteIntegrity on a fetch-error note", async () => {
    const db = new DelphiDb(":memory:");
    const fc = await runFactChecks(
      { db } as never,
      makeMarket(),
      {
        claim: "MoF capex rose 1.2%",
        dateUtc: hrs(-1),
        direction: "yes",
        sourceUrl: "https://mof.go.jp/english/x.htm",
        note: "The official page returned HTTP status 474 — access denied.",
      },
    );
    expect(fc.failed).toContain("noteIntegrity");
    db.close();
  });

  it("judgeReadability flags an Access Denied wall as blockedErrorPage", async () => {
    const res = await verifyJudgeReadability({
      url: "https://mof.go.jp/english/x.htm",
      keyTerms: ["capex"],
      artifactsDir,
      fetchFn: (async () =>
        new Response("forbidden", { status: 403 })) as typeof fetch,
      screenshotFn: async () => ({
        text: "Access Denied. You don't have permission. Reference #18.",
        screenshotPath: "/tmp/shot.png",
      }),
    });
    expect(res.blockedErrorPage).toBe(true);
    expect(res.screenshotPath).toBeUndefined();
    expect(res.extractedSnippet).toBeUndefined();
  });

  it("judgeReadability flags a JS-shell (<120 chars) as blockedErrorPage", async () => {
    const res = await verifyJudgeReadability({
      url: "https://example.gov/x",
      keyTerms: ["x"],
      artifactsDir,
      fetchFn: (async () =>
        new Response("<html>thin</html>", {
          status: 200,
          headers: { "content-type": "text/html" },
        })) as typeof fetch,
      screenshotFn: async () => ({ text: "RPEX" }),
    });
    expect(res.blockedErrorPage).toBe(true);
  });
});

// ===========================================================================
// (c) release-calendar-only notes are zero-value trash
// ===========================================================================
describe("failsReleaseCalendarOnlyCheck", () => {
  it("blocks scheduled-date-only notes", () => {
    expect(
      failsReleaseCalendarOnlyCheck({
        note: "The MoF release is scheduled for Dec 10.",
      } as FactCheckCandidate),
    ).toBe(true);
    expect(
      failsReleaseCalendarOnlyCheck({
        note: "The release calendar lists the GDP print as confirmed.",
      } as FactCheckCandidate),
    ).toBe(true);
    expect(
      failsReleaseCalendarOnlyCheck({
        note: "The report will be published on Thursday next week.",
      } as FactCheckCandidate),
    ).toBe(true);
  });

  it("allows notes with a real outcome figure or completed event", () => {
    expect(
      failsReleaseCalendarOnlyCheck({
        note: "Scheduled for Dec 10 — the release shows capex rose 4.2%.",
      } as FactCheckCandidate),
    ).toBe(false);
    expect(
      failsReleaseCalendarOnlyCheck({
        note: "The report was published: IPФ rose 0.3 percent.",
      } as FactCheckCandidate),
    ).toBe(false);
    expect(
      failsReleaseCalendarOnlyCheck({
        note: "IPCA-15 rose 0.42% in the first quadrissemana.",
      } as FactCheckCandidate),
    ).toBe(false);
  });

  it("is wired into failsNonEventCheck", () => {
    expect(
      failsNonEventCheck({
        note: "Release is scheduled for next Tuesday.",
      } as FactCheckCandidate),
    ).toBe(true);
  });
});

// ===========================================================================
// (d) 12h freshness gate
// ===========================================================================
describe("failsFreshnessGate — 12h mainstream/GitHub/sports window", () => {
  it("rejects 15h-old English mainstream news", () => {
    expect(
      failsFreshnessGate(makeMarket(), {
        dateUtc: hrs(-15),
        sourceUrl: "https://www.reuters.com/world/x",
        sourceLanguage: "en",
      }),
    ).toBe(true);
  });

  it("rejects a 7d-old GitHub release", () => {
    expect(
      failsFreshnessGate(makeMarket(), {
        dateUtc: hrs(-168),
        sourceUrl: "https://github.com/nodejs/node/releases/tag/v24.0.0",
        sourceType: "github_api",
      }),
    ).toBe(true);
  });

  it("rejects a 20h-old chess score", () => {
    expect(
      failsFreshnessGate(
        makeMarket({ question: "Will Carlsen win game 10 of the FIDE chess match?" }),
        { dateUtc: hrs(-20), sourceUrl: "https://chess.example.com/game10" },
      ),
    ).toBe(true);
  });

  it("allows a brand-new (<2h) market with 0 submissions", () => {
    expect(
      failsFreshnessGate(
        makeMarket({ listedAt: hrs(-1) }),
        {
          dateUtc: hrs(-15),
          sourceUrl: "https://www.reuters.com/world/x",
          sourceLanguage: "en",
        },
        { marketSubmissionsCount: 0 },
      ),
    ).toBe(false);
  });

  it("allows local-language primary sources regardless of age", () => {
    expect(
      failsFreshnessGate(makeMarket(), {
        dateUtc: hrs(-30),
        sourceUrl: "https://main.knesset.gov.il/votes/x",
        sourceLanguage: "he",
      }),
    ).toBe(false);
  });

  it("does not fail future-dated fixture timestamps", () => {
    expect(
      failsFreshnessGate(makeMarket(), {
        dateUtc: hrs(+48),
        sourceUrl: "https://www.reuters.com/world/x",
      }),
    ).toBe(false);
  });
});

// ===========================================================================
// (e) same-market 6h cooldown + event-delta-only grid TSO
// ===========================================================================
describe("failsSameMarketCooldown — 6h between submissions on one market", () => {
  const market = makeMarket();
  const dbWithLast = (createdAt: string, note = "Old note: peak 22000 MW") =>
    ({
      lastSubmissionForMarket: () =>
        ({
          createdAt,
          note,
        }) as never,
    }) as never;

  it("blocks a routine repeat within 6h — even worded differently", () => {
    // LLM-written notes 8 minutes apart almost never share 60% of 4-grams;
    // the cooldown must catch differently-worded routine repeats too.
    const db = dbWithLast(
      hrs(-0.15),
      "CAISO current demand print came in at 22076 MW versus the 25000 MW threshold.",
    );
    expect(
      failsSameMarketCooldown(db, market, {
        claim: "Latest demand 22100 MW observed",
        note: "Fresh reading: grid load 22100 MW at 14:00, still below the limit.",
      }),
    ).toBe(true);
  });

  it("exempts a materialDelta event", () => {
    const db = dbWithLast(hrs(-1));
    expect(
      failsSameMarketCooldown(db, market, {
        claim: "Latest demand 24000 MW — threshold crossed",
        materialDelta: true,
      }),
    ).toBe(false);
  });

  it("exempts a tag-pushed positive event", () => {
    const db = dbWithLast(hrs(-1));
    expect(
      failsSameMarketCooldown(db, market, {
        claim: "Git tag v24.1.0 was pushed",
        note: "Git tag v24.1.0 was pushed at 2026-12-07T12:30:00Z.",
      }),
    ).toBe(false);
  });

  it("exempts a distinct newer procedural step", () => {
    const db = dbWithLast(
      hrs(-3),
      "Bill 1234 SE was referred to committee on 2026-12-01.",
    );
    expect(
      failsSameMarketCooldown(db, market, {
        claim:
          "Bill 1234 SE passed third reading on 2026-12-06 with 61 votes",
        note: "Bill 1234 SE was referred to committee on 2026-12-01 and passed third reading on 2026-12-06 with 61 votes — a new procedural step.",
        dateUtc: hrs(-2),
      }),
    ).toBe(false);
  });

  it("allows a market whose last submission is >6h old", () => {
    const db = dbWithLast(hrs(-8));
    expect(
      failsSameMarketCooldown(db, market, {
        claim: "Latest demand 22100 MW observed",
      }),
    ).toBe(false);
  });
});

describe("grid-TSO event-delta gate", () => {
  const caisoCsv = (mw: number, timeIso: string) =>
    "Time,Day ahead forecast,Hour ahead forecast,Current demand\n" +
    `${timeIso},22864,22372,${mw},\n`;

  function stubCaiso(mw: number, at?: string) {
    const t = at ?? hrs(-0.2);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (u: unknown) => {
        const url = String(u);
        if (url.includes("/outlook/current/demand.csv"))
          return new Response(caisoCsv(mw, t), { status: 200 });
        return new Response("x", { status: 404 });
      }),
    );
  }

  it("emits contextOnly on an unchanged routine snapshot", async () => {
    const db = new DelphiDb(":memory:");
    const market = makeMarket({
      question: "Will CAISO demand exceed 22000 MW?",
      dataSources: ["https://www.caiso.com/outlook"],
      evidenceCutoffAt: hrs(48),
    });
    db.upsertMarket(market);
    db.setState(
      `feed_delta_${market.address}_grid-tso-caiso`,
      JSON.stringify({
        latestMw: 22276,
        peakMw: 22276,
        aboveThreshold: true,
        updatedAtUtc: hrs(-1),
      }),
    );
    stubCaiso(22276);
    const res = await fetchOfficialGridTso(market, artifactsDir, db);
    expect(res.length).toBe(1);
    expect(res[0]!.contextOnly).toBe(true);
    expect(res[0]!.materialDelta).toBeUndefined();
    db.close();
  });

  it("emits materialDelta on a threshold side flip", async () => {
    const db = new DelphiDb(":memory:");
    const market = makeMarket({
      question: "Will CAISO demand exceed 22000 MW?",
      dataSources: ["https://www.caiso.com/outlook"],
      evidenceCutoffAt: hrs(48),
    });
    db.upsertMarket(market);
    db.setState(
      `feed_delta_${market.address}_grid-tso-caiso`,
      JSON.stringify({
        latestMw: 21500,
        peakMw: 21500,
        aboveThreshold: false,
        updatedAtUtc: hrs(-2),
      }),
    );
    stubCaiso(22300);
    const res = await fetchOfficialGridTso(market, artifactsDir, db);
    expect(res.length).toBe(1);
    expect(res[0]!.contextOnly).toBeUndefined();
    expect(res[0]!.materialDelta).toBe(true);
    db.close();
  });

  it("emits materialDelta on a >=5% MW shift", async () => {
    const db = new DelphiDb(":memory:");
    const market = makeMarket({
      question: "Will CAISO demand exceed 22000 MW?",
      dataSources: ["https://www.caiso.com/outlook"],
      evidenceCutoffAt: hrs(48),
    });
    db.upsertMarket(market);
    db.setState(
      `feed_delta_${market.address}_grid-tso-caiso`,
      JSON.stringify({
        latestMw: 24000,
        peakMw: 24000,
        aboveThreshold: true,
        updatedAtUtc: hrs(-2),
      }),
    );
    stubCaiso(25400); // +5.8%
    const res = await fetchOfficialGridTso(market, artifactsDir, db);
    expect(res.length).toBe(1);
    expect(res[0]!.materialDelta).toBe(true);
    db.close();
  });

  it("first snapshot inside the final-6h window with 0 submissions emits", async () => {
    const db = new DelphiDb(":memory:");
    const market = makeMarket({
      question: "Will CAISO demand exceed 22000 MW?",
      dataSources: ["https://www.caiso.com/outlook"],
      evidenceCutoffAt: hrs(4), // inside the final-6h sniper window
    });
    db.upsertMarket(market);
    stubCaiso(22300);
    const res = await fetchOfficialGridTso(market, artifactsDir, db);
    expect(res.length).toBe(1);
    expect(res[0]!.materialDelta).toBe(true);
    db.close();
  });

  it("first snapshot OUTSIDE the final-6h window stays contextOnly", async () => {
    const db = new DelphiDb(":memory:");
    const market = makeMarket({
      question: "Will CAISO demand exceed 22000 MW?",
      dataSources: ["https://www.caiso.com/outlook"],
      evidenceCutoffAt: hrs(48),
    });
    db.upsertMarket(market);
    stubCaiso(22300);
    const res = await fetchOfficialGridTso(market, artifactsDir, db);
    expect(res.length).toBe(1);
    expect(res[0]!.contextOnly).toBe(true);
    db.close();
  });
});

// ===========================================================================
// (f) high-EV market ranking
// ===========================================================================
describe("high-EV ranking — contested odds + final-6h sniper + category focus", () => {
  const baseCtx = {
    nowMs: Date.now(),
    isNewMarket: false,
    hasOfficialApi: false,
    existingAcceptedOnMarket: 0,
    remainingSlotsOnMarket: 3,
    existingSubmissionsOnMarket: 1,
    potPriorityEnabled: true,
  };

  it("contestedOddsMultiplier: 0.50 beats 0.70 beats 0.95", () => {
    expect(contestedOddsMultiplier(0.5)).toBe(1.8);
    expect(contestedOddsMultiplier(0.7)).toBe(1.8);
    expect(contestedOddsMultiplier(0.85)).toBe(1.0);
    expect(contestedOddsMultiplier(0.2)).toBe(1.0);
    expect(contestedOddsMultiplier(0.95)).toBe(0.35);
  });

  it("score ordering: 50/50 > 0.70 > 0.95 at equal pot", () => {
    const score = (yes: number) =>
      scoreMarketForRanking(
        makeMarket({ odds: { yes, no: 1 - yes } }),
        baseCtx,
      ).score;
    expect(score(0.5)).toBeGreaterThan(score(0.7));
    expect(score(0.7)).toBeGreaterThan(score(0.95));
  });

  it("higher remaining judgement pot beats a lower one", () => {
    const hi = scoreMarketForRanking(
      makeMarket({ potsRemaining: { judgement: "18000000", settlement: "30000000" } }),
      baseCtx,
    ).score;
    const lo = scoreMarketForRanking(
      makeMarket({ potsRemaining: { judgement: "5000000", settlement: "30000000" } }),
      baseCtx,
    ).score;
    expect(hi).toBeGreaterThan(lo);
  });

  it("final-6h pre-cutoff market jumps ahead of an untouched normal market", () => {
    const urgent = scoreMarketForRanking(
      makeMarket({ evidenceCutoffAt: hrs(4) }),
      { ...baseCtx, existingSubmissionsOnMarket: 3 },
    );
    const normal = scoreMarketForRanking(
      makeMarket({ evidenceCutoffAt: hrs(72) }),
      { ...baseCtx, existingSubmissionsOnMarket: 0 },
    );
    expect(urgent.score).toBeGreaterThan(normal.score);
  });

  it("category focus ranks local_language/votes_government above controls", () => {
    const ll = scoreMarketForRanking(
      makeMarket({ category: "local_language" }),
      baseCtx,
    ).score;
    const vg = scoreMarketForRanking(
      makeMarket({ category: "votes_government" }),
      baseCtx,
    ).score;
    const ctrl = scoreMarketForRanking(
      makeMarket({ category: "controls" }),
      baseCtx,
    ).score;
    expect(CATEGORY_FOCUS_MULTIPLIERS.local_language).toBe(1.7);
    expect(CATEGORY_FOCUS_MULTIPLIERS.votes_government).toBe(1.6);
    expect(ll).toBeGreaterThan(ctrl);
    expect(vg).toBeGreaterThan(ctrl);
  });

  it("selectNextSweepBatch puts <=6h pre-cutoff markets first", () => {
    const db = new DelphiDb(":memory:");
    const urgent = {
      market: { address: "0xurgent" },
      ranking: { score: 10, isUrgentCutoff: true },
    };
    const emptyNormal = {
      market: { address: "0xempty" },
      ranking: { score: 9000 },
    };
    const batch = selectNextSweepBatch([emptyNormal, urgent], db, 10);
    expect(batch[0]).toBe(urgent);
    db.close();
  });
});

// ===========================================================================
// (g) language tagging
// ===========================================================================
describe("language tagging — jurisdiction vs actual source language", () => {
  it("Israel Knesset source gets he (never ja)", () => {
    const lang = inferSourceLanguage(
      "https://main.knesset.gov.il/Activity/plenum/Pages/Votes.aspx",
      "הכנסת הצביעה על החוק במליאה", // Hebrew text
      "ja",
    );
    expect(lang).toBe("he");
  });

  it("al-monitor English article on the Knesset gets en (never ja)", () => {
    const lang = inferSourceLanguage(
      "https://www.al-monitor.com/originals/2026/12/israel-knesset-vote",
      "The Knesset voted on the bill in plenary session Tuesday.",
      "he",
    );
    expect(lang).toBe("en");
  });

  it("Japan MoF source gets ja", () => {
    const lang = inferSourceLanguage(
      "https://www.mof.go.jp/tax_policy/summary/zaisei.htm",
      "法人企業統計調査 設備投資",
      null,
    );
    expect(lang).toBe("ja");
  });

  it("France Sénat source gets fr", () => {
    const lang = inferSourceLanguage(
      "https://www.senat.fr/seances/seance.html",
      "Le Sénat a adopté la proposition de loi à l'unanimité.",
      null,
    );
    expect(lang).toBe("fr");
  });

  it("Estonia Riigikogu source gets et", () => {
    const lang = inferSourceLanguage(
      "https://www.riigikogu.ee/tegevus/eelnoud/eelnou/abc",
      "Riigikogu võttis eelnõu vastu 61 häälega.",
      null,
    );
    expect(lang).toBe("et");
  });

  it("national_stats_and_parliaments recipe resolves language dynamically", () => {
    const knesset = makeMarket({
      question: "Will the Knesset pass bill 1037 SE before the deadline?",
      dataSources: ["https://main.knesset.gov.il/votes"],
    });
    const plan = matchLocalPrimary(knesset);
    expect(plan).not.toBeNull();
    expect(plan!.sourceLanguage).not.toBe("ja");
    expect(plan!.sourceLanguage).toBe("he");
    expect(plan!.hl).toBe("iw");
    expect(plan!.gl).toBe("il");
  });
});

// ===========================================================================
// (h) self-reporting — bad-verdict alert + 3h performance summary
// ===========================================================================
describe("self-reporting", () => {
  it("formatBadVerdictAlert carries id, question, URL, raw verdict/reason", () => {
    const msg = formatBadVerdictAlert({
      submissionId: 42,
      delphiId: "sub_abc",
      question: "Will CAISO demand exceed 22000 MW?",
      sourceUrl: "https://www.caiso.com/outlook",
      status: "rejected",
      verdict: "manipulation",
      reason: "unsupported_data",
      manipulationCategory: "fabricated_quote",
      zeroPayReason: "unsupported_data",
    });
    expect(msg).toContain("#42");
    expect(msg).toContain("sub_abc");
    expect(msg).toContain("Will CAISO demand exceed 22000 MW?");
    expect(msg).toContain("https://www.caiso.com/outlook");
    expect(msg).toContain("manipulation");
    expect(msg).toContain("unsupported_data");
  });

  it("3h summary includes paid/total conversion + earned $ by category", () => {
    const msg = buildHostSummaryMessage({
      blocked: [],
      recovered: [],
      performance: {
        paid: 4,
        total: 25,
        totalEarnedUsd: 18.4,
        byCategory: [
          { category: "votes_government", paid: 2, total: 5, earnedUsd: 11.2 },
          { category: "local_language", paid: 2, total: 4, earnedUsd: 7.2 },
        ],
      },
    });
    expect(msg).toContain("4/25 paid (16%)");
    expect(msg).toContain("$18.40");
    expect(msg).toContain("votes_government: 2/5 ($11.20)");
    expect(msg).toContain("local_language: 2/4 ($7.20)");
  });

  it("categoryEarningsSummary aggregates paid/total/$ by category", () => {
    const db = new DelphiDb(":memory:");
    const m1 = makeMarket({ address: "0xm1", category: "local_language" });
    const m2 = makeMarket({ address: "0xm2", category: "votes_government" });
    db.upsertMarket(m1);
    db.upsertMarket(m2);
    db.recordSubmission({
      marketAddress: m1.address,
      direction: "yes",
      status: "judged",
      marketCategory: "local_language",
    });
    db.recordSubmission({
      marketAddress: m1.address,
      direction: "yes",
      status: "judged",
      marketCategory: "local_language",
    });
    db.recordSubmission({
      marketAddress: m2.address,
      direction: "no",
      status: "judged",
      marketCategory: "votes_government",
    });
    const raw = (db as unknown as { db: import("better-sqlite3").Database }).db;
    raw.prepare("UPDATE submissions SET bounty_amount = '5000000' WHERE id = 1").run();
    raw.prepare("UPDATE submissions SET bounty_amount = '11200000' WHERE id = 3").run();
    const rows = db.categoryEarningsSummary();
    const ll = rows.find((r) => r.category === "local_language")!;
    const vg = rows.find((r) => r.category === "votes_government")!;
    expect(ll.paid).toBe(1);
    expect(ll.total).toBe(2);
    expect(ll.earnedUsd).toBeCloseTo(5.0, 2);
    expect(vg.paid).toBe(1);
    expect(vg.total).toBe(1);
    expect(vg.earnedUsd).toBeCloseTo(11.2, 2);
    db.close();
  });
});
