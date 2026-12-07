import { describe, expect, it, vi } from "vitest";
import type { Config } from "../src/config/env.js";
import {
  isBorderlineBand,
  settlementEdgeBoost,
} from "../src/config/scoring.js";
import { DelphiDb } from "../src/db/sqlite.js";
import type { DelphiEvidenceClient } from "../src/delphi/client.js";
import { correlateLeaderSpy } from "../src/delphi/leaderboard.js";
import { evaluatePreCheck } from "../src/llm/geminiDecisions.js";
import {
  buildReleaseEntry,
  extractScheduledUtc,
  pollReleaseCalendar,
  refreshReleaseCalendar,
} from "../src/pipeline/releaseCalendar.js";
import { drainSubmitQueue } from "../src/pipeline/researcher.js";
import { qualificationPaceCheck } from "../src/scheduler.js";
import {
  cleanResultUrl,
  isOfficialPrimaryDomain,
} from "../src/sources/search.js";
import { isNearDuplicateText } from "../src/utils/sanitize.js";
import type { ScoreCandidate } from "../src/types.js";
import { makeMarket } from "./helpers.js";

const cfg = {
  dryRun: true,
  artifactsDir: "./artifacts",
  dataDir: "./data",
} as Config;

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

describe("A1: borderline hold band (auto-submit vs 🟡 hold)", () => {
  it("overall>=7 + all pillars>=6 + safety is borderline", () => {
    expect(
      isBorderlineBand(
        score({ overall: 7, novelty: 6, relevance: 7, sourceStrength: 6 }),
      ),
    ).toBe(true);
  });

  it("a pillar below 6 or safety fail is NOT borderline (hard reject)", () => {
    expect(isBorderlineBand(score({ overall: 7, novelty: 5 }))).toBe(false);
    expect(
      isBorderlineBand(score({ overall: 7, safetyPassed: false })),
    ).toBe(false);
    expect(isBorderlineBand(score({ overall: 6 }))).toBe(false);
  });
});

describe("A5: settlementEdgeBoost tiers", () => {
  it("maps edge to +60/+35/+15/0", () => {
    expect(settlementEdgeBoost(0.31)).toBe(60);
    expect(settlementEdgeBoost(0.3)).toBe(60);
    expect(settlementEdgeBoost(0.25)).toBe(35);
    expect(settlementEdgeBoost(0.2)).toBe(35);
    expect(settlementEdgeBoost(0.13)).toBe(15);
    expect(settlementEdgeBoost(0.12)).toBe(15);
    expect(settlementEdgeBoost(0.05)).toBe(0);
  });
});

describe("A8: official-domain verifiable threshold (0.55 vs 0.60)", () => {
  const answers = (verifiable: number) => ({
    in_data_sources: { type: "noul" as const, noul: 0.1 },
    in_mainstream_news: { type: "noul" as const, noul: 0.1 },
    is_duplicate_own: { type: "noul" as const, noul: 0.1 },
    matches_resolution_criteria: { type: "noul" as const, noul: 0.9 },
    is_verifiable_fact: { type: "noul" as const, noul: verifiable },
    is_public_forecast_restatement: { type: "noul" as const, noul: 0.1 },
  });

  it("0.57 passes on an official domain but fails elsewhere", () => {
    expect(
      evaluatePreCheck(answers(0.57), { isOfficialDomain: true }).pass,
    ).toBe(true);
    expect(
      evaluatePreCheck(answers(0.57), { isOfficialDomain: false }).pass,
    ).toBe(false);
    expect(evaluatePreCheck(answers(0.57)).pass).toBe(false);
  });

  it("0.53 fails even on official domains", () => {
    expect(
      evaluatePreCheck(answers(0.53), { isOfficialDomain: true }).pass,
    ).toBe(false);
  });
});

describe("A8: isOfficialPrimaryDomain", () => {
  it("covers gov/court/parliament/central-bank/stats/council domains", () => {
    const official = [
      "https://www.mof.go.jp/english/x.html",
      "https://dserver.bundestag.de/btd/21/07570.pdf",
      "https://eur-lex.europa.eu/legal-content/x",
      "https://curia.europa.eu/juris/x",
      "https://www.senat.fr/x",
      "https://api.bcb.gov.br/dados/serie/bcdata.sgs.433",
      "https://www.federalreserve.gov/newsevents/speech/x.htm",
      "https://www.newyorkfed.org/newsevents/speeches/x",
      "https://present.brighton-hove.gov.uk/x",
      "https://www.riigikogu.ee/x",
      "https://www.ons.gov.uk/x",
      "https://www.statcan.gc.ca/x",
      "https://verfgh.nrw.de/x",
      "https://elections.ca/x",
      "https://kubernetes.io/x",
      "https://elexon.co.uk/x",
    ];
    for (const u of official) expect(isOfficialPrimaryDomain(u)).toBe(true);
  });

  it("rejects news/blog/wiki junk (regional .go.jp still counts as official — exclusion is query-time)", () => {
    expect(isOfficialPrimaryDomain("https://hokkaido.mof.go.jp/x")).toBe(true);
    const junk = [
      "https://www.bbc.com/news/x",
      "https://medium.com/@x/post",
      "https://en.wikipedia.org/wiki/x",
    ];
    for (const u of junk) expect(isOfficialPrimaryDomain(u)).toBe(false);
    expect(isOfficialPrimaryDomain(null)).toBe(false);
    expect(isOfficialPrimaryDomain("not-a-url")).toBe(false);
  });

  it("always rejects banned river/gauge, forecast, social & prediction-market domains", () => {
    const banned = [
      "https://water.noaa.gov/gauge/EADM7",
      "https://pegelonline.wsv.de/x",
      "https://www.wsv.de/x",
      "https://www.elwis.de/x",
      "https://www.bafg.de/x",
      "https://api.open-meteo.com/v1/forecast",
      "https://open-meteo.com/en/docs",
      "https://x.com/someone/status/1",
      "https://twitter.com/someone/status/1",
      "https://www.reddit.com/r/x",
      "https://polymarket.com/market/x",
      "https://kalshi.com/markets/x",
      "https://www.metaculus.com/questions/x",
      "https://manifold.markets/x",
    ];
    for (const u of banned) expect(isOfficialPrimaryDomain(u)).toBe(false);
  });

  it("github is official ONLY for the repo the market names", () => {
    const kubeMarket = {
      question: "Will Kubernetes v1.37 ship by Dec 11?",
      resolutionCriteria: "Resolves on the v1.37 tag at https://github.com/kubernetes/kubernetes",
      dataSources: ["https://github.com/kubernetes/kubernetes"],
    };
    expect(
      isOfficialPrimaryDomain("https://github.com/kubernetes/kubernetes/issues/144305", kubeMarket),
    ).toBe(true);
    expect(
      isOfficialPrimaryDomain("https://github.com/kubernetes/kubernetes/pull/99", kubeMarket),
    ).toBe(true);
    expect(
      isOfficialPrimaryDomain("https://api.github.com/repos/kubernetes/kubernetes", kubeMarket),
    ).toBe(true);
    expect(
      isOfficialPrimaryDomain("https://github.com/random/fork/issues/1", kubeMarket),
    ).toBe(false);
    expect(
      isOfficialPrimaryDomain("https://github.com/kubernetes/minikube/issues/1", kubeMarket),
    ).toBe(false);
    // No market context -> never trust github.
    expect(isOfficialPrimaryDomain("https://github.com/kubernetes/kubernetes")).toBe(false);
  });

  it("auto-trusts domains the market itself lists in dataSources/criteria/question", () => {
    const market = {
      question: "Will Brighton's Cabinet decide on Dec 10?",
      resolutionCriteria: "Per the council notice at https://present.brighton-hove.gov.uk/mgCalendarMonthView.aspx",
      dataSources: [
        "https://democracy.brighton-hove.gov.uk/ieListDocuments.aspx",
        "https://competition.delphi.fyi/markets.json",
      ],
    };
    expect(
      isOfficialPrimaryDomain("https://democracy.brighton-hove.gov.uk/documents/s123.pdf", market),
    ).toBe(true);
    expect(
      isOfficialPrimaryDomain("https://present.brighton-hove.gov.uk/mgDecisionDetails.aspx?ID=1", market),
    ).toBe(true);
    // Non-allowlisted market-named domain + subdomain both trust.
    const voteMarket = {
      question: "Will the proposition pass?",
      resolutionCriteria: "Per the tally at https://results.voteportal.example.org/api",
      dataSources: ["https://results.voteportal.example.org/api"],
    };
    expect(
      isOfficialPrimaryDomain("https://results.voteportal.example.org/tally.csv", voteMarket),
    ).toBe(true);
    expect(
      isOfficialPrimaryDomain("https://cdn.results.voteportal.example.org/doc.pdf", voteMarket),
    ).toBe(true);
    expect(isOfficialPrimaryDomain("https://unrelated.example.org/x", market)).toBe(false);
  });
});

describe("A12: cleanResultUrl", () => {
  it("unwraps google url?q= and DDG uddg= wrappers", () => {
    expect(
      cleanResultUrl(
        "https://www.google.com/url?q=https://eur-lex.europa.eu/x&sa=U",
      ),
    ).toBe("https://eur-lex.europa.eu/x");
    expect(
      cleanResultUrl(
        "https://duckduckgo.com/l/?uddg=" +
          encodeURIComponent("https://fipe.org.br/x"),
      ),
    ).toBe("https://fipe.org.br/x");
  });

  it("drops un-unwrappable google/news redirect junk", () => {
    expect(cleanResultUrl("https://www.google.com/goto?x=1")).toBeNull();
    expect(cleanResultUrl("https://www.google.com/url")).toBeNull();
    expect(
      cleanResultUrl("https://news.google.com/rss/articles/CBMiABC"),
    ).toBeNull();
  });

  it("passes through normal URLs unchanged", () => {
    const u = "https://www.senat.fr/dossier/x.html";
    expect(cleanResultUrl(u)).toBe(u);
  });
});

describe("A11: isNearDuplicateText (4-gram Jaccard >= 0.60)", () => {
  const a =
    "The Bundestag Drucksache 21/7570 lists 47 co-sponsors from CDU and SPD which gives the bill a clear majority in the plenary vote scheduled for December";
  const b =
    "Bundestag Drucksache 21/7570 lists 47 co-sponsors from CDU and SPD which gives the bill a clear majority in the plenary vote scheduled for December";
  const c =
    "The VerfGH NRW oral hearing on the BTHG Widerspruchsloesung is scheduled for February and the court published a press release outlining the pleas";

  it("flags near-identical notes as duplicates", () => {
    expect(isNearDuplicateText(a, b)).toBe(true);
    expect(isNearDuplicateText(a, a)).toBe(true);
  });

  it("passes genuinely different angles", () => {
    expect(isNearDuplicateText(a, c)).toBe(false);
    expect(isNearDuplicateText("short", "different")).toBe(false);
    expect(isNearDuplicateText("", a)).toBe(false);
  });
});

describe("A4: Release Sniper calendar", () => {
  it("extracts scheduled UTC from ISO and named dates with timezones", () => {
    expect(extractScheduledUtc("release on 2026-12-10")).toBe(
      "2026-12-10T12:00:00.000Z",
    );
    expect(extractScheduledUtc("Cabinet meets Dec 10, 2026")).toBe(
      "2026-12-10T12:00:00.000Z",
    );
    const jst = extractScheduledUtc("announcement 2026-12-08 09:00 JST");
    expect(jst).toBe("2026-12-08T00:00:00.000Z"); // 09:00 JST = 00:00 UTC
    expect(extractScheduledUtc("no date here")).toBeNull();
  });

  it("buildReleaseEntry falls back to closesAt / cutoff-3h and classifies events", () => {
    const m = makeMarket({
      question: "Will the FOMC dissent at the December meeting?",
      resolutionCriteria: "Resolves on the December 2026 FOMC statement.",
    });
    const e = buildReleaseEntry(m);
    expect(e).not.toBeNull();
    expect(e!.eventType).toBe("central_bank");
    // Fallback lands at closesAt (spec priority: question -> "at or
    // before" in criteria -> closesAt -> cutoff-3h).
    expect(Date.parse(e!.scheduledUtc)).toBeLessThanOrEqual(
      Date.parse(m.closesAt),
    );
  });

  it("strips window-start dates and rejects past scheduled times", () => {
    // "strictly after" is the market-open bound, not the event date.
    expect(
      extractScheduledUtc(
        "Resolves YES if released strictly after 2026-11-24T00:00:00Z, on 2026-12-09T13:00:00Z",
      ),
    ).toBe("2026-12-09T13:00:00.000Z");
    const past = makeMarket({
      question: "released on 2020-01-05T00:00:00Z",
      closesAt: new Date(Date.now() + 96 * 3600e3).toISOString(),
      evidenceCutoffAt: new Date(Date.now() + 72 * 3600e3).toISOString(),
    });
    const e = buildReleaseEntry(past);
    // 2020 date is in the past -> falls through to closesAt, never stale.
    expect(e).not.toBeNull();
    expect(Date.parse(e!.scheduledUtc)).toBeGreaterThan(Date.now() - 2 * 3600e3);
  });

  it("hash change inside the poll window triggers an express pass", async () => {
    const db = new DelphiDb(":memory:");
    const m = makeMarket({
      dataSources: ["https://www.federalreserve.gov/x.htm"],
      evidenceCutoffAt: new Date(Date.now() + 48 * 3600e3).toISOString(),
    });
    db.upsertMarket(m);
    // Scheduled 10 minutes from now -> inside the [-30m,+2h] poll window.
    db.upsertReleaseEntry({
      marketAddress: m.address,
      eventType: "central_bank",
      scheduledUtc: new Date(Date.now() + 10 * 60e3).toISOString(),
      officialUrl: "https://www.federalreserve.gov/x.htm",
      description: "FOMC decision",
    });
    const now = Date.now();
    expect(db.dueReleaseEntries(now).length).toBe(1);

    const fetchFn = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        text: async () =>
          "<html><body>Federal Reserve FOMC statement pending — rate decision text content goes here with enough length</body></html>",
      })
      .mockResolvedValueOnce({
        ok: true,
        text: async () =>
          "<html><body>NEW STATEMENT RELEASED: dissent recorded by two governors at the December meeting</body></html>",
      }) as unknown as typeof fetch;

    // First poll seeds the hash — no trigger.
    expect(await pollReleaseCalendar(db, { fetchFn })).toEqual([]);
    // Second poll with changed content -> triggers.
    const trig = await pollReleaseCalendar(db, { fetchFn });
    expect(trig.length).toBe(1);
    expect(trig[0].marketAddress).toBe(m.address);
    // Triggered rows are not polled again.
    expect(db.dueReleaseEntries(now).length).toBe(0);
  });

  it("rows outside the [-30m,+2h] and pre-cutoff windows are not due", () => {
    const db = new DelphiDb(":memory:");
    const m = makeMarket({
      evidenceCutoffAt: new Date(Date.now() + 30 * 24 * 3600e3).toISOString(),
      dataSources: ["https://www.senat.fr/x"],
    });
    refreshReleaseCalendar(db, [m]);
    expect(db.dueReleaseEntries(Date.now()).length).toBe(0);
  });
});

describe("A6: Leader Spy correlation", () => {
  it("records a signal when a top-10 leader jumps while a pot drops", () => {
    const db = new DelphiDb(":memory:");
    const m = makeMarket({ address: "0x" + "b".repeat(40) });
    db.upsertMarket(m);

    const t0 = new Date(Date.now() - 60 * 60e3).toISOString();
    const t1 = new Date().toISOString();
    db.saveLeaderboardSnapshot({
      capturedAt: t0,
      ourRank: 9,
      ourConfirmedValue: "1000000",
      ourJudgementBounties: null,
      ourSettlementBounties: null,
      top: [
        {
          rank: 1,
          wallet: "0xleader1",
          label: "Whale",
          confirmedValue: "5000000",
        },
      ],
    });
    db.saveLeaderboardSnapshot({
      capturedAt: t1,
      ourRank: 9,
      ourConfirmedValue: "1000000",
      ourJudgementBounties: null,
      ourSettlementBounties: null,
      top: [
        {
          rank: 1,
          wallet: "0xleader1",
          label: "Whale",
          confirmedValue: "7000000", // +$2.00 jump
        },
      ],
    });

    // market_snapshots: judgement pot dropped $1.50 inside the window.
    const raw = (db as unknown as { db: import("better-sqlite3").Database }).db;
    raw
      .prepare(
        `INSERT INTO market_snapshots
           (captured_at, market_address, judgement_remaining, settlement_remaining, odds_yes, listed_at)
         VALUES (?, ?, ?, NULL, NULL, NULL)`,
      )
      .run(t0, m.address, "20000000");
    raw
      .prepare(
        `INSERT INTO market_snapshots
           (captured_at, market_address, judgement_remaining, settlement_remaining, odds_yes, listed_at)
         VALUES (?, ?, ?, NULL, NULL, NULL)`,
      )
      .run(t1, m.address, "18500000");

    expect(correlateLeaderSpy(db)).toBe(1);
    const signals = db.leaderSpySignalsSince(t0);
    expect(signals.length).toBe(1);
    expect(signals[0].marketAddress).toBe(m.address);
    expect(signals[0].leaderJumpUsd).toBeCloseTo(2, 5);
    expect(signals[0].potDropUsd).toBeCloseTo(1.5, 5);
    expect(signals[0].category).toBe("official_statistics");
  });

  it("records nothing when leaders are flat", () => {
    const db = new DelphiDb(":memory:");
    db.saveLeaderboardSnapshot({
      capturedAt: new Date(Date.now() - 3600e3).toISOString(),
      ourRank: 1,
      ourConfirmedValue: "1",
      ourJudgementBounties: null,
      ourSettlementBounties: null,
      top: [{ rank: 1, wallet: "w", confirmedValue: "5000000" }],
    });
    db.saveLeaderboardSnapshot({
      capturedAt: new Date().toISOString(),
      ourRank: 1,
      ourConfirmedValue: "1",
      ourJudgementBounties: null,
      ourSettlementBounties: null,
      top: [{ rank: 1, wallet: "w", confirmedValue: "5000000" }],
    });
    expect(correlateLeaderSpy(db)).toBe(0);
  });
});

describe("A10: Qualification Guard pace check", () => {
  const deps = (db: DelphiDb) => ({
    db,
    telegram: {
      sendUrgent: vi.fn(async (_msg: string) => true),
      queueNonUrgent: vi.fn(),
    },
    discord: { postAlert: vi.fn(async (_e: unknown) => true) },
  });

  it("alerts when judged count is behind pace", async () => {
    const db = new DelphiDb(":memory:");
    const d = deps(db);
    // Simulate a submission 10 days ago -> elapsedFraction ~ high -> behind.
    const raw = (db as unknown as { db: import("better-sqlite3").Database }).db;
    raw
      .prepare(
        `INSERT INTO submissions (market_address, status, created_at, updated_at, judged_at)
         VALUES ('m', 'judged', ?, ?, ?)`,
      )
      .run(
        new Date(Date.now() - 300 * 24 * 3600e3).toISOString(),
        new Date().toISOString(),
        new Date().toISOString(),
      );
    await qualificationPaceCheck(d as never, Date.now());
    expect(d.telegram.sendUrgent).toHaveBeenCalledTimes(1);
    const msg = d.telegram.sendUrgent.mock.calls[0]![0];
    expect(msg).toContain("Qualification pace");
  });

  it("stays quiet once qualified", async () => {
    const db = new DelphiDb(":memory:");
    const d = deps(db);
    const raw = (db as unknown as { db: import("better-sqlite3").Database }).db;
    for (let i = 0; i < 10; i++) {
      raw
        .prepare(
          `INSERT INTO submissions (market_address, status, created_at, updated_at, judged_at)
           VALUES (?, 'judged', ?, ?, ?)`,
        )
        .run(
          `m${i % 4}`,
          new Date().toISOString(),
          new Date().toISOString(),
          new Date().toISOString(),
        );
    }
    await qualificationPaceCheck(d as never, Date.now());
    expect(d.telegram.sendUrgent).not.toHaveBeenCalled();
  });
});

describe("A2: drainSubmitQueue — 5/hr with 1-slot reserve until :35 UTC", () => {
  const liveCfg = { ...cfg, dryRun: false } as Config;
  const delphi = (left: number) =>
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
    };

  const seedQueued = (db: DelphiDb, queueFlag?: string) => {
    const m = makeMarket({
      listedAt: new Date(Date.now() - 72 * 3600e3).toISOString(),
      evidenceCutoffAt: new Date(Date.now() + 24 * 3600e3).toISOString(),
    });
    db.upsertMarket(m);
    return db.insertCandidate({
      marketAddress: m.address,
      direction: "yes",
      note: "n",
      claim: "c",
      status: "queued_ready",
      scores: score(),
      queuePriority: 10,
      queueFlag,
    });
  };
  const candStatus = (db: DelphiDb, id: number) =>
    (
      (db as unknown as { db: import("better-sqlite3").Database }).db
        .prepare("SELECT status AS s FROM candidates WHERE id = ?")
        .get(id) as { s: string }
    ).s;

  it("holds the last slot for a NORMAL candidate before :35", async () => {
    const db = new DelphiDb(":memory:");
    const id = seedQueued(db);
    const d = delphi(1);
    const sent = await drainSubmitQueue(
      { db, cfg: liveCfg, delphi: d },
      { utcMinute: 10 },
    );
    expect(sent).toBe(0);
    expect(d.submitEvidence).not.toHaveBeenCalled();
    expect(candStatus(db, id)).toBe("queued_ready");
  });

  it("a SNIPER-flagged candidate may take the last slot anytime", async () => {
    const db = new DelphiDb(":memory:");
    const id = seedQueued(db, "sniper");
    const d = delphi(1);
    const sent = await drainSubmitQueue(
      { db, cfg: liveCfg, delphi: d },
      { utcMinute: 10 },
    );
    expect(sent).toBe(1);
    expect(d.submitEvidence).toHaveBeenCalledTimes(1);
    expect(candStatus(db, id)).toBe("submitted");
  });

  it("releases the reserve to the best queued candidate at :35+", async () => {
    const db = new DelphiDb(":memory:");
    const id = seedQueued(db);
    const d = delphi(1);
    const sent = await drainSubmitQueue(
      { db, cfg: liveCfg, delphi: d },
      { utcMinute: 40 },
    );
    expect(sent).toBe(1);
    expect(candStatus(db, id)).toBe("submitted");
    // submission row recorded with the locked direction
    expect(db.getChosenDirection("0x" + "a".repeat(40))).toBe("yes");
  });

  it("does not drain while auto_submit_paused or approval_mode is on", async () => {
    const db = new DelphiDb(":memory:");
    seedQueued(db, "sniper");
    db.setState("auto_submit_paused", "1");
    const d = delphi(5);
    expect(
      await drainSubmitQueue({ db, cfg: liveCfg, delphi: d }, { utcMinute: 40 }),
    ).toBe(0);
    db.setState("auto_submit_paused", "0");
    db.setState("approval_mode", "1");
    expect(
      await drainSubmitQueue({ db, cfg: liveCfg, delphi: d }, { utcMinute: 40 }),
    ).toBe(0);
    expect(d.submitEvidence).not.toHaveBeenCalled();
  });
});
