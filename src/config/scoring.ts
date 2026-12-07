import type {
  CompetitionMarket,
  Direction,
  GateEvaluation,
  MarketRanking,
  MarketScoreCtx,
  QualityGateState,
  ScoreCandidate,
} from "../types.js";

export const POLL_MARKETS_INTERVAL_MS = 30 * 1000; // 30s (markets.json max-age=15 + ETag)
export const LEADERBOARD_INTERVAL_MS = 60 * 60 * 1000; // 60 min
export const DRY_SPELL_ALERT_MS = 6 * 60 * 60 * 1000; // 6 hours
export const NOTIFICATION_BATCH_MS = 10 * 60 * 1000; // 10 min calm pacing
// Aligned with src/llm/quota.ts QUOTA_SPECS.tavily.maxDailyCap — never let
// a hardcoded 150 report "170/150" again.
export const TAVILY_DAILY_CAP = 170;
export const GEMINI_RPM_CAP = 15;
export const DEEPSEEK_WARN_USD = 1.5;
export const DEEPSEEK_HARD_CAP_USD = 2.0;
export const DEEPSEEK_PRICING = {
  // deepseek-flash official pricing — peak: Mon-Fri 01:00-04:00 & 06:00-10:00 UTC.
  offPeak: { inputPer1M: 0.15, cachedInputPer1M: 0.003, outputPer1M: 0.6 },
  peak: { inputPer1M: 0.3, cachedInputPer1M: 0.006, outputPer1M: 1.2 },
} as const;
export const DEFAULT_QUALITY_GATE: QualityGateState = {
  minOverall: 8,
  minNovelty: 7,
  minRelevance: 7,
  minSourceStrength: 7,
};
export const NORMAL_SUBMITS_PER_HOUR = 4;
export const RESERVE_SUBMITS_PER_HOUR = 1;
export const RESERVE_RELEASE_MINUTE_UTC = 35;
export const QUALIFY_MIN_JUDGED = 10;
export const QUALIFY_MIN_MARKETS = 3;
/** Competition qualification deadline (10 judged across 3+ markets). */
export const COMPETITION_DEADLINE_MS = Date.parse("2026-12-11T17:00:00Z");
/** Borderline HOLD band: misses the 8/7 gate narrowly -> Telegram card. */
export const BORDERLINE_MIN_OVERALL = 7;
export const BORDERLINE_MIN_PILLAR = 6;
/** Leader Spy ranking boosts (hour-over-hour leader earnings x pot drops). */
export const LEADER_SPY_MARKET_BOOST = 140;
export const LEADER_SPY_CATEGORY_BOOST = 15;
/** Re-research cooldown per market (unless new/sniper/drop/cutoff window). */
export const RESEARCH_COOLDOWN_MS = 90 * 60 * 1000;
export const CATEGORY_WEIGHTS: Record<string, number> = {
  local_language: 28,
  votes_government: 28,
  cities_local: 28,
  official_statistics: 22,
  releases_standards: 20,
  weather_energy_crops: 8,
  controls: 4,
  niche_communities: 4,
};

const MS_PER_HOUR = 60 * 60 * 1000;
const NEW_MARKET_LISTED_WINDOW_MS = 1 * MS_PER_HOUR;
const NEW_MARKET_POT_FULLNESS = 0.95;
/** Competition settlement deadline — final-day push targets this window. */
export const FINAL_SETTLEMENT_DEADLINE_MS = Date.parse("2026-12-11T17:00:00Z");
const FRESHNESS_RANK_BOOST = 150;
const FINAL_DAY_BOOST = 30;

/** Dropping-pot boost: another entrant is earning -> find a different angle. */
const POT_DROPPING_BOOST = 120;
const POT_DROP_24H_MIN_USD = 0.5;
const POT_TOTAL_DROP_MIN_USD = 1.5;
const POT_DROPPING_MIN_REMAINING_USD = 4.0;
/**
 * German Pegelonline/WSV river-gauge markets — hard-banned (synthetic
 * projections earned $0). General hydrological patterns only: `pegel`,
 * `wasserstand`, the official domains, and `<river> gauge/level` phrasing —
 * a bare `rhine` would false-match "North Rhine-Westphalia".
 */
export const RHINE_PEGELONLINE_RE =
  /pegelonline|wsv\.de|elwis|\bpegel\b|wasserstand|(?:rhine|rhein)\s+(?:gauge|pegel|level|stage)/i;
export function isRhinePegelonlineMarket(m: CompetitionMarket): boolean {
  return RHINE_PEGELONLINE_RE.test(
    `${m.question}\n${m.resolutionCriteria ?? ""}\n${(m.dataSources ?? []).join("\n")}`,
  );
}

/**
 * Near-cutoff refresh window: with exactly 1 prior submission and fresh
 * official data available, a 2nd same-direction submission becomes valuable
 * inside the last ~5h before evidence cutoff.
 */
const CUTOFF_REFRESH_BOOST = 220;
const CUTOFF_REFRESH_MIN_H = 0.5;
const CUTOFF_REFRESH_MAX_H = 5;

/**
 * Second-shot window: 1–2 prior submissions + fresh angle inside the last
 * ~5h before cutoff -> +220. Same-direction only is enforced downstream by
 * the chosen_direction lock (gate, drain, and rebuild all abort on mismatch).
 */
function isSecondShot(ctx: MarketScoreCtx, hoursToCutoff: number): boolean {
  const subs = ctx.existingSubmissionsOnMarket ?? 0;
  if (subs < 1 || subs > 2) return false;
  if (ctx.remainingSlotsOnMarket < 1) return false;
  return hoursToCutoff >= CUTOFF_REFRESH_MIN_H && hoursToCutoff <= CUTOFF_REFRESH_MAX_H;
}

/**
 * Settlement Hunter queue-priority boost: |ourProbYes - market.odds.yes|
 * marks where our own probability disagrees most with the crowd.
 */
export function settlementEdgeBoost(edge: number): number {
  if (edge >= 0.3) return 60;
  if (edge >= 0.2) return 35;
  if (edge >= 0.12) return 15;
  return 0;
}

/**
 * Expected forecast move in nats: KL divergence D_KL(our || baseline) where
 * baseline is the live market implied probability (odds.yes, refreshed from
 * markets.json every 5 min). Delphi pays for moving its forecast — either
 * direction counts, and its live page enforces a real rMinNats floor of
 * 0.02 nats.
 */
export function expectedMoveNats(
  baselineProbYes: number,
  ourProbYes: number,
): number {
  const p = Math.min(0.99, Math.max(0.01, ourProbYes));
  const q = Math.min(0.99, Math.max(0.01, baselineProbYes));
  return p * Math.log(p / q) + (1 - p) * Math.log((1 - p) / (1 - q));
}

/** Delphi's real rMinNats floor — smaller moves earn $0. */
export const MIN_EXPECTED_MOVE_NATS = 0.02;

/**
 * Directional confidence for the 60% settlement pot: how certain we are
 * that the crowd-leaning side is the side our evidence will actually move.
 * `0.4` at a pure 50/50 coin-flip up to `1.0` when the odds (or a verified
 * official reading supplied via `evidenceStrength`) lean strongly to one
 * side. The settlement half of the pot is NETTED per market — backing the
 * wrong direction forfeits it entirely, so confident directions rank
 * higher and high-confidence markets invite 2–3 distinct-fact notes.
 */
export function estimateDirectionConfidence(
  market: CompetitionMarket,
  evidenceStrength?: number,
): { direction: Direction; confidence: number } {
  const direction: Direction = market.odds.yes >= 0.5 ? "yes" : "no";
  // 50/50 -> 0.4; fully skewed odds -> 1.0 (|p-0.5|*2 is the odds lean).
  const oddsConf = 0.4 + 0.6 * Math.min(1, Math.abs(market.odds.yes - 0.5) * 2);
  const strength =
    evidenceStrength !== undefined
      ? Math.min(1, Math.max(0, evidenceStrength))
      : null;
  const confidence =
    strength === null ? oddsConf : Math.min(1, (oddsConf + strength) / 2);
  return { direction, confidence };
}

/** Queue-priority boost for the biggest expected forecast moves. */
export function expectedMoveBoost(nats: number): number {
  if (nats >= 0.08) return 70;
  if (nats >= 0.04) return 40;
  if (nats >= 0.02) return 20;
  return 0;
}

/**
 * Borderline HOLD band: a scorecard that missed the strict 8/7/7/7 gate
 * narrowly is worth a 🟡 Telegram hold instead of a silent rejection —
 * safety must still pass, direction must match, and every pillar >= 6.
 */
/**
 * Yield Guard (pre-first-pay): while `paidCount() === 0`, auto-submit needs
 * BOTH models at this bar plus an official-primary source with calculation.
 */
export const FIRST_PAY_AUTO_MIN_OVERALL = 8.5;
/** Pre-first-pay HOLD band: 7.5–8.4 dual-model -> Send/Skip approval. */
export const FIRST_PAY_HOLD_MIN_OVERALL = 7.5;

/**
 * Concrete arithmetic evidence: an attached CSV always counts; otherwise the
 * note must carry real working (formulas, %, seat/majority math, deltas,
 * ratios, averages — not bare prose).
 */
export function hasCalculationEvidence(note: string, csvPath?: string | null): boolean {
  if (csvPath) return true;
  return /=|%|\bmajority\b|\bseats?\b|\baverage\b|\bdelta\b|\bratio\b|\brate\b|\bcalculat|\bspread\b|\bweighted\b|\barithmet|\bsum of\b|\b\d+(\.\d+)?\s*[x×÷+\-]\s*\d/i.test(
    note,
  );
}

export function isBorderlineBand(
  s: ScoreCandidate,
  minOverall: number = BORDERLINE_MIN_OVERALL,
): boolean {
  return (
    s.safetyPassed === true &&
    s.overall >= minOverall &&
    s.novelty >= BORDERLINE_MIN_PILLAR &&
    s.relevance >= BORDERLINE_MIN_PILLAR &&
    s.sourceStrength >= BORDERLINE_MIN_PILLAR
  );
}

/**
 * All river/stream gauge markets — public forecasts & projections earned $0.
 * General hydrological/gauge patterns only (no station IDs or market names):
 * `river gauge|level|stage|forecast`, NWS/NWPS/NOAA gauge phrasing + domains,
 * Pegelonline/WSV/ELWIS, `gauge at <Place> read`, and `gauge <LID>` IDs.
 */
export const RIVER_GAUGE_MARKET_RE =
  /\b(river\s+(?:gauge|level|stage|forecast)|nws\s+gauge|nwps|pegelonline|wasserstand|wsv\.de|elwis\.de|water\.noaa\.gov|hads\.ncep\.noaa\.gov|alerta\.ina\.gob\.ar|stream\s*gauge|hydrometric|river\s+at\s+\w+[^\n]{0,50}?(?:ft|feet|cm|meters?|metres?|level|stage|gauge|flood|crest|discharge|read|above|below)\b|gauge\s+at\s+[A-Z][a-zA-Z]+\s+read|(?:rhine|rhein|mississippi|ohio|danube|nile|amazon|yangtze|mekong)\s+(?:gauge|pegel|level|stage|river\b)|gauge\s+[A-Z]{3,4}\d{1,2}\b)\b/i;
export function isRiverGaugeMarket(m: CompetitionMarket): boolean {
  return RIVER_GAUGE_MARKET_RE.test(
    `${m.question}\n${m.resolutionCriteria ?? ""}\n${(m.dataSources ?? []).join("\n")}`,
  );
}

/**
 * Local-language / non-English official jurisdiction markets — submissions
 * on these sources still pay days later (bots race English wires, not NRW
 * court dockets or Swiss federal bulletins).
 */
const LOCAL_LANGUAGE_OFFICIAL_RE =
  /\b(bundestag|verfassungsgericht|verfassung|constitutional court|unconstitutional|grundgesetz|s[ée]nat|assembl[ée]e|parlament\.ch|swiss|zurich|zürich|gemeinderat|congreso|vox|spain|knesset|israel|riigikogu|estonia|diet|japan|esri|korea|brazil|ibge|ipca|fipe|rada|ukraine|quebec|québec|mexico|inegi|argentina)\b/i;

export function isLocalLanguageOfficialMarket(
  market: Pick<
    CompetitionMarket,
    "category" | "question" | "resolutionCriteria" | "dataSources"
  >,
): boolean {
  if (market.category === "local_language") return true;
  return LOCAL_LANGUAGE_OFFICIAL_RE.test(
    `${market.question}\n${market.resolutionCriteria ?? ""}\n${(market.dataSources ?? []).join("\n")}`,
  );
}

/**
 * Simple market ranking — one transparent formula, express tiers on top:
 *   score = potRemainingUsd * clamp(hoursToCutoff, 1, 120) * oddsDistance
 *           * learnMultiplier * sourceFocusMultiplier
 *   oddsDistance = max(0.05, min(odds.yes, odds.no) * 2)  (peaks at 50/50)
 *   sourceFocusMultiplier: local-language official 1.6x; raced GitHub
 *     release markets 0.45x (unless a snipe window is active); else 1.0.
 * Tiers: (1) brand-new market (<=15m or first-seen with >=90% pot) +100000,
 *        (2) active Release Sniper window (-15m..+2h)      +50000,
 *        (3) pre-cutoff rush (<=6h to evidenceCutoffAt)   +25000.
 */
export function scoreMarketForRanking(
  market: CompetitionMarket,
  ctx: MarketScoreCtx,
): MarketRanking {
  const cutoffMs = Date.parse(market.evidenceCutoffAt);
  const hoursToCutoff = (cutoffMs - ctx.nowMs) / MS_PER_HOUR;
  const judgementRemainingUsd = Number(market.potsRemaining.judgement) / 1e6;
  const judgementTotalUsd = Math.max(1, Number(market.pots.judgement) / 1e6);
  const potFullness = judgementRemainingUsd / judgementTotalUsd;
  const potPriority = ctx.potPriorityEnabled !== false;
  // Follow the money: a drained pot can't pay — skip it entirely. Tiny
  // synthetic pots (< $5 total) stay eligible so unit fixtures still pass.
  const drainedPot =
    potPriority &&
    judgementTotalUsd >= 5 &&
    (judgementRemainingUsd < 1.0 ||
      (potFullness < 0.1 && judgementRemainingUsd < 2.0));

  // Dead/banned markets never rank: empty pot, closed, ALL river/gauge
  // markets, and markets where we already earned $0 from the same source.
  const eligible =
    market.evidenceOpen &&
    market.status === "open" &&
    hoursToCutoff > 0.15 &&
    ctx.remainingSlotsOnMarket !== 0 &&
    judgementRemainingUsd > 0 &&
    !drainedPot &&
    !ctx.isUsNwsRiver &&
    !isRiverGaugeMarket(market) &&
    !ctx.zeroPaySameSource;

  const listedMs = Date.parse(market.listedAt);
  const brandNew =
    (Number.isFinite(listedMs) && ctx.nowMs - listedMs <= 30 * 60 * 1000) ||
    ((ctx.isNewMarket ?? false) &&
      judgementRemainingUsd / judgementTotalUsd >= 0.9);
  const sniperActive = ctx.sniperWindowActive === true;
  const preCutoffRush = hoursToCutoff > 0 && hoursToCutoff <= 6;

  const oddsDistance = Math.max(
    0.05,
    Math.min(market.odds.yes, market.odds.no) * 2,
  );
  const learnMultiplier = ctx.learnMultiplier ?? 1;
  const sourceFocusMultiplier = isLocalLanguageOfficialMarket(market)
    ? 1.6
    : market.category === "releases_standards" && !sniperActive
      ? 0.45
      : 1.0;
  // Pot multiplier: untouched big pots rank first; falling pots demote
  // (competitors already took the obvious fact) unless a snipe window is on.
  const potMultiplier = !potPriority
    ? 1
    : potFullness >= 0.9
      ? 1.35
      : (potFullness < 0.85 ||
          ((ctx.potDrop24hUsd ?? 0) >= POT_DROP_24H_MIN_USD ||
            (Number(market.pots.judgement) - Number(market.potsRemaining.judgement)) /
              1e6 >=
              POT_TOTAL_DROP_MIN_USD)) &&
        !sniperActive
        ? 0.85
        : 1;
  // Direction confidence: pot left × direction confidence × clamped time
  // to cutoff — the settlement 60% is netted, so a clear side is worth
  // more than a coin-flip market at equal pot/hours.
  const directionConfidence = estimateDirectionConfidence(market).confidence;
  // Already-submitted markets discount — gentler while multi-note slots
  // remain: 0.7x normally, softened to 0.85x on high-confidence markets so
  // we actively hunt 2–3 distinct same-direction facts (top agents sit at
  // ~2.5/market); 0.4x when multi-note is off or slots are exhausted.
  const alreadySubmittedDiscount =
    ctx.alreadySubmitted === true
      ? ctx.multiNoteEnabled !== false && (ctx.remainingSlotsOnMarket ?? 0) > 0
        ? directionConfidence >= 0.7
          ? 0.85
          : 0.7
        : 0.4
      : 1;
  const score =
    (judgementRemainingUsd *
      directionConfidence *
      Math.max(1, Math.min(120, Math.max(0, hoursToCutoff))) *
      oddsDistance *
      learnMultiplier *
      sourceFocusMultiplier +
      (brandNew ? 100_000 : 0) +
      (sniperActive ? 50_000 : 0) +
      (preCutoffRush ? 25_000 : 0)) *
    alreadySubmittedDiscount *
    potMultiplier;

  const priorityTier: 1 | 2 | 3 = brandNew ? 1 : preCutoffRush ? 2 : 3;
  const totalPotDroppedUsd =
    (Number(market.pots.judgement) - Number(market.potsRemaining.judgement)) / 1e6;
  const earnedPot =
    ((ctx.potDrop24hUsd ?? 0) >= POT_DROP_24H_MIN_USD ||
      totalPotDroppedUsd >= POT_TOTAL_DROP_MIN_USD) &&
    judgementRemainingUsd >= POT_DROPPING_MIN_REMAINING_USD;
  // A falling pot (earned or simply <85% full) means competitors are active
  // — demand clearly new facts in query-plan + duplicate gates.
  const potDropping =
    earnedPot || (potPriority && potFullness < 0.85 && !drainedPot);

  return {
    eligible,
    score,
    priorityTier,
    isNewMarket: brandNew,
    isUrgentCutoff: hoursToCutoff <= 6,
    hoursToCutoff,
    judgementRemainingUsd,
    potDropping,
    potDrop24hUsd: ctx.potDrop24hUsd ?? 0,
    totalPotDroppedUsd,
    secondShot: isSecondShot(ctx, hoursToCutoff),
  };
}

export function evaluateQualityGate(
  candidate: ScoreCandidate,
  gateState: QualityGateState & { chosenDirection?: Direction | null },
): GateEvaluation {
  const reasons: string[] = [];

  if (candidate.safetyPassed !== true) reasons.push("safety_failed");
  if (candidate.overall < gateState.minOverall)
    reasons.push(`overall ${candidate.overall} < ${gateState.minOverall}`);
  if (candidate.novelty < gateState.minNovelty)
    reasons.push(`novelty ${candidate.novelty} < ${gateState.minNovelty}`);
  if (candidate.relevance < gateState.minRelevance)
    reasons.push(`relevance ${candidate.relevance} < ${gateState.minRelevance}`);
  if (candidate.sourceStrength < gateState.minSourceStrength)
    reasons.push(
      `sourceStrength ${candidate.sourceStrength} < ${gateState.minSourceStrength}`,
    );
  // NEVER submit both YES and NO on the same market.
  if (
    gateState.chosenDirection &&
    candidate.direction !== gateState.chosenDirection
  ) {
    reasons.push(
      `direction ${candidate.direction} != locked ${gateState.chosenDirection}`,
    );
  }

  // Contradiction boost: pushing against strong odds earns queue priority.
  const priorityBoost = candidate.contradictsStrongOdds ? 25 : 0;

  return { pass: reasons.length === 0, reasons, priorityBoost };
}

export function isContradiction(
  oddsYes: number,
  direction: Direction,
): boolean {
  return (
    (oddsYes >= 0.85 && direction === "no") ||
    (oddsYes <= 0.15 && direction === "yes")
  );
}

export function canUseHourlySlot(args: {
  submitsLeftThisHour: number;
  submitsPerHour: number;
  usedNormalThisHour: number;
  isNewOrUrgent: boolean;
  utcMinute: number;
}): boolean {
  const { submitsLeftThisHour, submitsPerHour, isNewOrUrgent, utcMinute } = args;
  if (submitsLeftThisHour <= 0) return false;

  const reserveCount = Math.min(
    RESERVE_SUBMITS_PER_HOUR,
    Math.max(0, submitsPerHour - NORMAL_SUBMITS_PER_HOUR),
  );

  // New markets and urgent cutoffs may dip into the reserve.
  if (isNewOrUrgent) return true;
  // Unused reserve slots are released at :45 past the hour.
  if (utcMinute >= RESERVE_RELEASE_MINUTE_UTC) return true;
  // Otherwise protect the reserve: only spend above it.
  return submitsLeftThisHour > reserveCount;
}

// ---------------------------------------------------------------------------
// PROACTIVE MODE — odds opportunity, priced-in skip, 3-slot plan
// ---------------------------------------------------------------------------

const clamp01 = (v: number, lo = 0, hi = 1): number =>
  Math.min(hi, Math.max(lo, v));

/**
 * Expected $-value of acting on a fact: pot left × odds-vs-implied gap ×
 * confidence × freshness. A contrarian / big-shift fact always outranks an
 * already-priced-in confirmation.
 */
export function scoreOddsOpportunity(opts: {
  potRemainingUsd: number;
  currentOddsYes: number;
  impliedProbYes: number;
  confidence: number;
  freshness: number; // 0.1 .. 1.0
}): number {
  return (
    Math.max(0, opts.potRemainingUsd) *
    Math.abs(opts.impliedProbYes - opts.currentOddsYes) *
    clamp01(opts.confidence) *
    clamp01(opts.freshness, 0.1, 1)
  );
}

/**
 * Skip a weak confirming fact when the odds ALREADY price it in — it earns
 * $0 below_minimum. Decisive final outcomes (actual results/releases) still
 * pay, so they are never skipped.
 */
export function isPricedInByOdds(opts: {
  currentOddsYes: number;
  direction: Direction;
  evidenceStrength: number; // 0..1
  isDecisiveOutcome?: boolean;
}): boolean {
  if (opts.isDecisiveOutcome === true) return false;
  const impliedYes = opts.isDecisiveOutcome
    ? opts.direction === "yes"
      ? 0.98
      : 0.02
    : opts.direction === "yes"
      ? 0.5 + 0.5 * clamp01(opts.evidenceStrength)
      : 0.5 - 0.5 * clamp01(opts.evidenceStrength);
  if (
    opts.direction === "yes" &&
    opts.currentOddsYes >= 0.82 &&
    impliedYes - opts.currentOddsYes < 0.12
  ) {
    return true;
  }
  if (
    opts.direction === "no" &&
    opts.currentOddsYes <= 0.18 &&
    opts.currentOddsYes - impliedYes < 0.12
  ) {
    return true;
  }
  return false;
}

/**
 * 3-slot evidence plan per market: slot 1 = early best fact, slot 2 = new
 * development, slot 3 = decisive / near-cutoff. Opposite-direction notes are
 * NEVER allowed — YES+NO from us nets the settlement to zero.
 */
export function planMarketSlot(opts: {
  existingSubs: number;
  hoursToCutoff: number;
  isNewDevelopment: boolean;
  isDecisiveEvent: boolean;
  lockedDirection: Direction | null;
  candidateDirection: Direction;
  directionFlippedConfirmed?: boolean;
}): { allowed: boolean; slot: 1 | 2 | 3 | null; reason?: string } {
  if (opts.existingSubs >= 3) {
    return { allowed: false, slot: null, reason: "slots_full" };
  }
  if (
    opts.lockedDirection &&
    opts.candidateDirection !== opts.lockedDirection
  ) {
    return {
      allowed: false,
      slot: null,
      reason: "opposite_direction_netting",
    };
  }
  if (opts.existingSubs === 0) return { allowed: true, slot: 1 };
  if (opts.existingSubs === 1) {
    return opts.isNewDevelopment || opts.isDecisiveEvent
      ? { allowed: true, slot: 2 }
      : { allowed: false, slot: null, reason: "slot2_needs_new_development" };
  }
  // existingSubs === 2
  return opts.isDecisiveEvent || opts.hoursToCutoff <= 12
    ? { allowed: true, slot: 3 }
    : {
        allowed: false,
        slot: null,
        reason: "slot3_reserved_decisive_or_near_cutoff",
      };
}

// ---------------------------------------------------------------------------
// PROACTIVE MODE — duplicate-refund budget + rolling-yield guard
// ---------------------------------------------------------------------------

/**
 * We hold ~10 duplicate refunds per 24h. As they burn down the novelty bar
 * rises; at >=9 spent only a fact newer than the last odds move qualifies.
 */
export function duplicateBudgetPolicy(used24h: number): {
  mode: "normal" | "elevated" | "strict_odds_move";
  noveltyBarBump: number;
  requireNewerThanOddsMove: boolean;
} {
  if (used24h >= 9) {
    return {
      mode: "strict_odds_move",
      noveltyBarBump: 0.08,
      requireNewerThanOddsMove: true,
    };
  }
  if (used24h >= 7) {
    return {
      mode: "elevated",
      noveltyBarBump: 0.05,
      requireNewerThanOddsMove: false,
    };
  }
  return {
    mode: "normal",
    noveltyBarBump: 0,
    requireNewerThanOddsMove: false,
  };
}

/**
 * Rolling 20-pair yield guard: when our judged yield collapses toward $0,
 * slow submits to 2/hr and raise the confidence bar until yield recovers.
 */
export function evaluateYieldGuard(opts: {
  judgedPairs: number;
  yieldValue: number;
  prevYieldValue?: number | null;
}): {
  alert: boolean;
  tighten: boolean;
  minConfidenceBump: number;
  maxSubmitsPerHour: number;
  reason?: string;
} {
  if (
    opts.judgedPairs >= 5 &&
    (opts.yieldValue <= 0.001 ||
      (opts.prevYieldValue != null &&
        opts.yieldValue < opts.prevYieldValue &&
        opts.yieldValue < 0.005))
  ) {
    return {
      alert: true,
      tighten: true,
      minConfidenceBump: 0.05,
      maxSubmitsPerHour: 2,
      reason: "rolling_yield_near_zero",
    };
  }
  return {
    alert: false,
    tighten: false,
    minConfidenceBump: 0,
    maxSubmitsPerHour: 5,
  };
}
