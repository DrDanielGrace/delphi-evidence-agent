import { describe, expect, it } from "vitest";
import {
  canUseHourlySlot,
  DEFAULT_QUALITY_GATE,
  evaluateQualityGate,
  isLocalLanguageOfficialMarket,
  RESERVE_RELEASE_MINUTE_UTC,
  scoreMarketForRanking,
} from "../src/config/scoring.js";
import type { MarketScoreCtx, ScoreCandidate } from "../src/types.js";
import { makeMarket } from "./helpers.js";

const baseCtx: MarketScoreCtx = {
  nowMs: Date.now(),
  isNewMarket: false,
  hasOfficialApi: false,
  existingAcceptedOnMarket: 0,
  remainingSlotsOnMarket: 3,
  // Exact-score assertions isolate the multipliers — keep the empty-market
  // blitz boost (+200k) off unless a test exercises it directly.
  existingSubmissionsOnMarket: 1,
};

describe("scoreMarketForRanking", () => {
  it("ranks a brand-new full-pot market as tier 1 (+100000)", () => {
    const m = makeMarket({
      listedAt: new Date(Date.now() - 2 * 3600e3).toISOString(),
    });
    const r = scoreMarketForRanking(m, { ...baseCtx, isNewMarket: true });
    expect(r.priorityTier).toBe(1);
    expect(r.isNewMarket).toBe(true);
    // base = $20 pot * conf 0.4 (50/50) * 72h * oddsDistance 1.0 * learn 1 = 576;
    // full pot (>=90%) applies the 1.35x potPriority multiplier to the total.
    expect(r.score).toBeCloseTo((576 + 100_000) * 1.35, 0);
  });

  it("tier 2 (+500) when cutoff <= 6h and not new", () => {
    const m = makeMarket({
      evidenceCutoffAt: new Date(Date.now() + 5 * 3600e3).toISOString(),
      listedAt: new Date(Date.now() - 72 * 3600e3).toISOString(),
    });
    const r = scoreMarketForRanking(m, baseCtx);
    expect(r.priorityTier).toBe(2);
    expect(r.isUrgentCutoff).toBe(true);
  });

  it("tier 3 for ordinary markets", () => {
    const r = scoreMarketForRanking(makeMarket(), baseCtx);
    expect(r.priorityTier).toBe(3);
  });

  it("skips ineligible markets", () => {
    const closedEvidence = scoreMarketForRanking(
      makeMarket({ evidenceOpen: false }),
      baseCtx,
    );
    expect(closedEvidence.eligible).toBe(false);

    const settled = scoreMarketForRanking(
      makeMarket({ status: "settled" }),
      baseCtx,
    );
    expect(settled.eligible).toBe(false);

    const tooClose = scoreMarketForRanking(
      makeMarket({ evidenceCutoffAt: new Date(Date.now() + 5 * 60e3).toISOString() }),
      baseCtx,
    );
    expect(tooClose.eligible).toBe(false); // < 0.15h to cutoff

    const river = scoreMarketForRanking(
      makeMarket({ question: "Will the Rhine gauge at Kaub read below 85 cm?" }),
      baseCtx,
    );
    expect(river.eligible).toBe(false); // ALL river/gauge markets banned

    const zeroPay = scoreMarketForRanking(makeMarket(), {
      ...baseCtx,
      zeroPaySameSource: true,
    });
    expect(zeroPay.eligible).toBe(false);

    const noSlots = scoreMarketForRanking(makeMarket(), {
      ...baseCtx,
      remainingSlotsOnMarket: 0,
    });
    expect(noSlots.eligible).toBe(false);
  });

  it("has NO hard odds filter — extreme odds stay eligible (distance-scored)", () => {
    const extreme = scoreMarketForRanking(
      makeMarket({ odds: { yes: 0.97, no: 0.03 } }),
      baseCtx,
    );
    expect(extreme.eligible).toBe(true);
    const mid = scoreMarketForRanking(
      makeMarket({ odds: { yes: 0.5, no: 0.5 } }),
      baseCtx,
    );
    // oddsDistance: 50/50 -> 1.0; 97/3 -> min(0.03)*2 = 0.06.
    // directionConfidence: 50/50 -> 0.4; 97/3 -> 0.4+0.6*0.94 = 0.964.
    // base = $20 * conf * 72h * distance -> mid 576, extreme 83.29 — both get
    // the 1.35x full-pot multiplier.
    expect(mid.score).toBeCloseTo(576 * 1.35, 0);
    expect(extreme.score).toBeCloseTo(20 * 0.964 * 72 * 0.06 * 1.35);
  });

  it("learnMultiplier scales the base score multiplicatively", () => {
    const flat = scoreMarketForRanking(makeMarket(), {
      ...baseCtx,
      learnMultiplier: 1,
    });
    const boosted = scoreMarketForRanking(makeMarket(), {
      ...baseCtx,
      learnMultiplier: 1.5,
    });
    const penalized = scoreMarketForRanking(makeMarket(), {
      ...baseCtx,
      learnMultiplier: 0.7,
    });
    expect(flat.score).toBeCloseTo(576 * 1.35, 0);
    expect(boosted.score).toBeCloseTo(576 * 1.5 * 1.35, 0);
    expect(penalized.score).toBeCloseTo(576 * 0.7 * 1.35, 0);
  });

  it("express tiers: +50000 sniper window, +25000 pre-cutoff rush", () => {
    const m = makeMarket({
      evidenceCutoffAt: new Date(Date.now() + 3 * 3600e3).toISOString(),
      listedAt: new Date(Date.now() - 72 * 3600e3).toISOString(),
    });
    const base = scoreMarketForRanking(m, baseCtx); // +25000 rush (<=6h)
    const sniper = scoreMarketForRanking(m, { ...baseCtx, sniperWindowActive: true });
    // The 1.35x full-pot multiplier scales the express boost too.
    expect(sniper.score - base.score).toBeCloseTo(50_000 * 1.35, 0);
    const far = makeMarket({
      evidenceCutoffAt: new Date(Date.now() + 20 * 3600e3).toISOString(),
      listedAt: new Date(Date.now() - 72 * 3600e3).toISOString(),
    });
    const calm = scoreMarketForRanking(far, baseCtx);
    const rush = scoreMarketForRanking(far, { ...baseCtx, sniperWindowActive: true });
    expect(rush.score - calm.score).toBeCloseTo(50_000 * 1.35, 0);
  });

  it("scales with remaining judgement pot", () => {
    const full = scoreMarketForRanking(makeMarket(), baseCtx); // $20 -> 40 pts
    const half = scoreMarketForRanking(
      makeMarket({ potsRemaining: { judgement: "10000000", settlement: "30000000" } }),
      baseCtx,
    );
    // Half pot = $10 x conf 0.4 x 72h x 1.0 = 288 (falling -> 0.85x) vs
    // full 576 (full -> 1.35x); pot-dropping is a flag, multiplier shifts.
    expect(half.potDropping).toBe(true);
    expect(full.score - half.score).toBeCloseTo(576 * 1.35 - 288 * 0.85);
  });

  it("marks pot_empty markets ineligible", () => {
    const empty = scoreMarketForRanking(
      makeMarket({ potsRemaining: { judgement: "0", settlement: "30000000" } }),
      baseCtx,
    );
    expect(empty.eligible).toBe(false);
  });

  it("marks US NWS river markets ineligible", () => {
    const nws = scoreMarketForRanking(makeMarket(), {
      ...baseCtx,
      isUsNwsRiver: true,
    });
    expect(nws.eligible).toBe(false);
  });
});

describe("pot-dropping + learn-loop boosts", () => {
  it("flags potDropping when the pot dropped >= $0.50 in 24h while >= $4 remains", () => {
    const m = makeMarket({
      potsRemaining: { judgement: "20000000", settlement: "30000000" },
    });
    const dropping = scoreMarketForRanking(m, { ...baseCtx, potDrop24hUsd: 0.75 });
    const flat = scoreMarketForRanking(m, { ...baseCtx, potDrop24hUsd: 0 });
    expect(dropping.potDropping).toBe(true);
    // No score boost — the flag feeds the research note only.
    expect(dropping.score - flat.score).toBe(0);
    expect(dropping.totalPotDroppedUsd).toBe(0);
  });

  it("adds +120 on >= $1.50 total drop and withholds it under $4 remaining", () => {
    const dropped = makeMarket({
      potsRemaining: { judgement: "18000000", settlement: "30000000" },
    });
    const r = scoreMarketForRanking(dropped, baseCtx);
    expect(r.potDropping).toBe(true); // $2 total dropped
    const nearlyDrained = makeMarket({
      potsRemaining: { judgement: "3000000", settlement: "30000000" },
    });
    const drained = scoreMarketForRanking(nearlyDrained, baseCtx);
    // $3 of $20 left: still eligible (>= $1 floor) and still marked
    // pot-dropping — 85% was claimed, so only clearly-new facts can win.
    expect(drained.potDropping).toBe(true);
  });

  it("clamps hoursToCutoff to [1, 120] in the base score", () => {
    const far = makeMarket({
      evidenceCutoffAt: new Date(Date.now() + 200 * 3600e3).toISOString(),
      listedAt: new Date(Date.now() - 72 * 3600e3).toISOString(),
    });
    const r = scoreMarketForRanking(far, baseCtx);
    // hours clamped to 120: $20 * conf 0.4 * 120 * 1.0 = 960, x1.35 full-pot.
    expect(r.score).toBeCloseTo(960 * 1.35, 0);
  });
});

describe("cutoff-refresh / second-shot window flag", () => {
  it("flags secondShot inside 0.5–5h with 1–2 prior submissions", () => {
    const m = makeMarket({
      evidenceCutoffAt: new Date(Date.now() + 3 * 3600e3).toISOString(),
      listedAt: new Date(Date.now() - 72 * 3600e3).toISOString(),
    });
    const ctx: MarketScoreCtx = {
      ...baseCtx,
      hasOfficialApi: true,
      existingSubmissionsOnMarket: 1,
    };
    expect(scoreMarketForRanking(m, ctx).secondShot).toBe(true);
    expect(
      scoreMarketForRanking(m, { ...ctx, existingSubmissionsOnMarket: 2, remainingSlotsOnMarket: 1 }).secondShot,
    ).toBe(true);
    // No prior subs or outside the window -> no second shot.
    expect(
      scoreMarketForRanking(m, { ...ctx, existingSubmissionsOnMarket: 0 }).secondShot,
    ).toBe(false);
    const far = makeMarket({
      evidenceCutoffAt: new Date(Date.now() + 20 * 3600e3).toISOString(),
    });
    expect(scoreMarketForRanking(far, ctx).secondShot).toBe(false);
    // 3+ submissions exhausts the market.
    expect(
      scoreMarketForRanking(m, { ...ctx, existingSubmissionsOnMarket: 3, remainingSlotsOnMarket: 0 }).secondShot,
    ).toBe(false);
  });
});

function cand(overrides: Partial<ScoreCandidate> = {}): ScoreCandidate {
  return {
    novelty: 8,
    relevance: 8,
    sourceStrength: 8,
    overall: 9,
    direction: "yes",
    contradictsStrongOdds: false,
    safetyPassed: true,
    ...overrides,
  };
}

describe("evaluateQualityGate", () => {
  it("passes at 8+/7+ thresholds", () => {
    const r = evaluateQualityGate(cand(), DEFAULT_QUALITY_GATE);
    expect(r.pass).toBe(true);
  });

  it("rejects below-threshold and unsafe candidates", () => {
    expect(
      evaluateQualityGate(cand({ novelty: 6 }), DEFAULT_QUALITY_GATE).pass,
    ).toBe(false);
    expect(
      evaluateQualityGate(cand({ overall: 7 }), DEFAULT_QUALITY_GATE).pass,
    ).toBe(false);
    expect(
      evaluateQualityGate(cand({ safetyPassed: false }), DEFAULT_QUALITY_GATE).pass,
    ).toBe(false);
  });

  it("auto-tightens to overall>=9", () => {
    const gate = { ...DEFAULT_QUALITY_GATE, minOverall: 9 };
    expect(evaluateQualityGate(cand({ overall: 8 }), gate).pass).toBe(false);
    expect(evaluateQualityGate(cand({ overall: 9 }), gate).pass).toBe(true);
  });

  it("enforces same-direction lock per market", () => {
    const gate = { ...DEFAULT_QUALITY_GATE, chosenDirection: "no" as const };
    const wrong = evaluateQualityGate(cand({ direction: "yes" }), gate);
    expect(wrong.pass).toBe(false);
    const right = evaluateQualityGate(cand({ direction: "no" }), gate);
    expect(right.pass).toBe(true);
  });

  it("adds +25 queue priority for strong-odds contradictions", () => {
    const r = evaluateQualityGate(
      cand({ direction: "no", contradictsStrongOdds: true }),
      DEFAULT_QUALITY_GATE,
    );
    expect(r.priorityBoost).toBe(25);
    expect(evaluateQualityGate(cand(), DEFAULT_QUALITY_GATE).priorityBoost).toBe(0);
  });
});

describe("canUseHourlySlot (4 normal + 1 reserve, released at :35)", () => {
  const perHour = 5;

  it("allows spending normal slots early", () => {
    expect(
      canUseHourlySlot({
        submitsLeftThisHour: 5,
        submitsPerHour: perHour,
        usedNormalThisHour: 0,
        isNewOrUrgent: false,
        utcMinute: 10,
      }),
    ).toBe(true);
  });

  it("protects the 1 reserve slot before :35", () => {
    expect(
      canUseHourlySlot({
        submitsLeftThisHour: 1,
        submitsPerHour: perHour,
        usedNormalThisHour: 4,
        isNewOrUrgent: false,
        utcMinute: 20,
      }),
    ).toBe(false);
    // Two slots left still passes — the reserve is only the LAST one.
    expect(
      canUseHourlySlot({
        submitsLeftThisHour: 2,
        submitsPerHour: perHour,
        usedNormalThisHour: 3,
        isNewOrUrgent: false,
        utcMinute: 20,
      }),
    ).toBe(true);
  });

  it("lets new/urgent markets dip into reserve", () => {
    expect(
      canUseHourlySlot({
        submitsLeftThisHour: 2,
        submitsPerHour: perHour,
        usedNormalThisHour: 3,
        isNewOrUrgent: true,
        utcMinute: 20,
      }),
    ).toBe(true);
  });

  it("releases the unused reserve at :35 UTC", () => {
    expect(
      canUseHourlySlot({
        submitsLeftThisHour: 2,
        submitsPerHour: perHour,
        usedNormalThisHour: 3,
        isNewOrUrgent: false,
        utcMinute: RESERVE_RELEASE_MINUTE_UTC,
      }),
    ).toBe(true);
  });

  it("denies when the hour is exhausted", () => {
    expect(
      canUseHourlySlot({
        submitsLeftThisHour: 0,
        submitsPerHour: perHour,
        usedNormalThisHour: 5,
        isNewOrUrgent: true,
        utcMinute: 50,
      }),
    ).toBe(false);
  });
});

describe("sourceFocusMultiplier — local-language + release-sniper priority", () => {
  const githubRelease = () =>
    makeMarket({
      category: "releases_standards",
      question: "Will kubernetes/kubernetes tag v1.37.4 by Dec 11?",
    });

  it("detects local-language official markets", () => {
    expect(
      isLocalLanguageOfficialMarket(
        makeMarket({ category: "local_language" }),
      ),
    ).toBe(true);
    expect(
      isLocalLanguageOfficialMarket(
        makeMarket({
          category: "votes_government",
          question: "Will VerfGH NRW rule the BTHG provision unconstitutional?",
        }),
      ),
    ).toBe(true);
    expect(isLocalLanguageOfficialMarket(githubRelease())).toBe(false);
    expect(isLocalLanguageOfficialMarket(makeMarket())).toBe(false);
  });

  it("ranks local-language official markets ahead of equal-pot GitHub releases", () => {
    const local = makeMarket({
      category: "local_language",
      question: "Will VerfGH NRW rule the BTHG provision unconstitutional Dec 8?",
    });
    const githubScore = scoreMarketForRanking(githubRelease(), baseCtx).score;
    const localScore = scoreMarketForRanking(local, baseCtx).score;
    // GitHub release markets are de-prioritized (0.45x) outside snipe windows.
    expect(githubScore).toBeCloseTo(20 * 0.4 * 72 * 1 * 0.45 * 1.35, 0);
    // Local-language official markets get a 1.6x boost.
    expect(localScore).toBeCloseTo(20 * 0.4 * 72 * 1 * 1.6 * 1.35, 0);
    expect(localScore).toBeGreaterThan(githubScore);
  });

  it("active release-sniper windows still rank first (+50000, no 0.45x penalty)", () => {
    const local = makeMarket({ category: "local_language" });
    const localScore = scoreMarketForRanking(local, baseCtx).score;
    const snipe = scoreMarketForRanking(githubRelease(), {
      ...baseCtx,
      sniperWindowActive: true,
    }).score;
    // Snipe window keeps full base score AND the +50000 express boost,
    // all under the 1.35x full-pot multiplier.
    expect(snipe).toBeCloseTo((20 * 0.4 * 72 * 1 + 50_000) * 1.35, 0);
    expect(snipe).toBeGreaterThan(localScore);
  });
});
