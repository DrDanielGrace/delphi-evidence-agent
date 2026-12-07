import { afterEach, describe, expect, it, vi } from "vitest";
import { DelphiDb } from "../src/db/sqlite.js";
import {
  evaluateQualifyMode,
  syncQualifyMode,
  QUALIFY_DAILY_CAP,
} from "../src/pipeline/qualifyMode.js";
import { runFactChecks } from "../src/pipeline/factChecks.js";
import {
  drainSubmitQueue,
  deadMarketBlockReason,
} from "../src/pipeline/researcher.js";
import type { DelphiEvidenceClient } from "../src/delphi/client.js";
import type { Config } from "../src/config/env.js";
import { makeMarket } from "./helpers.js";

// ---------------------------------------------------------------------------
// Qualification Safety Net + Learn Loop
// ---------------------------------------------------------------------------

const noopTelegram = () => ({
  sendUrgent: vi.fn(async (_html: string) => true),
});

function judgedSubmission(
  db: DelphiDb,
  marketAddress: string,
  bounty: string,
  extra: { sourceType?: string; sourceLanguage?: string; marketCategory?: string; verdict?: string } = {},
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

function pendingSubmission(
  db: DelphiDb,
  marketAddress: string,
  qualifyMode = false,
): void {
  db.recordSubmission({
    delphiId: `p-${Math.random().toString(36).slice(2, 10)}`,
    marketAddress,
    direction: "yes",
    note: `pending note ${Math.random()}`,
    status: "queued",
    qualifyMode,
  });
}

describe("evaluateQualifyMode — checkpoint ladder", () => {
  const T = {
    dec7: Date.parse("2026-12-07T12:00:00Z"),
    dec8_18wat: Date.parse("2026-12-08T17:00:00Z"),
    dec9_18wat: Date.parse("2026-12-09T17:00:00Z"),
    dec10_18wat: Date.parse("2026-12-10T17:00:00Z"),
    dec11_06wat: Date.parse("2026-12-11T05:00:00Z"),
  };
  const c = (judged: number, pending: number, distinctMarkets: number) => ({
    judged,
    pending,
    distinctMarkets,
  });

  it("Dec 7: off — on_track before the first checkpoint", () => {
    const r = evaluateQualifyMode(c(2, 0, 2), T.dec7);
    expect(r.active).toBe(false);
    expect(r.reason).toBe("on_track");
  });

  it("Dec 8 18:00 WAT with <8: ON; with 8: OFF", () => {
    const low = evaluateQualifyMode(c(5, 2, 4), T.dec8_18wat);
    expect(low.active).toBe(true);
    expect(low.reason).toBe("checkpoint_dec8_18wat_below_8");
    const ok = evaluateQualifyMode(c(8, 0, 4), T.dec8_18wat);
    expect(ok.active).toBe(false);
    // 8 total but spread over <3 markets still qualifies as behind.
    const few = evaluateQualifyMode(c(8, 0, 2), T.dec8_18wat);
    expect(few.active).toBe(true);
  });

  it("Dec 9 18:00 WAT with <12: ON", () => {
    const r = evaluateQualifyMode(c(9, 2, 5), T.dec9_18wat);
    expect(r.active).toBe(true);
    expect(r.reason).toBe("checkpoint_dec9_18wat_below_12");
  });

  it("Dec 10 18:00 WAT with 11 (9 judged + 2 pending): ON", () => {
    const r = evaluateQualifyMode(c(9, 2, 6), T.dec10_18wat);
    expect(r.active).toBe(true);
    expect(r.reason).toBe("checkpoint_dec10_18wat_below_12");
  });

  it("Dec 10 18:00 WAT with 10 judged across 3+ markets: OFF — precision mode for good", () => {
    const r = evaluateQualifyMode(c(10, 1, 6), T.dec10_18wat);
    expect(r.active).toBe(false);
    expect(r.reason).toBe("qualified_precision_mode");
    expect(r.precisionMode).toBe(true);
  });

  it("Dec 11 06:00 WAT with 11: OFF — stops new qualify submits", () => {
    const r = evaluateQualifyMode(c(9, 2, 6), T.dec11_06wat);
    expect(r.active).toBe(false);
    expect(r.reason).toBe("past_stop_cutoff_dec11_06wat");
  });

  it("12 judged+pending across >=3 markets: OFF — buffer_target_reached", () => {
    const r = evaluateQualifyMode(c(9, 3, 4), T.dec9_18wat);
    expect(r.active).toBe(false);
    expect(r.reason).toBe("buffer_target_reached");
  });
});

describe("syncQualifyMode — transitions fire ONE Telegram alert", () => {
  it("Dec 8 checkpoint with <8: ON + exactly one alert, silent on re-sync", async () => {
    const db = new DelphiDb(":memory:");
    for (let i = 0; i < 5; i++) {
      judgedSubmission(db, `0x${String(i + 1).repeat(40)}`, "0");
    }
    const tg = noopTelegram();
    const now = Date.parse("2026-12-08T17:00:00Z");
    await syncQualifyMode(db, tg, now);
    expect(db.getState("qualify_mode_active")).toBe("1");
    expect(db.getState("qualify_mode_reason")).toBe(
      "checkpoint_dec8_18wat_below_8",
    );
    expect(tg.sendUrgent).toHaveBeenCalledTimes(1);
    expect(tg.sendUrgent.mock.calls[0][0]).toContain("Qualify mode ON");
    expect(tg.sendUrgent.mock.calls[0][0]).toContain("5/12");
    // Second sync — same state, zero additional alerts.
    await syncQualifyMode(db, tg, now);
    expect(tg.sendUrgent).toHaveBeenCalledTimes(1);
    db.close();
  });

  it("auto-exits at 12 judged+pending across >=3 markets with a single OFF alert", async () => {
    const db = new DelphiDb(":memory:");
    db.setState("qualify_mode_active", "1"); // previously hunting
    const mkts = [
      "0x" + "a".repeat(40),
      "0x" + "b".repeat(40),
      "0x" + "c".repeat(40),
    ];
    for (let i = 0; i < 12; i++) {
      if (i < 8) judgedSubmission(db, mkts[i % 3], "1000000");
      else pendingSubmission(db, mkts[i % 3]);
    }
    const counts = db.qualificationCounts();
    expect(counts.judged).toBe(8);
    expect(counts.pending).toBe(4);
    expect(counts.total).toBe(12);
    expect(counts.distinctMarkets).toBe(3);
    const tg = noopTelegram();
    const res = await syncQualifyMode(
      db,
      tg,
      Date.parse("2026-12-09T17:00:00Z"),
    );
    expect(res.active).toBe(false);
    expect(res.reason).toBe("buffer_target_reached");
    expect(db.getState("qualify_mode_active")).toBe("0");
    expect(tg.sendUrgent).toHaveBeenCalledTimes(1);
    expect(tg.sendUrgent.mock.calls[0][0]).toContain("Qualify mode OFF");
    expect(tg.sendUrgent.mock.calls[0][0]).toContain("12/12");
    await syncQualifyMode(db, tg, Date.parse("2026-12-09T17:05:00Z"));
    expect(tg.sendUrgent).toHaveBeenCalledTimes(1);
    db.close();
  });

  it("manipulation verdicts do not count toward the buffer", () => {
    const db = new DelphiDb(":memory:");
    for (let i = 0; i < 12; i++) {
      judgedSubmission(db, `0x${String(i + 1).repeat(40)}`, "0", {
        verdict: "manipulation",
      });
    }
    const counts = db.qualificationCounts();
    expect(counts.judged).toBe(0);
    expect(counts.total).toBe(0);
    db.close();
  });
});

describe("qualify daily cap in drainSubmitQueue", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("7th qualify submit is blocked qualify_daily_cap; a normal candidate still submits", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-09T17:30:00Z")); // qualify mode active at Dec 9 checkpoint
    const db = new DelphiDb(":memory:");
    const market = makeMarket({
      address: "0x" + "e".repeat(40),
      evidenceCutoffAt: "2026-12-15T00:00:00.000Z",
    });
    db.upsertMarket(market);
    // 6 qualify submits already used today — spread across distinct markets
    // so the normal candidate on `market.address` isn't caught by the 6h
    // same-market cooldown.
    for (let i = 0; i < QUALIFY_DAILY_CAP; i++) {
      pendingSubmission(db, `0x${(i + 1).toString(16).repeat(40)}`, true);
    }
    expect(db.qualifySubmitsToday()).toBe(QUALIFY_DAILY_CAP);
    const scores = {
      novelty: 9,
      relevance: 9,
      sourceStrength: 9,
      overall: 9,
      direction: "yes" as const,
      contradictsStrongOdds: false,
      safetyPassed: true,
    };
    const qid = db.insertCandidate({
      marketAddress: market.address,
      direction: "yes",
      note: "qualify note",
      status: "queued_ready",
      queueFlag: "qualify",
      queuePriority: 50,
      qualifyMode: true,
      scores,
    });
    const nid = db.insertCandidate({
      marketAddress: market.address,
      direction: "yes",
      note: "normal note",
      status: "queued_ready",
      queuePriority: 10,
      scores,
    });
    const submitSpy = vi.fn(async () => ({
      submission: { id: "s-1", status: "queued" },
    }));
    const delphiStub = {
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
    const sent = await drainSubmitQueue(
      { db, cfg: { dryRun: false, artifactsDir: "./artifacts" } as Config, delphi: delphiStub },
      { utcMinute: 40 },
    );
    const raw = (db as unknown as { db: import("better-sqlite3").Database }).db;
    const qRow = raw
      .prepare("SELECT status, block_reason FROM candidates WHERE id = ?")
      .get(qid) as { status: string; block_reason: string };
    expect(qRow.status).toBe("blocked");
    expect(qRow.block_reason).toBe("qualify_daily_cap");
    const nRow = raw
      .prepare("SELECT status FROM candidates WHERE id = ?")
      .get(nid) as { status: string };
    expect(nRow.status).toBe("submitted");
    expect(sent).toBe(1);
    expect(submitSpy).toHaveBeenCalledTimes(1);
    db.close();
  });
});

describe("qualify mode relaxes ONLY external yield gates", () => {
  const passDeps = (score = 0.9) => ({
    matchCriteria: async () => score,
    mainstreamHeadlines: async () => [] as string[],
  });
  const bunMarket = () =>
    makeMarket({
      category: "releases_standards",
      question: "Will oven-sh/bun publish a GitHub release tagged bun-v1.4.6 by Dec 11?",
      dataSources: [
        "https://github.com/oven-sh/bun",
        "the bun-v1.4.6 release candidate builds passed CI on December 5 with zero failures reported",
      ],
      listedAt: new Date(Date.now() - 48 * 3600e3).toISOString(),
    });

  it("relaxes dataSources novelty; strict mode still fails it", async () => {
    const m = bunMarket();
    const relIso = new Date(Date.now() - 2 * 3600e3).toISOString().slice(0, 10);
    const cand = {
      claim:
        "the bun-v1.4.6 release candidate builds passed CI on December 5 with zero failures reported",
      dateUtc: new Date(Date.now() - 2 * 3600e3).toISOString(),
      direction: "yes" as const,
      sourceUrl: "https://github.com/oven-sh/bun/releases",
      sourceType: "software-release-pipeline",
      note:
        `bun-v1.4.6 was published on the official releases page at ${relIso}. ` +
        `Direct quote: "bun-v1.4.6 ${relIso}".`,
    };
    const strict = await runFactChecks(passDeps(), m, cand);
    expect(strict.failed).toContain("notAlreadyKnown");
    const relaxed = await runFactChecks(
      { ...passDeps(), qualifyMode: true },
      m,
      cand,
    );
    expect(relaxed.pass).toBe(true);
    expect(relaxed.failed).toEqual([]);
  });

  it("still blocks every safety/accuracy gate under qualifyMode", async () => {
    const db = new DelphiDb(":memory:");
    const m = bunMarket();
    db.upsertMarket(m);
    const base = {
      claim: "oven-sh/bun published release tag bun-v1.4.6 on December 5.",
      dateUtc: new Date(Date.now() - 3600e3).toISOString(),
      direction: "yes" as const,
      sourceUrl: "https://github.com/oven-sh/bun/releases/tag/v1.4.6",
    };
    const qm = { ...passDeps(), qualifyMode: true, db };

    // 1. Junk domain -> isOfficialPrimarySource.
    let r = await runFactChecks(qm, m, {
      ...base,
      sourceUrl: "https://medium.com/@x/bun-v1-4-6",
    });
    expect(r.failed).toContain("isOfficialPrimarySource");

    // 2. Wrong stat period -> matchesTargetStatPeriod.
    const ipca = makeMarket({
      question: "Will IBGE report Brazil's Nov 2026 IPCA monthly change at ≥0.5%?",
      resolutionCriteria: "Resolves on IBGE's Nov 2026 IPCA release.",
      dataSources: ["https://www.ibge.gov.br/"],
      listedAt: "2026-11-27T00:00:00.000Z",
      evidenceCutoffAt: "2026-12-15T00:00:00.000Z",
    });
    r = await runFactChecks(qm, ipca, {
      claim: "IBGE published October 2026 IPCA monthly change of 0.14%.",
      dateUtc: "2026-12-05T00:00:00.000Z",
      direction: "yes",
      sourceUrl: "https://www.ibge.gov.br/estatistica/ipca",
    });
    expect(r.failed).toContain("matchesTargetStatPeriod");

    // 3. Non-event -> notNonEvent.
    r = await runFactChecks(qm, m, {
      ...base,
      claim: "no release tagged bun-v1.4.6 exists yet in the repository",
      note: "nothing has changed upstream.",
    });
    expect(r.failed).toContain("notNonEvent");

    // 4a. Date before market open -> publishedAfterMarketOpened.
    r = await runFactChecks(qm, m, {
      ...base,
      dateUtc: new Date(Date.now() - 72 * 3600e3).toISOString(),
    });
    expect(r.failed).toContain("publishedAfterMarketOpened");

    // 4b. Date after the evidence cutoff -> publishedAfterMarketOpened.
    const pastCutoff = makeMarket({
      evidenceCutoffAt: new Date(Date.now() + 3600e3).toISOString(),
      dataSources: ["https://github.com/oven-sh/bun"],
      question: "Will oven-sh/bun publish a GitHub release tagged bun-v1.4.6 by Dec 11?",
      category: "releases_standards",
    });
    r = await runFactChecks(qm, pastCutoff, {
      ...base,
      dateUtc: new Date(Date.now() + 2 * 3600e3).toISOString(),
    });
    expect(r.failed).toContain("publishedAfterMarketOpened");

    // 5. Projection / own math -> notProjectionOrOwnMath.
    r = await runFactChecks(qm, m, {
      ...base,
      claim:
        "Our own projection: linear extrapolation of the release cadence implies bun-v1.4.6 today.",
    });
    expect(r.failed).toContain("notProjectionOrOwnMath");

    // 6. Mismatched resolution criteria -> hitsResolutionCriteria (unique
    //    claim so the fact-check cache can't replay a prior 0.9 verdict).
    r = await runFactChecks(
      { ...qm, matchCriteria: async () => 0.1 },
      m,
      {
        ...base,
        claim: "oven-sh/bun maintainers held a community call on December 5.",
      },
    );
    expect(r.failed).toContain("hitsResolutionCriteria");

    // 7. Opposite direction vs locked direction -> sameDirectionOnly.
    db.setChosenDirection(m.address, "yes");
    r = await runFactChecks(qm, m, { ...base, direction: "no" });
    expect(r.failed).toContain("sameDirectionOnly");

    // 8. Own-submission near-duplicate -> notAlreadyKnown even in qualify mode.
    db.recordSubmission({
      delphiId: "own-dup-1",
      marketAddress: m.address,
      direction: "yes",
      note: "oven-sh/bun published release tag bun-v1.4.6 on December 5.",
      status: "submitted",
    });
    r = await runFactChecks(qm, m, {
      ...base,
      claim: "oven-sh/bun published release tag bun-v1.4.6 on December 5.",
      note: "oven-sh/bun published release tag bun-v1.4.6 on December 5.",
    });
    expect(r.failed).toContain("notAlreadyKnown");
    db.close();
  });

  it("post-cutoff submit stays blocked for qualify candidates", async () => {
    const m = makeMarket({
      address: "0x" + "f".repeat(40),
      evidenceCutoffAt: new Date(Date.now() - 60_000).toISOString(),
    });
    expect(deadMarketBlockReason(m)).toBe("past_evidence_cutoff");
    const db = new DelphiDb(":memory:");
    db.upsertMarket(m);
    db.insertCandidate({
      marketAddress: m.address,
      direction: "yes",
      note: "qualify note",
      status: "queued_ready",
      queueFlag: "qualify",
      qualifyMode: true,
      queuePriority: 50,
      scores: {
        novelty: 9,
        relevance: 9,
        sourceStrength: 9,
        overall: 9,
        direction: "yes",
        contradictsStrongOdds: false,
        safetyPassed: true,
      },
    });
    const submitSpy = vi.fn();
    const delphiStub = {
      getLimits: vi.fn(async () => ({
        data: { submitsLeftThisHour: 5, submitsPerHour: 5 },
      })),
      submitEvidence: submitSpy,
    } as unknown as DelphiEvidenceClient;
    const sent = await drainSubmitQueue(
      { db, cfg: { dryRun: false, artifactsDir: "./artifacts" } as Config, delphi: delphiStub },
      { utcMinute: 40 },
    );
    expect(sent).toBe(0);
    expect(submitSpy).not.toHaveBeenCalled();
    db.close();
  });
});

describe("learnMultiplier — category + sourceType + language", () => {
  it("paid (sourceType, lang) pair boosts >1.1", () => {
    const db = new DelphiDb(":memory:");
    judgedSubmission(db, "0x" + "a".repeat(40), "5000000", {
      sourceType: "court_filings",
      sourceLanguage: "de",
    });
    const mult = db.learnMultiplier("court_filings", "de", "other_category");
    expect(mult).toBeGreaterThan(1.1);
    db.close();
  });

  it("paid market category boosts >1.1", () => {
    const db = new DelphiDb(":memory:");
    judgedSubmission(db, "0x" + "a".repeat(40), "3000000", {
      marketCategory: "votes_government",
    });
    const mult = db.learnMultiplier("never_seen_type", "fr", "votes_government");
    expect(mult).toBeGreaterThan(1.1);
    db.close();
  });

  it("3x non-duplicate $0 sourceType deprioritizes to 0.65", () => {
    const db = new DelphiDb(":memory:");
    for (let i = 0; i < 3; i++) {
      judgedSubmission(db, `0x${String(i + 1).repeat(40)}`, "0", {
        sourceType: "press_wire",
        sourceLanguage: "en",
      });
    }
    const mult = db.learnMultiplier("press_wire", "en", "never_seen_cat");
    expect(mult).toBeCloseTo(0.65);
    db.close();
  });

  it("2x $0 sourceType stays neutral 1.0 (needs >=3 non-dup)", () => {
    const db = new DelphiDb(":memory:");
    for (let i = 0; i < 2; i++) {
      judgedSubmission(db, `0x${String(i + 1).repeat(40)}`, "0", {
        sourceType: "press_wire",
        sourceLanguage: "en",
      });
    }
    const mult = db.learnMultiplier("press_wire", "en", "never_seen_cat");
    expect(mult).toBe(1.0);
    db.close();
  });

  it("3x non-duplicate $0 market category deprioritizes to 0.7", () => {
    const db = new DelphiDb(":memory:");
    for (let i = 0; i < 3; i++) {
      judgedSubmission(db, `0x${String(i + 1).repeat(40)}`, "0", {
        marketCategory: "sports",
      });
    }
    const mult = db.learnMultiplier("never_seen_type", "en", "sports");
    expect(mult).toBeCloseTo(0.7);
    db.close();
  });

  it("category falls back to the market's category column (COALESCE)", () => {
    const db = new DelphiDb(":memory:");
    const m = makeMarket({
      address: "0x" + "9".repeat(40),
      category: "official_statistics",
    });
    db.upsertMarket(m);
    // Recorded without marketCategory -> join backfills from markets.category.
    for (let i = 0; i < 3; i++) {
      judgedSubmission(db, m.address, "0", { sourceType: "x" });
    }
    const mult = db.learnMultiplier("other", "en", "official_statistics");
    expect(mult).toBeCloseTo(0.7);
    db.close();
  });

  it("insufficient data stays neutral at 1.0", () => {
    const db = new DelphiDb(":memory:");
    judgedSubmission(db, "0x" + "a".repeat(40), "0", {
      sourceType: "x",
      sourceLanguage: "en",
    });
    expect(db.learnMultiplier("unseen", "en", "unseen_cat")).toBe(1.0);
    db.close();
  });

  it("null sourceType is neutral 1.0 — never matches every judged row", () => {
    const db = new DelphiDb(":memory:");
    // 3x $0 across other source types + categories must NOT drag a
    // null-sourceType (general market) query below 1.0.
    judgedSubmission(db, "0x" + "b".repeat(40), "0", {
      sourceType: "press_wire",
      sourceLanguage: "en",
      marketCategory: "sports",
    });
    judgedSubmission(db, "0x" + "c".repeat(40), "0", {
      sourceType: "court_filings",
      sourceLanguage: "de",
      marketCategory: "official_statistics",
    });
    judgedSubmission(db, "0x" + "d".repeat(40), "0", {
      sourceType: "official_api",
      sourceLanguage: "en",
      marketCategory: "other",
    });
    expect(db.learnMultiplier(null, "en", "votes_government")).toBe(1.0);
    expect(db.learnMultiplier(undefined, undefined, "votes_government")).toBe(
      1.0,
    );
    db.close();
  });
});
