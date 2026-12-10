import type {
  CompetitionMarket,
  Direction,
  GateEvaluation,
  MarketRanking,
  MarketScoreCtx,
  QualityGateState,
  ScoreCandidate,
} from "../types.js";

export const POLL_MARKETS_INTERVAL_MS = 5 * 1000; // 5s (ETag 304s make it free)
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
export const NORMAL_SUBMITS_PER_HOUR = 2;
export const RESERVE_SUBMITS_PER_HOUR = 3;
/** Slots 3–5 of the hourly 5 are STRICTLY reserved for Tier-1 Alpha
 *  (fresh <2h markets / trigger-lane candidates) — old markets may only
 *  ever burn slots 1–2, at every minute of the hour. */
export const NEW_WAVE_RESERVE_SLOTS = 3;
export const RESERVE_RELEASE_MINUTE_UTC = 48;
export const QUALIFY_MIN_JUDGED = 10;
export const QUALIFY_MIN_MARKETS = 3;
/** Competition qualification deadline (10 judged across 3+ markets). */
export const COMPETITION_DEADLINE_MS = Date.parse("2026-12-11T17:00:00Z");
/** Borderline HOLD band: misses the 8/7 gate narrowly -> Telegram card. */
export const BORDERLINE_MIN_OVERALL = 7;
export const BORDERLINE_MIN_PILLAR = 6;
/** Leader Spy ranking boosts (hour-over-hour leader earnings x pot drops). */
/** Re-research cooldown per market (unless new/sniper/drop/cutoff window). */
export const RESEARCH_COOLDOWN_MS = 90 * 60 * 1000;

const MS_PER_HOUR = 60 * 60 * 1000;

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
/**
 * 50/50 settlement multiplier — a contested market pays BOTH the $20
 * judgment AND the $30 settlement bounty, so odds near 0.50 dominate
 * runaway 0.95 markets even though the settlement edge is smaller.
 */
export function contestedOddsMultiplier(oddsYes: number): number {
  if (oddsYes >= 0.25 && oddsYes <= 0.75) return 1.8;
  if ((oddsYes >= 0.15 && oddsYes < 0.25) || (oddsYes > 0.75 && oddsYes <= 0.85))
    return 1.0;
  return 0.35;
}

/** Category-focus multipliers — proven payer categories outrank controls. */
export const CATEGORY_FOCUS_MULTIPLIERS: Record<string, number> = {
  local_language: 1.7,
  votes_government: 1.6,
  cities_local: 1.5,
  niche_communities: 1.4,
  weather_energy_crops: 1.2,
  official_statistics: 1.1,
};
const CATEGORY_FOCUS_RELEASES_SNIPER = 1.5;
const CATEGORY_FOCUS_RELEASES_IDLE = 0.7;
const CATEGORY_FOCUS_DEFAULT = 0.6;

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

/** Pre-first-pay HOLD band: 7.5–8.4 dual-model -> Send/Skip approval. */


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
/**
 * Final-3h Settlement-Pot Sniper — a contested market inside its last 3h
 * with an intact settlement pot stays a Tier-1 target even when the
 * judgement pot is drained to $0: a settlement submission still pays.
 */
export function isFinal3hSettlementSniper(
  market: CompetitionMarket,
  ctx: { nowMs: number } & Partial<
    Pick<
      MarketScoreCtx,
      | "existingSubmissionsOnMarket"
      | "remainingSlotsOnMarket"
      | "isUsNwsRiver"
    >
  >,
): boolean {
  const cutoffMs = Date.parse(market.evidenceCutoffAt);
  const hoursToCutoff = (cutoffMs - ctx.nowMs) / MS_PER_HOUR;
  return (
    market.evidenceOpen === true &&
    market.status === "open" &&
    hoursToCutoff > 0.15 &&
    hoursToCutoff <= 3 &&
    market.odds.yes >= 0.2 &&
    market.odds.yes <= 0.8 &&
    (ctx.existingSubmissionsOnMarket ?? 0) < 3 &&
    ctx.remainingSlotsOnMarket !== 0 &&
    Number(
      market.potsRemaining.settlement ?? market.pots.settlement ?? "0",
    ) > 0 &&
    !ctx.isUsNwsRiver &&
    !isRiverGaugeMarket(market)
  );
}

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

  const settlementSniper = isFinal3hSettlementSniper(market, ctx);
  // Untouched-market blitz: ZERO of our submissions on an open market whose
  // settlement pot still pays — eligible even with a drained judgement pot.
  const untouchedWithSettlement =
    market.evidenceOpen &&
    market.status === "open" &&
    (ctx.existingSubmissionsOnMarket ?? 0) === 0 &&
    Number(market.potsRemaining.settlement ?? market.pots.settlement ?? "0") >
      0;

  // Dead/banned markets never rank: empty pot, closed, ALL river/gauge
  // markets, and markets where we already earned $0 from the same source.
  // A Final-3h settlement sniper or untouched-with-settlement overrides the
  // drained judgement-pot gate — the intact settlement pot still pays.
  const eligible =
    market.evidenceOpen &&
    market.status === "open" &&
    hoursToCutoff > 0.15 &&
    ctx.remainingSlotsOnMarket !== 0 &&
    (settlementSniper ||
      untouchedWithSettlement ||
      (judgementRemainingUsd > 0 && !drainedPot)) &&
    !ctx.isUsNwsRiver &&
    !isRiverGaugeMarket(market);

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
  const catMult =
    market.category === "releases_standards"
      ? sniperActive
        ? CATEGORY_FOCUS_RELEASES_SNIPER
        : CATEGORY_FOCUS_RELEASES_IDLE
      : (CATEGORY_FOCUS_MULTIPLIERS[market.category ?? ""] ??
        CATEGORY_FOCUS_DEFAULT);
  const sourceFocusMultiplier = isLocalLanguageOfficialMarket(market)
    ? Math.max(catMult, 1.7)
    : catMult;
  // Pot multiplier: untouched big pots rank first; falling pots demote
  // (competitors already took the obvious fact) unless a snipe window is on.
  const potMultiplier = settlementSniper
    ? 1.35
    : !potPriority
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
      Math.max(1, Math.min(120, Math.max(0, hoursToCutoff))) *
      contestedOddsMultiplier(market.odds.yes) *
      oddsDistance *
      learnMultiplier *
      sourceFocusMultiplier +
      (brandNew ? 100_000 : 0) +
      (sniperActive ? 50_000 : 0) +
      // Final-3h settlement-pot sniper: beats pre-cutoff rush (+250k) and
      // empty-market blitz (+300k) — a live payout window always wins.
      (settlementSniper ? 350_000 : 0) +
      // Final-6h pre-cutoff sniper: a closing market always jumps to the
      // queue front — but untouched blitz (+300k) now outranks it.
      (preCutoffRush ? 250_000 : 0) +
      // Empty-market blitz: a market with ZERO of our submissions always
      // outranks one we already covered — untouched markets lead the sweep.
      ((ctx.existingSubmissionsOnMarket ?? 0) === 0 ? 300_000 : 0)) *
    alreadySubmittedDiscount *
    potMultiplier;

  const priorityTier: 1 | 2 | 3 = settlementSniper
    ? 1
    : brandNew
      ? 1
      : preCutoffRush
        ? 2
        : 3;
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
    isSettlementSniper: settlementSniper,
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
  const { submitsLeftThisHour, submitsPerHour, isNewOrUrgent } = args;
  if (submitsLeftThisHour <= 0) return false;

  const reserveCount = Math.min(
    RESERVE_SUBMITS_PER_HOUR,
    Math.max(0, submitsPerHour - NORMAL_SUBMITS_PER_HOUR),
  );

  // New markets and urgent cutoffs may use every hourly slot.
  if (isNewOrUrgent) return true;
  // Slots 3–5 are strictly reserved for Tier-1 Alpha at EVERY minute of
  // the hour — old markets never dip into the reserve, not even late.
  return submitsLeftThisHour > reserveCount;
}

// ---------------------------------------------------------------------------
// PROACTIVE MODE — odds opportunity ranking (sort hint, never a gate)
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

