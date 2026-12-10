export interface MarketOdds {
  yes: number;
  no: number;
}

export interface MarketPots {
  judgement: string;
  settlement: string;
}

export interface CompetitionMarket {
  address: string;
  question: string;
  category: string;
  categoryLabel?: string;
  status: string;
  evidenceOpen: boolean;
  evidenceCutoffAt: string;
  closesAt: string;
  listedAt: string;
  marketTier?: string;
  odds: MarketOdds;
  pots: MarketPots;
  potsRemaining: MarketPots;
  dataSources: string[];
  resolutionCriteria: string;
  delphiUrl: string;
  wave?: number;
  /**
   * Settlement info once resolved. markets.json serves an OBJECT
   * `{ outcome: "yes"|"no", submissions, accepted, judgementPaid,
   * settlementPaid } | null` — never a bare "yes"/"no" string (faq.md is
   * wrong). Use parseSettledOutcome() to read it.
   */
  settled?:
    | string
    | {
        outcome?: string | null;
        submissions?: number;
        accepted?: number;
        judgementPaid?: string;
        settlementPaid?: string;
      }
    | null;
}

export type Direction = "yes" | "no";

export interface MarketScoreCtx {
  nowMs: number;
  isNewMarket: boolean;
  hasOfficialApi: boolean;
  existingAcceptedOnMarket: number;
  remainingSlotsOnMarket: number;
  /** Bounded -5..+10 calibration from settled category performance (>=3 settled). */
  categoryAdjustment?: number;
  /** +150 boost when a primary source published a newer timestamp recently. */
  sourceFreshenedRecently?: boolean;
  /** Total submissions already sent on this market (any status). */
  existingSubmissionsOnMarket?: number;
  /** A pending/held human approval already exists for this market. */
  hasPendingApproval?: boolean;
  /** Judgement pot USD dropped vs the 1–24h-ago market snapshot. */
  potDrop24hUsd?: number;
  /** Learn-loop adjustment from (sourceType,sourceLanguage) outcomes. */
  learnLoopAdjustment?: number;
  /**
   * US NWS/NWPS river markets are banned: public agency forecasts earn $0.
   * Markets matching a US NWPS gauge are ineligible — river evidence must
   * come from non-forecast official records (e.g. Pegelonline DE bulletins).
   */
  isUsNwsRiver?: boolean;
  /** Leader Spy: this market's pot dropped while a top-10 leader earned. */
  leaderSpyMarketBoost?: number;
  /** Leader Spy: other hot markets share this category. */
  leaderSpyCategoryBoost?: number;
  /** Leader Spy correlation — always research a DIFFERENT angle. */
  forcePotDropping?: boolean;
  /** Inside the Release Sniper -15m..+2h window right now. */
  sniperWindowActive?: boolean;
  /** Learn multiplier 0.7–1.5 from paid (sourceType,language) outcomes. */
  learnMultiplier?: number;
  /**
   * We already submitted on this market — apply a 0.4x score discount so
   * untouched open markets always outrank it (while still allowing a
   * genuinely different/newer official source through).
   */
  alreadySubmitted?: boolean;
  /** Follow-the-money scoring (default true): drained pots ineligible,
   *  full pots 1.35x, falling pots 0.85x + potDropping flag. */
  potPriorityEnabled?: boolean;
  /** Multi-note mode (default true): gentler 0.7x already-submitted
   *  discount while submission slots remain. */
  multiNoteEnabled?: boolean;
}

export interface MarketRanking {
  eligible: boolean;
  score: number;
  priorityTier: 1 | 2 | 3;
  isNewMarket: boolean;
  isUrgentCutoff: boolean;
  hoursToCutoff: number;
  judgementRemainingUsd: number;
  /** Pot is actively being earned — research a DIFFERENT angle/document. */
  potDropping?: boolean;
  potDrop24hUsd?: number;
  totalPotDroppedUsd?: number;
  /** 1–2 prior submissions + 0.5–5h to cutoff: second-shot same-direction window. */
  secondShot?: boolean;
  /** Contested final-3h settlement-pot sniper — judgement pot may be $0. */
  isSettlementSniper?: boolean;
}

export interface QualityGateState {
  minOverall: number;
  minNovelty: number;
  minRelevance: number;
  minSourceStrength: number;
}

export interface ScoreCandidate {
  novelty: number;
  relevance: number;
  sourceStrength: number;
  overall: number;
  direction: Direction;
  contradictsStrongOdds: boolean;
  safetyPassed: boolean;
  safetyIssues?: string[];
  verdictPrediction?: string;
  rationale?: string;
  /** Settlement Hunter: scorer's own P(market resolves YES), 0.01–0.99. */
  ourProbYes?: number;
}

export interface GateEvaluation {
  pass: boolean;
  reasons: string[];
  priorityBoost: number;
}

export interface EvidenceCandidate {
  claim: string;
  dateUtc: string;
  direction: Direction;
  sourceUrl: string;
  sourceTitle: string;
  publisher: string;
  originalQuote: string;
  englishQuote: string;
  isLocalLanguage: boolean;
  appearsInDataSources: boolean;
  appearsInMainstreamNews: boolean;
  passesPreFilter: boolean;
  preFilterReason: string;
  mathSummary: string;
  /** Recipe/fetcher family that produced this candidate (learn-loop key). */
  sourceType?: string;
  /** ISO language of the primary source document (learn-loop key). */
  sourceLanguage?: string;
  /** Post-publication update stamp (Last-Modified/dateModified, ISO UTC). */
  updatedAtUtc?: string | null;
  /** Fast extract+write path: the note was written in the SAME LLM call as
   *  the extraction — skips the second writer call entirely. */
  note?: string;
  summaryOneLine?: string;
  /** A NEW material event (threshold crossing, >=5% shift, new official
   *  alert) — exempts the 6h same-market cooldown. */
  materialDelta?: boolean;
}

export interface OfficialApiResult {
  fetcher: string;
  title: string;
  summary: string;
  sourceUrl: string;
  publisher: string;
  retrievedAtUtc: string;
  /** When the underlying source data was last updated/issued (for staleness checks). */
  sourceUpdatedAtUtc?: string;
  /** Predicted release moment (milestone due_on / cadence estimate) — drives
   *  the release-race near-expected polling window. */
  expectedReleaseUtc?: string;
  csvPath?: string;
  mathSummary?: string;
  directionHint?: Direction;
  /**
   * Fetcher result is research CONTEXT (page excerpts, coverage stats) for
   * the extraction model — not a submittable claim itself. The researcher
   * must not unshift it as a synthetic candidate.
   */
  contextOnly?: boolean;
  /** A NEW material event (threshold crossing, >=5% shift, new official
   *  alert) — emitted non-contextOnly so it clears the cooldown gates. */
  materialDelta?: boolean;
  /** Evidence taxonomy hint (e.g. "official_api") — defaults to fetcher. */
  sourceType?: string;
}

/**
 * Read the winning outcome out of `CompetitionMarket.settled` — handles the
 * real markets.json object shape, a bare "yes"/"no" string, and anything
 * else (null) WITHOUT ever stringifying an object.
 */
export function parseSettledOutcome(settled: unknown): "yes" | "no" | null {
  if (typeof settled === "string") {
    const s = settled.toLowerCase();
    return s === "yes" || s === "no" ? s : null;
  }
  if (settled && typeof settled === "object") {
    const o = (settled as { outcome?: unknown }).outcome;
    if (typeof o === "string") {
      const s = o.toLowerCase();
      return s === "yes" || s === "no" ? s : null;
    }
  }
  return null;
}
