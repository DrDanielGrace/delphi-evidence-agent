import type { CompetitionMarket, Direction } from "../types.js";
import type { DelphiDb } from "../db/sqlite.js";
import type { ProviderRouter, QuotaMode } from "../llm/providerRouter.js";
import { CheckerUnavailableError } from "../llm/providerRouter.js";
import {
  isAllowedEvidenceDomain,
  isOfficialPrimaryDomain,
} from "../sources/search.js";
import { extractTargetInstants } from "../sources/apiHelpers.js";
import {
  failsNoteIntegrityCheck,
  isNearDuplicateText,
} from "../utils/sanitize.js";
import { isPrecisionMode } from "./qualifyMode.js";
import {
  parseSemver,
  versionMatchesTarget,
  FULL_VERSION_TOKEN_RE,
  matchSoftwareRelease,
} from "../sources/recipes/softwareReleases.js";
import { createHash } from "node:crypto";

// ---------------------------------------------------------------------------
// Fact Checks — the ONLY submit gate. Deterministic/factual binary checks
// replace all AI 1–10 scoring, second opinions, and 8.5/8.0 gates. A
// candidate submits only when ALL pass; failures land in `failed`.
// `contrarian` is a priority hint (NOT a gate) — contrarian facts sort
// first in the submit queue, confirming facts still submit.
// ---------------------------------------------------------------------------

export type FactCheckName =
  | "publishedAfterMarketOpened"
  | "isOfficialPrimarySource"
  | "hitsResolutionCriteria"
  | "matchesExactSubject"
  | "noAbsenceAsProof"
  | "releaseMarketProof"
  | "notAlreadyKnown"
  | "passesMinimumValue"
  | "sameDirectionOnly"
  | "notProjectionOrOwnMath"
  | "matchesTargetStatPeriod"
  | "notNonEvent"
  | "noteIntegrity"
  | "sameMarketCooldown"
  | "notExtremeOddsConfirming"
  | "directionalSignal"
  | "sourceSupportsFact"
  | "checkerUnavailable";

/**
 * ONE consolidated checker response — the single LLM call per note that
 * evaluates all four gate dimensions at once (gemini_lite > deepseek).
 */
export interface ConsolidatedCheckResult {
  /** HARD fabrication check — the cited source must actually state the fact. */
  source_supports_fact?: boolean;
  exact_entity_match?: boolean;
  matches_exact_subject?: boolean;
  exact_event_match?: boolean;
  matches_resolution_criteria?: number;
  adds_new_fact?: boolean;
  likely_duplicate?: boolean;
  adds_material_value?: boolean;
  expected_verdict?: string;
  confidence?: number;
  reason?: string;
}

/**
 * Strict Gemini responseSchema for the consolidated checker — pins the
 * output to exactly these 10 fields so malformed/empty payloads can't
 * slip through generation. Forwarded via checkGateJson's responseSchema.
 */
export const CONSOLIDATED_CHECK_SCHEMA: Record<string, unknown> = {
  type: "OBJECT",
  properties: {
    source_supports_fact: { type: "BOOLEAN" },
    exact_entity_match: { type: "BOOLEAN" },
    exact_event_match: { type: "BOOLEAN" },
    matches_resolution_criteria: { type: "NUMBER" },
    adds_new_fact: { type: "BOOLEAN" },
    likely_duplicate: { type: "BOOLEAN" },
    adds_material_value: { type: "BOOLEAN" },
    expected_verdict: { type: "STRING" },
    confidence: { type: "NUMBER" },
    reason: { type: "STRING" },
  },
  required: [
    "source_supports_fact",
    "exact_entity_match",
    "exact_event_match",
    "matches_resolution_criteria",
    "adds_new_fact",
    "likely_duplicate",
    "adds_material_value",
    "expected_verdict",
    "confidence",
    "reason",
  ],
};

export interface FactCheckCandidate {
  claim?: string | null;
  dateUtc?: string | null;
  direction?: Direction | null;
  sourceUrl?: string | null;
  sourceType?: string | null;
  /** ISO language of the cited source — local-language primary sources are
   *  exempt from the 12h English-mainstream freshness gate. */
  sourceLanguage?: string | null;
  note?: string | null;
  /**
   * Post-publication update timestamp on the source page (Last-Modified /
   * dateModified / explicit status-update date). An old page UPDATED inside
   * the window is fresh evidence.
   */
  updatedAtUtc?: string | null;
  /** Fetched page text (or official-API summary) behind sourceUrl — fed to
   *  the checker so source_supports_fact can catch fabricated quotes/data. */
  sourceExcerpt?: string | null;
  /** True when the evidence is a NEW material event (threshold crossing,
   *  >=5% shift, new official alert) — exempts the 6h same-market cooldown. */
  materialDelta?: boolean;
}

export interface FactCheckDeps {
  db?: DelphiDb;
  router?: ProviderRouter;
  /**
   * Injectable binary criteria matcher — returns 0..1 confidence that the
   * fact directly bears on the market's exact resolution criteria. Cached
   * in fact_check_cache. Pass in tests; production wires router decisions.
   */
  matchCriteria?: (input: {
    market: CompetitionMarket;
    candidate: FactCheckCandidate;
  }) => Promise<number | null>;
  /** Injectable mainstream-English-headline fetch (Google News RSS). */
  mainstreamHeadlines?: (market: CompetitionMarket) => Promise<string[]>;
  /** Injectable clock for deterministic raced-feed testing. */
  nowMs?: number;
  /** Quota mode forwarded to router calls (sniper passes use reserves). */
  mode?: QuotaMode;
  /**
   * Qualification safety net: relaxes ONLY the external yield gates —
   * raced-feed staleness and external novelty (dataSources/mainstream
   * overlap). Every safety/accuracy check still runs, including the
   * own-submission near-duplicate guard.
   */
  qualifyMode?: boolean;
  /**
   * Precision mode (qualified miner): raises every LLM gate threshold.
   * Derived from db.qualificationCounts() when not passed explicitly.
   */
  precisionMode?: boolean;
  /** Server-side/public notes already submitted on this market (dup gate). */
  knownMarketNotes?: string[];
  /** Our submission count on this market — explicit 0 marks an untouched
   *  market (lowered first-submission bars); undefined derives from db. */
  ownSubmissionsOnMarket?: number;
  /** Fetched dataSource snippets for the duplicate/novelty gate. */
  dataSourcesSnippets?: string;
  /**
   * Injectable exact-subject LLM gate (production: router.checkGateJson
   * — the strict gemini_lite > deepseek chain, NEVER SubQ).
   */
  checkExactSubject?: (input: {
    market: CompetitionMarket;
    candidate: FactCheckCandidate;
  }) => Promise<{
    exact_entity_match?: boolean;
    exact_event_match?: boolean;
    confidence?: number;
    reason?: string;
  } | null>;
  /** Injectable minimum-value LLM gate. */
  checkMinimumValue?: (input: {
    market: CompetitionMarket;
    candidate: FactCheckCandidate;
  }) => Promise<{
    adds_material_value?: boolean;
    expected_verdict?: string;
    confidence?: number;
    reason?: string;
  } | null>;
  /** Injectable duplicate/novelty LLM gate. */
  checkDuplicate?: (input: {
    market: CompetitionMarket;
    candidate: FactCheckCandidate;
    knownNotes: string[];
    potAlreadyDropped: boolean;
  }) => Promise<{
    adds_new_fact?: boolean;
    likely_duplicate?: boolean;
    confidence?: number;
    reason?: string;
  } | null>;
  /**
   * Provider that wrote this note. When it is "deepseek" AND the checker
   * also resolved to "deepseek" (Gemini out), the self-check rule raises
   * every numeric threshold to 0.90 and requires all boolean fields true.
   */
  writerProvider?: string;
  /**
   * Restrict the consolidated checker to ONE provider (pre-submit rebuilds
   * must re-check with the SAME checker that passed — never a second model).
   */
  onlyCheckerProvider?: "gemini_lite" | "deepseek";
  /** Internal: memoized result of the single consolidated checker call. */
  consolidatedCheck?: {
    fetched: boolean;
    unavailable: boolean;
    provider: string | null;
    result: ConsolidatedCheckResult | null;
    /** First gate-0 reason from the checker (stored on FactCheckResult). */
    checkerReason?: string;
  };
}

export interface FactCheckResult {
  pass: boolean;
  failed: FactCheckName[];
  /** Priority hint: fact argues AGAINST the crowd (>+100 queue boost). */
  contrarian: boolean;
  direction: Direction;
  /** Both checkers (Gemini + DeepSeek) unavailable — defer, never submit. */
  checkerUnavailable?: boolean;
  /** Which provider answered the consolidated check ("gemini_lite"|"deepseek"). */
  checkerProvider?: string;
  /** Checker/stop reason preserved on candidates.rationale for self-report. */
  checkerReason?: string;
}

/**
 * Synthetic projections & public-forecast restatements earn $0 — anything
 * built from already-public gauge/weather/forecast time-series (or our own
 * extrapolation math) is not a newly published primary fact.
 */
export const PROJECTION_RE =
  /nwps|national water prediction|\brfc\b|river forecast|interpolat|forecast stage|projected stage|model ensemble|open-?meteo|linear extrapolat|extrapolat|pegelonline|wsv\.de|elwis|wasserstand|\bgauge\b|\briver\b|stage (?:forecast|level)|forecast points|ensemble forecast|trend extrapolat|our (?:own )?project|swpc\.noaa\.gov\/.*forecast|3-day-geomag-forecast|api\.open-meteo\.com|public forecast/i;

/** River/gauge market ban — mirrors the scorer's market-level ban. */
export { isRiverGaugeMarket } from "../config/scoring.js";
import { isRiverGaugeMarket } from "../config/scoring.js";

/** Forecast-only weather/river sources — banned for every market, always. */
const BANNED_FORECAST_SOURCE_RE =
  /open-meteo\.com|water\.noaa\.gov|nwps|pegelonline|wsv\.de|elwis\.de/i;

/** Official transmission-system-operator / grid-data domains — real
 *  operator-published demand series ARE primary evidence (unlike the
 *  public weather-forecast restatements that earned $0). */
const OFFICIAL_GRID_OPERATOR_RE =
  /(?:^|\.)(?:data\.elexon\.co\.uk|bmrs\.elexon\.co\.uk|elexon\.co\.uk|apidatos\.ree\.es|esios\.ree\.es|ree\.es|oasis\.caiso\.com|caiso\.com|eia\.gov|entsoe\.eu|rte-france\.com|netztransparenz\.de|fingrid\.fi|svk\.se|energinet\.dk|aemo\.com\.au|ercot\.com|pjm\.com|nyiso\.com|iso-ne\.com|misoenergy\.org)$/i;

/** Is this URL an official grid/system operator data source? */
export function isOfficialGridOperatorSource(
  url: string | null | undefined,
): boolean {
  if (!url) return false;
  let host: string;
  try {
    host = new URL(url).hostname;
  } catch {
    host = url;
  }
  return OFFICIAL_GRID_OPERATOR_RE.test(host.replace(/^www\./, "").toLowerCase());
}

/** Official target-date weather-forecast domains — NOAA/NWS
 *  (forecast.weather.gov, api.weather.gov) and JMA (jma.go.jp) publish the
 *  settlement source's OWN forecast for the target instant: primary
 *  evidence, not a public-forecast restatement. Deliberately NOT
 *  water.noaa.gov / nwps / swpc.noaa.gov / open-meteo.com. */
const OFFICIAL_WEATHER_FORECAST_RE =
  /(?:^|\.)(?:forecast\.weather\.gov|api\.weather\.gov|weather\.gov|jma\.go\.jp)$/i;

export function isOfficialWeatherForecastSource(
  url: string | null | undefined,
): boolean {
  if (!url) return false;
  let host: string;
  try {
    host = new URL(url).hostname;
  } catch {
    host = url;
  }
  return OFFICIAL_WEATHER_FORECAST_RE.test(
    host.replace(/^www\./, "").toLowerCase(),
  );
}

/**
 * Check 6 — reject public forecast restatements, river/gauge submissions,
 * and our own projection/extrapolation math built on old public data.
 * Official TSO/grid-operator data is explicitly ALLOWED: real operator
 * readings and day-ahead operator schedules are newly published primary
 * facts, not restated public weather models.
 */
export function failsProjectionCheck(
  market: CompetitionMarket,
  candidate: FactCheckCandidate,
): boolean {
  // River/gauge markets and forecast-only sources are banned, always.
  if (
    isRiverGaugeMarket(market) ||
    BANNED_FORECAST_SOURCE_RE.test(candidate.sourceUrl ?? "")
  ) {
    return true;
  }
  // Official grid/system-operator data is primary evidence — allowed.
  if (isOfficialGridOperatorSource(candidate.sourceUrl)) return false;
  // Official NWS/JMA target-date weather forecasts are the settlement
  // source's own forecast — allowed (open-meteo/swpc/river-gauge sources
  // already returned true above and can never reach this line, and a
  // banned forecast engine mentioned in the note text can never bypass).
  if (
    isOfficialWeatherForecastSource(candidate.sourceUrl) &&
    !/open-?meteo|swpc\.noaa\.gov|3-day-geomag-forecast/i.test(
      `${candidate.note ?? ""}\n${candidate.claim ?? ""}`,
    )
  ) {
    return false;
  }
  const blob = [
    candidate.claim ?? "",
    candidate.note ?? "",
    candidate.sourceUrl ?? "",
    candidate.sourceType ?? "",
    market.question,
    market.resolutionCriteria ?? "",
  ].join("\n");
  return PROJECTION_RE.test(blob);
}

const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;
const CLOCK_TIME_RE = /T|\b\d{1,2}:\d{2}\b/;

/**
 * Shared date parser. Full timestamps (`T` or clock `HH:MM`) parse normally.
 * A bare `YYYY-MM-DD` represents the UTC calendar DAY [00:00Z, 23:59:59.999Z],
 * so it parses to end-of-day UTC — a date-only article stamped with today's
 * date is "as fresh as this day gets", not "published at midnight". When
 * `nowMs` is passed (age calculations) the end-of-day is capped at `nowMs`
 * so today's date gives `ageMs = 0` and yesterday measures from 23:59:59.999Z.
 */
export function parseDateUtcEndOfDayMs(
  raw: string | null | undefined,
  nowMs?: number,
): number {
  const s = (raw ?? "").trim();
  if (!s) return Number.NaN;
  if (CLOCK_TIME_RE.test(s)) return Date.parse(s);
  if (DATE_ONLY_RE.test(s)) {
    const endOfDayMs = Date.parse(`${s}T23:59:59.999Z`);
    if (!Number.isFinite(endOfDayMs)) return Number.NaN;
    return nowMs !== undefined ? Math.min(endOfDayMs, nowMs) : endOfDayMs;
  }
  return Date.parse(s);
}

/**
 * Check 1 — candidate dateUtc is a valid date after market open AND at or
 * before the evidence cutoff. On brand-new markets (<12h since listing),
 * allow a 48h pre-listing grace window so today's/yesterday's official race
 * entries, team sheets, and local-language reports aren't killed before
 * Gemini sees them.
 */
export const NEW_MARKET_LISTING_AGE_MS = 12 * 3600_000;
export const NEW_MARKET_PRELIST_GRACE_MS = 48 * 3600_000;

export function publishedAfterMarketOpened(
  market: CompetitionMarket,
  candidate: FactCheckCandidate,
  nowMs = Date.now(),
): boolean {
  const listedMs = Date.parse(market.listedAt);
  const cutoffMs = Date.parse(market.evidenceCutoffAt);
  if (!Number.isFinite(listedMs)) return false;
  const ageMs = nowMs - listedMs;
  const effectiveOpenMs =
    ageMs >= 0 && ageMs < NEW_MARKET_LISTING_AGE_MS
      ? listedMs - NEW_MARKET_PRELIST_GRACE_MS
      : listedMs;
  const inWindow = (raw: string | null | undefined): boolean => {
    const s = (raw ?? "").trim();
    const ms = parseDateUtcEndOfDayMs(s);
    if (!Number.isFinite(ms) || ms <= effectiveOpenMs) return false;
    if (!Number.isFinite(cutoffMs)) return true;
    // Date-only strings represent the UTC calendar day [00:00Z, 23:59:59.999Z]:
    // allow same-day before cutoff (startOfDay <= cutoffMs), block next-day.
    if (!CLOCK_TIME_RE.test(s) && DATE_ONLY_RE.test(s)) {
      return Date.parse(`${s}T00:00:00.000Z`) <= cutoffMs;
    }
    return ms <= cutoffMs;
  };
  if (inWindow(candidate.dateUtc)) return true;
  // Updated-old-page rule: a page published before listing but UPDATED
  // inside the window (Last-Modified / dateModified / dated status update)
  // is fresh evidence. Truly stale pages still fail.
  if (inWindow(candidate.updatedAtUtc)) return true;
  return false;
}

// ---------------------------------------------------------------------------
// Check 7 — exact stat period. Statistical-release markets ask for a figure
// covering ONE observation window ("for Oct 2026", "Nov 2026 IPCA", "Q3 2026
// GDP"). A candidate whose latest reading is a different/older period is not
// the fact the market needs — it earns $0 as stale context.
// ---------------------------------------------------------------------------

const STAT_MARKET_RE =
  /\b(ipca|ipc-?fipe|cpi|gdp|inflation|unemployment|payroll|ppi|retail sales|industrial production|trade balance|consumer price)\b/i;

const MONTH_FULL: Record<string, number> = {
  january: 1, february: 2, march: 3, april: 4, may: 5, june: 6,
  july: 7, august: 8, september: 9, october: 10, november: 11, december: 12,
};
const MONTH_ABBR: Record<string, number> = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
  jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12,
};
const MONTH_RE_SRC =
  "(january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sep|sept|oct|nov|dec)";

function monthNum(tok: string): number | undefined {
  const t = tok.toLowerCase();
  return MONTH_FULL[t] ?? MONTH_ABBR[t];
}

export interface StatPeriod {
  year: number;
  month?: number;
  quarter?: number;
  label: string;
}

/** Extract the market's target observation period (NOT the release date). */
export function extractTargetStatPeriod(
  market: Pick<CompetitionMarket, "question" | "resolutionCriteria">,
): StatPeriod | null {
  if (!STAT_MARKET_RE.test(`${market.question} ${market.resolutionCriteria}`)) {
    return null;
  }
  const q = market.question;
  // Quarter expressed as "Q3 2026" or a quarter month-range "Jul-Sep 2026".
  const qq = /\bq([1-4])\b[\s,]*(\d{4})/i.exec(q);
  if (qq) {
    return { year: Number(qq[2]), quarter: Number(qq[1]), label: `${qq[2]}-Q${qq[1]}` };
  }
  const range =
    /\b(jan|apr|jul|oct)[a-z]*\s*[-–]\s*(mar|jun|sep|dec)[a-z]*\s+(\d{4})/i.exec(q);
  if (range) {
    const qtr = { jan: 1, apr: 2, jul: 3, oct: 4 }[range[1].toLowerCase()]!;
    return { year: Number(range[3]), quarter: qtr, label: `${range[3]}-Q${qtr}` };
  }
  // Prefer a month explicitly marked as the observation period
  // ("for Oct 2026", "in November 2026") over any bare month mention.
  const marked = new RegExp(
    `(?:for|of|in|covering|during)\\s+${MONTH_RE_SRC}\\s*,?\\s*(\\d{4})`,
    "i",
  ).exec(q);
  const plain = new RegExp(`\\b${MONTH_RE_SRC}\\s*,?\\s*(\\d{4})`, "i").exec(q);
  const hit = marked ?? plain;
  if (hit) {
    const month = monthNum(hit[1]);
    if (month) {
      return { year: Number(hit[2]), month, label: `${hit[2]}-${String(month).padStart(2, "0")}` };
    }
  }
  return null;
}

/** All month/year mentions in a blob — "Oct 2026", "November 2026", "Jun-26", "2026-10". */
function monthYearMentions(text: string): { year: number; month: number }[] {
  const out: { year: number; month: number }[] = [];
  for (const m of text.matchAll(
    new RegExp(`\\b${MONTH_RE_SRC}\\s*,?\\s*(\\d{4})`, "gi"),
  )) {
    const mo = monthNum(m[1]);
    if (mo) out.push({ year: Number(m[2]), month: mo });
  }
  for (const m of text.matchAll(
    new RegExp(`\\b${MONTH_RE_SRC}\\s*[-–]\\s*(\\d{2})\\b`, "gi"),
  )) {
    const mo = monthNum(m[1]);
    if (mo) out.push({ year: 2000 + Number(m[2]), month: mo });
  }
  for (const m of text.matchAll(/\b(\d{4})-(\d{2})\b/g)) {
    const mo = Number(m[2]);
    if (mo >= 1 && mo <= 12) out.push({ year: Number(m[1]), month: mo });
  }
  return out;
}

const QUARTER_WORDS: Record<string, number> = {
  first: 1, second: 2, third: 3, fourth: 4,
};

function quarterMentions(text: string): { year: number; quarter: number }[] {
  const out: { year: number; quarter: number }[] = [];
  for (const m of text.matchAll(/\bq([1-4])\b[\s,]*(\d{4})/gi)) {
    out.push({ year: Number(m[2]), quarter: Number(m[1]) });
  }
  for (const m of text.matchAll(
    /\b(first|second|third|fourth)\s+quarter\s*(?:of\s+)?(\d{4})/gi,
  )) {
    out.push({ year: Number(m[2]), quarter: QUARTER_WORDS[m[1].toLowerCase()]! });
  }
  for (const m of text.matchAll(
    /\b(jan|apr|jul|oct)[a-z]*\s*[-–]\s*(mar|jun|sep|dec)[a-z]*\s+(\d{4})/gi,
  )) {
    const qtr = { jan: 1, apr: 2, jul: 3, oct: 4 }[m[1].toLowerCase()]!;
    out.push({ year: Number(m[3]), quarter: qtr });
  }
  return out;
}

/**
 * Check 7 — the candidate's actual reported reading must be for the market's
 * exact target period. Rejects "Latest IPCA: 0.14% (2026-10-01)" on a Nov
 * 2026 IPCA market and "Jun-26" GDP on an Oct 2026 ONS market.
 */
export function failsStatPeriodCheck(
  market: CompetitionMarket,
  candidate: FactCheckCandidate,
): boolean {
  const target = extractTargetStatPeriod(market);
  if (!target) return false;
  const blob = `${candidate.claim ?? ""} ${candidate.note ?? ""}`;
  const dateMs = Date.parse(candidate.dateUtc ?? "");

  if (target.month !== undefined) {
    // Explicit target-period mention in the claim/note -> matches.
    if (monthYearMentions(blob).some((p) => p.year === target.year && p.month === target.month)) {
      return false;
    }
    // dateUtc inside the target month -> observation is for the target period.
    if (Number.isFinite(dateMs)) {
      const d = new Date(dateMs);
      if (d.getUTCFullYear() === target.year && d.getUTCMonth() === target.month - 1) {
        return false;
      }
    }
    // A different month-year reported as the reading -> wrong period.
    if (monthYearMentions(blob).some((p) => !(p.year === target.year && p.month === target.month))) {
      return true;
    }
    // Stale dateUtc (published before the target month even ended).
    if (Number.isFinite(dateMs) && dateMs < Date.UTC(target.year, target.month - 1, 1)) {
      return true;
    }
    return false;
  }

  if (target.quarter !== undefined) {
    if (quarterMentions(blob).some((p) => p.year === target.year && p.quarter === target.quarter)) {
      return false;
    }
    if (quarterMentions(blob).some((p) => !(p.year === target.year && p.quarter === target.quarter))) {
      return true;
    }
    return false;
  }

  return false;
}

// ---------------------------------------------------------------------------
// Check 8 — non-events. "No release tagged X yet / 0 blockers / nothing
// changed" is not a dated fact — it's a static status report that earns $0.
// ---------------------------------------------------------------------------

export const NON_EVENT_RE =
  /\b(no\s+(?:qualifying\s+)?(?:release|tag|v?\d+\.\d+(?:\.\d+)?)\s+(?:tag\s+)?(?:exists|appears|has\s+been\s+(?:published|created|released)|is\s+listed)|tag\s+not\s+yet\s+created|has\s+not\s+(?:yet\s+)?been\s+(?:created|published|released|tagged)|not\s+yet\s+(?:published|released|tagged|created)|no\s+release\s+tagged|zero\s+open\s+release-?blocker|0\s+open\s+release-?blocker|nothing\s+has\s+changed|remains?\s+unchanged|no\s+new\s+(?:vote|ruling|filing|release|data|update)|still\s+(?:no|awaiting|pending)|no\s+recorded\s+vote|no\s+nomination\s+record|publishes?\s+no\s+(?:tally|record|listing)|no\s+qualifying\s+primary\s+facts?)\b/i;

// Positive assertion that the target event itself happened — only this can
// rescue a claim that also trips NON_EVENT_RE ("tag not yet created, but
// v1.37.4 was published" is still an event).
const EVENT_ASSERT_RE =
  /\btag\s+exists\b|\balready\s+exists\b|\bpublished\s+(?:the\s+)?(?:tag|release|figure|reading|ruling|result)\b|\b(?:tag|release|vote|ruling|measure|bill|decision|reading|figure)\s+(?:was|has\s+been|is)\s+(?:published|released|tagged|created|passed|ruled|announced|recorded)\b|\bv?\d+\.\d+\.\d+[\w.-]*\s+(?:was|has\s+been)\s+(?:published|released|tagged)\b|\b(?:published|released|tagged)\s+(?:tag|release|version)?\s*v?\d+\.\d+\.\d+/i;

/**
 * Check 8 — reject claims/notes whose core statement is that nothing
 * changed, no release/tag exists yet, zero blockers, or still pending.
 */
const GITHUB_MILESTONE_URL_RE =
  /^https:\/\/(?:github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/(?:milestone\/\d+|milestones\b|issues\b)|api\.github\.com\/repos\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/(?:milestones|issues)\b)/i;

const MILESTONE_COUNTS_RE =
  /\b\d[\d,]*\s+open(?:\s+(?:issues?|items?))?\s*(?:\/|,|and|;|\|)\s*\d[\d,]*\s+closed\b|\b\d[\d,]*\s+closed(?:\s+(?:issues?|items?))?\s*(?:\/|,|and|;|\|)\s*\d[\d,]*\s+open\b/i;

const MILESTONE_RELEASE_ABSENCE_RE =
  /\b(?:no\s+(?:qualifying\s+)?(?:release|tag)\b|lists?\s+no\s+v?\d|has\s+not\s+(?:yet\s+)?been\s+(?:released|tagged|published)|no\s+release\s+tagged)\b/i;

/**
 * Pre-release milestone progress is REAL directional evidence on a
 * software-release market — "3 open / 1,469 closed, 0 release-blockers" on
 * github.com/kubernetes/kubernetes/milestone/71 shifts the YES odds.
 * Requires a genuine milestone/issues URL, concrete open+closed counts,
 * no scraped chrome, no pure release-absence claim — and, with a market,
 * the repo must be one the market references and the blob must name the
 * target major.minor (an unrelated-version milestone never escapes).
 */
export function isGitHubMilestoneProgress(
  candidate: FactCheckCandidate,
  market?: CompetitionMarket,
): boolean {
  const m = GITHUB_MILESTONE_URL_RE.exec(candidate.sourceUrl ?? "");
  if (!m) return false;
  const blob = `${candidate.claim ?? ""} ${candidate.note ?? ""}`;
  if (!MILESTONE_COUNTS_RE.test(blob)) return false;
  if (CHROME_QUOTE_RE.test(blob)) return false;
  if (MILESTONE_RELEASE_ABSENCE_RE.test(blob)) return false;
  if (market) {
    const owner = (m[1] ?? m[3] ?? "").toLowerCase();
    const repo = (m[2] ?? m[4] ?? "").toLowerCase();
    const text = `${market.question}\n${market.resolutionCriteria ?? ""}\n${(market.dataSources ?? []).join("\n")}`;
    const refd = new Set<string>();
    for (const r of text.matchAll(
      /github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)/gi,
    )) {
      refd.add(`${r[1].toLowerCase()}/${r[2].toLowerCase()}`);
    }
    const sr = matchSoftwareRelease(market);
    if (sr) refd.add(`${sr.owner.toLowerCase()}/${sr.repo.toLowerCase()}`);
    if (!refd.has(`${owner}/${repo}`)) return false;
    // Target-version guard — the note must name the market's major.minor.
    const verSrc = sr?.version ?? "";
    const ver =
      /v?(\d+\.\d+)(?:\.\d+)?/.exec(verSrc)?.[1] ??
      /v?(\d+\.\d+)\.\d+/.exec(text)?.[1];
    if (
      ver &&
      // "v1.38.0"/"go1.27.5" count; digit-glued "11.38"/"1.380" do not.
      !new RegExp(
        `(?<![\\d.])${ver.replace(/\./g, "\\.")}(?:\\.\\d+)?\\b`,
      ).test(blob)
    ) {
      return false;
    }
  }
  return true;
}

export function failsNonEventCheck(candidate: FactCheckCandidate): boolean {
  if (isGitHubMilestoneProgress(candidate)) return false;
  if (failsReleaseCalendarOnlyCheck(candidate)) return true;
  const blob = `${candidate.claim ?? ""} ${candidate.note ?? ""}`;
  if (!NON_EVENT_RE.test(blob)) return false;
  return !EVENT_ASSERT_RE.test(blob);
}

/** A scheduled release/publication date — a calendar entry is not an outcome. */
const CALENDAR_ONLY_RE =
  /\b(scheduled\s+for|release\s+calendar\s+lists?|due\s+to\s+be\s+(?:released|published|announced)|will\s+be\s+(?:released|published|announced)\s+on|publication\s+date\s+(?:is\s+)?confirmed|next\s+release\s+date|publication\s+(?:is\s+)?scheduled|release\s+(?:is\s+)?scheduled\s+(?:for|on)|expected\s+to\s+be\s+(?:released|published)\s+on)\b/i;

/** Real outcome-value indicators — an actual reported figure or a completed
 *  publication/tag/ruling/passage/postponement rescues the note. */
const OUTCOME_VALUE_RE =
  /\b\d[\d,]*(?:\.\d+)?\s*(?:%(?!\d)|percent|mw|gwh|votes?|seats?|points?|basis\s+points?|usd|eur|\$|million|billion|trillion)|\b(?:was|has\s+been|is)\s+(?:released|published|tagged|rul(?:ed|ing)|passed|adopted|approved|postponed|cancelled|canceled|revised|rejected|defeated|withdrawn)\b|\b(?:released|published|tagged|ruling|passed|postponed|cancelled|revised|rejected|defeated|withdrawn)\b[^\n]{0,60}\bv?\d+\.\d+/i;

/**
 * Release-calendar-only gate — notes whose ONLY substance is a scheduled
 * release/publication date ("scheduled for Dec 10", "will be published on")
 * carry zero outcome value; a "confirmed" schedule date is still no event.
 */
export function failsReleaseCalendarOnlyCheck(
  candidate: FactCheckCandidate,
): boolean {
  const blob = `${candidate.claim ?? ""} ${candidate.note ?? ""}`;
  if (!CALENDAR_ONLY_RE.test(blob)) return false;
  return !OUTCOME_VALUE_RE.test(blob);
}

// ---------------------------------------------------------------------------
// DIRECTIONAL SIGNAL GATE — deterministic pre-checker veto. A note whose ONLY
// substance is scheduling/agenda, playoff qualification or tournament format,
// a raw weather reading >18h before target settlement, or an inconclusive
// disclaimer carries ZERO directional alpha — blocked before any checker call.
// ---------------------------------------------------------------------------

const DIR_INCONCLUSIVE_RES = [
  /\bno\s+[^.!?\n]{1,60}\bis\s+quoted\b/i,
  /\babsence\s+of\s+a\s+(?:tally|vote|score|result|record|order|confirmation)\b/i,
  /\bdoes\s+not\s+(?:evidence|prove|settle|determine|confirm|establish|exclude)\b/i,
  /\bneither\s+(?:satisfies|settles|proves|confirms)\s+nor\b/i,
  /\bsupports?\s+scheduling\s+only\b/i,
  /\bleaving\s+the\s+(?:winner|outcome|result)\s+undetermined\b/i,
  /\bcount\s+leg\s*=\s*unknown\b/i,
  /\bno\s+(?:map|series)\s+score\b/i,
  /\brecords\s+no\s+ja-?stimmen\b/i,
];

const DIR_SCHEDULE_RE =
  /\bscheduled\s+for\b|\bagenda\s+lists?\b|\bplanned\s+dates?\b|\bnext\s+on\s+(?:mon|tue|wed|thu|fri|sat|sun)[a-z]*\b|\bon\s+the\s+agenda\b|\btagesordnung\b|\bslated\s+for\b|\bdue\s+to\s+take\s+place\b|\bsession\s+is\s+scheduled\b/i;

const DIR_RESCUE_RE =
  /\bcommittee\s+(?:voted|approved|rejected|recommended|backed|opposed)\b|\bofficer\s+recommend|\bwhip\s+count\b|\bcoalition\s+(?:short|lacks|holds|reached|has\s+not\s+reached)\b|\bceiling\s+is\s*\d+\b|\b(?:seat|vote)s?\s+short\b|\bshort\s+of\s+(?:a\s+)?majority\b|\bpay\s+offer\b|\brejected\s+the\s+offer\b|\baccepted\s+the\s+offer\b|\bballot\s+result\b|\bstrike\s+(?:called\s+off|suspended|cancelled|canceled)\b|\bpassed\b|\badopted\b|\bdefeated\b|\bvoted\s+down\b|\bpostponed\b|\bcancelled\b|\bcanceled\b|\bwithdrawn\b|\bbeschlossen\b|\d+\s*(?:for|in\s+favor|ja|ayes?)\s*(?:to|vs\.?|against|-)\s*\d+/i;

const DIR_QUAL_FORMAT_RE =
  /\bsecured\b[^\n]{0,80}\bplayoff\s+places?\b|\bqualified\s+for\s+(?:the\s+)?(?:playoffs?|quarter-?finals?|semi-?finals?|knockout)\b|\bplayoffs?\s+preview\b|\beight-team\s+playoff\s+field\b|\bin\s+the\s+playoff\s+field\b|\bbracket\s+prerequisite\b|\bsingle-elimination\b|\bdouble-elimination\b|\bno\s+lower\s+bracket\b|\bquarter-?final\s+loss\s+(?:ends|eliminates)\b|\btournament\s+format\b/i;

const DIR_MATCH_DRIVER_RE =
  /\b\d+\s*-\s*\d+\b|\bwon\s+map\b|\bleads?\s+\d+\s*-\s*\d+\b|\bstand-?in\b|\binjur(?:y|ed)\b|\bbench(?:ed|ing)\b|\billness\b|\bsidelined\b|\bhead-to-head\b|\bmap[-\s]pool\b|\bforfeit\b|\bdisqualif|\broster\b/i;

const DIR_WEATHER_RE =
  /\bMETAR\b|\braw\s+observation\b|\breports?\s+temperature\b|\bobserved\s+temperature\b|\bprior-day\s+reading\b/i;

const DIR_FORECAST_RE =
  /\bforecast\b|\bday-?ahead\b|\bexpected\s+(?:peak|demand|temperature)\b|\bpredicted\b/i;

const DIR_ISO_TS_RE = /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?Z?/;

/**
 * Returns the deterministic reason a candidate fails the directional-signal
 * gate, or null when it carries genuine directional alpha.
 */
export function directionalSignalFailureReason(
  market: CompetitionMarket,
  candidate: FactCheckCandidate,
  nowMs = Date.now(),
): string | null {
  const blob = `${candidate.note ?? ""}\n${candidate.claim ?? ""}`;
  if (DIR_INCONCLUSIVE_RES.some((re) => re.test(blob))) {
    return "inconclusive_admission";
  }
  if (DIR_SCHEDULE_RE.test(blob) && !DIR_RESCUE_RE.test(blob)) {
    return "schedule_or_agenda_only";
  }
  if (DIR_QUAL_FORMAT_RE.test(blob) && !DIR_MATCH_DRIVER_RE.test(blob)) {
    return "qualification_or_format_only";
  }
  // Raw weather/METAR observation taken >18h before the target settlement —
  // stale input data, not a directional reading of the target window. An
  // explicit target-date forecast (Elexon day-ahead, NWS forecast for the
  // settlement timestamp) is never blocked here.
  const isWeather =
    DIR_WEATHER_RE.test(blob) ||
    /aviationweather\.gov/i.test(candidate.sourceUrl ?? "") ||
    /\bmetar\b/i.test(candidate.sourceType ?? "");
  // Official NWS/JMA target-date forecast — directional evidence for the
  // exact settlement instant, never a stale >18h-early raw reading.
  const officialTargetForecast =
    isOfficialWeatherForecastSource(candidate.sourceUrl) &&
    DIR_FORECAST_RE.test(blob);
  if (isWeather && !DIR_FORECAST_RE.test(blob) && !officialTargetForecast) {
    const early = /~?\s*(\d{2,3})\s*hours?\s+before\s+(?:the\s+)?target/i.exec(
      blob,
    );
    if (early && Number(early[1]) > 18) {
      return "weather_reading_too_early";
    }
    const instants = extractTargetInstants(market);
    const listedMs = Date.parse(market.listedAt);
    const afterListed = instants
      .map((d) => d.getTime())
      .filter((t) => Number.isFinite(t) && t > listedMs);
    const targetMs = afterListed.length
      ? Math.min(...afterListed)
      : instants[0]?.getTime();
    const obsRaw =
      candidate.updatedAtUtc ||
      candidate.dateUtc ||
      (() => {
        const m = DIR_ISO_TS_RE.exec(blob);
        return m ? (m[0].endsWith("Z") ? m[0] : `${m[0]}Z`) : "";
      })();
    const obsMs = Date.parse(obsRaw);
    void nowMs;
    if (
      Number.isFinite(targetMs) &&
      Number.isFinite(obsMs) &&
      targetMs - obsMs > 18 * 3600e3
    ) {
      return "weather_reading_too_early";
    }
  }
  return null;
}

export function failsDirectionalSignalCheck(
  market: CompetitionMarket,
  candidate: FactCheckCandidate,
  nowMs = Date.now(),
): boolean {
  return directionalSignalFailureReason(market, candidate, nowMs) !== null;
}

/**
 * Check 4a — EXTERNAL novelty: the claim must not restate text already in
 * the market's dataSources or a mainstream English headline. This is the
 * yield-only half of check 4 — qualify mode relaxes it, strict mode runs it.
 */
export async function failsExternalNovelty(
  deps: FactCheckDeps,
  market: CompetitionMarket,
  candidate: FactCheckCandidate,
): Promise<boolean> {
  const claim = `${candidate.claim ?? ""} ${candidate.note ?? ""}`.trim();
  // Compare the FACT (event + timestamp), not the URL: a fresh dated event
  // published on a market's own listed portal/repo is NOT already known just
  // because the root URL sits in dataSources. Only reject when the claim
  // near-duplicates descriptive dataSource text (>30 chars, not bare URLs)
  // or a mainstream English headline.
  const claimWords = claim.slice(0, 200).trim();
  const bareUrl = /^\s*https?:\/\/\S+\s*$/;
  if (
    claimWords.length > 20 &&
    market.dataSources?.some(
      (d) =>
        d.length > 30 &&
        !bareUrl.test(d) &&
        (claim.includes(d) || d.includes(claimWords)),
    )
  ) {
    return true;
  }
  // Mainstream English news headline overlap.
  if (deps.mainstreamHeadlines) {
    try {
      const heads = await deps.mainstreamHeadlines(market);
      if (
        heads.some((h) => isNearDuplicateText(h, candidate.claim ?? ""))
      ) {
        return true;
      }
    } catch {
      /* headline fetch failure does not block */
    }
  }
  return false;
}

/**
 * Check 4 — not verbatim in dataSources, not mainstream news, not a
 * near-duplicate of our own notes or any public/server notes on the market,
 * and not a stale generic restatement after the judgement pot already
 * dropped. Deterministic checks first; a dedicated LLM novelty gate
 * (gate chain — NEVER SubQ/DeepSeek) confirms the fact adds something new.
 */
/** Zero-cost half of the duplicate gate — external novelty vs listed
 *  sources/headlines, near-duplicate vs known notes, pot-dropped generic
 *  reports. Runs before ANY LLM call so deterministic rejects never spend
 *  checker quota. */
async function failsAlreadyKnownDeterministic(
  deps: FactCheckDeps,
  market: CompetitionMarket,
  candidate: FactCheckCandidate,
): Promise<boolean> {
  const claim = `${candidate.claim ?? ""} ${candidate.note ?? ""}`.trim();
  // Qualify mode relaxes ONLY external novelty — the own-submission
  // near-duplicate guard below is a hard safety check and NEVER relaxes.
  if (!deps.qualifyMode && (await failsExternalNovelty(deps, market, candidate))) {
    return true;
  }
  // Near-duplicate against every known note on this market: our own past
  // SUBMISSIONS and any server-side/public evidence. Queued candidate
  // drafts are deliberately excluded — the pre-submit rebuild would
  // otherwise match its own queued note and self-duplicate.
  const knownNotes = collectKnownNotes(deps, market);
  // A DISTINCT procedural step / new dated measurement is never a
  // duplicate — committee referral vs first reading vs plenary vote are
  // different facts even when the wording overlaps.
  const distinctStep = isDistinctProceduralStep(claim, knownNotes);
  if (!distinctStep) {
    for (const n of knownNotes) {
      if (n && isNearDuplicateText(claim, n)) return true;
    }
  }
  // Pot already dropped: another entrant already earned a payout here, so a
  // >48h-old generic public report/forecast/headline without a distinct
  // sub-component or fresh filing is a duplicate of the obvious sources.
  const potAlreadyDropped = judgementPotDropped(market);
  if (!deps.qualifyMode && potAlreadyDropped) {
    const dateMs = Date.parse(candidate.dateUtc ?? "");
    const ageMs = Number.isFinite(dateMs)
      ? (deps.nowMs ?? Date.now()) - dateMs
      : null;
    if (
      (ageMs === null || ageMs > 48 * 3600e3) &&
      isGenericPublicReport(claim)
    ) {
      return true;
    }
  }
  return false;
}

export async function failsAlreadyKnown(
  deps: FactCheckDeps,
  market: CompetitionMarket,
  candidate: FactCheckCandidate,
): Promise<boolean> {
  if (await failsAlreadyKnownDeterministic(deps, market, candidate)) {
    return true;
  }
  const potAlreadyDropped = judgementPotDropped(market);
  const knownNotes = collectKnownNotes(deps, market);
  // LLM duplicate/novelty gate — injectable in tests; production shares
  // the ONE consolidated checker call (fails closed whenever it runs).
  if (deps.checkDuplicate) {
    const checker = deps.checkDuplicate;
    const threshold = resolvePrecisionMode(deps) ? 0.85 : 0.7;
    const pass = await gateCached(
      deps,
      "dup",
      fcKey(market, candidate),
      (v) =>
        v !== null &&
        v.adds_new_fact === true &&
        v.likely_duplicate !== true &&
        typeof v.confidence === "number" &&
        v.confidence >= threshold,
      () =>
        checker({ market, candidate, knownNotes, potAlreadyDropped }).catch(
          () => null,
        ),
    );
    if (!pass) return true;
  } else if (deps.router) {
    // Consolidated verdict: a fact is "already known" ONLY when the checker
    // flags it a true duplicate — a new dated step/figure is never one.
    const pass = await consolidatedGate(
      deps,
      "dup",
      market,
      candidate,
      0,
      0,
      (v, _t, self) =>
        self
          ? passesSelfCheck(
              v,
              !failsExactSubjectDeterministic(market, candidate),
            )
          : v.likely_duplicate !== true,
    );
    if (!pass) return true;
  }
  return false;
}

/** Another entrant already earned a judgement payout on this market. */
export function judgementPotDropped(
  market: Pick<CompetitionMarket, "pots" | "potsRemaining">,
): boolean {
  const total = Number(market.pots?.judgement ?? 0);
  const left = Number(market.potsRemaining?.judgement ?? total);
  return total > 0 && left < total;
}

/**
 * Generic public report/agency forecast/headline — no distinct
 * sub-component, filing, or document section that could still be novel
 * after the judgement pot already dropped.
 */
function isGenericPublicReport(text: string): boolean {
  const t = text.toLowerCase();
  const generic =
    /\b(report|forecast|projection|estimate|survey|headline|news|statement|bulletin|update|data\s+release|announced|release)\b/.test(
      t,
    );
  const distinct =
    /\b(amendment|annex|appendix|addendum|corrigendum|revision|revised|correction|supplement|table\s+\d+|section\s+\d+|page\s+\d+|paragraph|exhibit|filing|roll-?call|scrutin|footnote|sub-?component|line\s+item|line-by-line)\b/.test(
      t,
    );
  return generic && !distinct;
}

// ---------------------------------------------------------------------------
// Exact-subject gate — the candidate must prove the EXACT entity + the exact
// event/document/bill/vote/version/date the question names. A sibling
// scrutin, adjacent milestone, or stale tag earns $0.
// ---------------------------------------------------------------------------

/** Notes/claims admitting no qualifying primary fact was found. */
export const NO_FACT_ADMISSION_RE =
  /\b(no\s+qualifying\s+primary\s+facts?|qualifying\s+primary\s+facts?\s*=\s*0|no\s+relevant\s+primary|contained\s+only\s+site-?navigation|zero\s+of\s+the\s+.{0,40}contains|no\s+(?:recorded\s+)?vote\s+(?:record|tally)\s+(?:was\s+retrieved|exists))\b/i;

/** Scraped nav/footer chrome that must never stand in as evidence. */
export const CHROME_QUOTE_RE =
  /©\s*20\d{2}\s+[A-Z][\w.-]{2,}|Footer\s+navigation|Manage\s+cookies|Do\s+not\s+share\s+my\s+personal|Skip\s+to\s+content\s+Navigation\s+Menu|Travaux\s+r[ée]cents\s+Vid[ée]os\s+Accueil|Load\s+more/i;

/** Distinct document/bill/docket/case/version identifiers in questions. */
const TARGET_ID_RES: RegExp[] = [
  /\b[A-Z][A-Z0-9]{1,7}\s*(?:n[°o]\.?|N\.)?\s*20\d{2}\b/g, // PLF 2027, LFSS 2026
  /\b[A-Z]{1,3}-\d+\/\d+\b/g, // T-57/24
  /\b\d{2,5}\/\d{3,6}\b/g, // 21/7570
  /\b\d{3,5}\s+[A-Z]{2,4}\b/g, // 1037 SE
  /(?:^|[^\w.])(v?\d+\.\d+\.\d+(?:-[A-Za-z0-9]+(?:\.[A-Za-z0-9]+)*)?)(?![A-Za-z0-9.-])/gi, // semver v26.14.0, v1.38.0-rc.1
];

function normText(s: string): string {
  return s.toLowerCase().replace(/\s+/g, " ");
}

function normId(s: string): string {
  return normText(s).replace(/^v(?=\d)/, "");
}

/** Document identifiers the market question/resolution criteria names. */
export function questionIdentifiers(
  market: Pick<CompetitionMarket, "question" | "resolutionCriteria">,
): string[] {
  const text = `${market.question} ${market.resolutionCriteria ?? ""}`;
  const out = new Set<string>();
  for (const re of TARGET_ID_RES) {
    re.lastIndex = 0;
    for (const m of text.matchAll(re)) {
      out.add(normId(m[1] ?? m[0]));
    }
  }
  return [...out];
}

/** Doc-family references ("scrutin n°145", "bill 21/7570", other semvers). */
const DOC_REF_RES: RegExp[] = [
  /\b(?:scrutin|bill|projet\s+de\s+loi|proposal|proposition|motion|amendment|amendement|docket|case|dossier|loi|decree|d[ée]cret|arr[êe]t|r[ée]solution|measure|act|vote)\s*(?:n[°o]\.?|no\.?|number|num[eé]ro|#|:)\s*[A-Z0-9][\w./-]{0,20}/gi,
  /(?:^|[^\w.])(v?\d+\.\d+\.\d+(?:-[A-Za-z0-9]+(?:\.[A-Za-z0-9]+)*)?)(?![A-Za-z0-9.-])/gi,
];

/** Doc identifiers cited inside a blob that are NOT any of the target ids. */
function competingDocIds(text: string, targetIds: string[]): string[] {
  const targets = new Set(targetIds.map(normId));
  const out: string[] = [];
  for (const re of DOC_REF_RES) {
    re.lastIndex = 0;
    for (const m of text.matchAll(re)) {
      const id = normId(m[1] ?? m[0]);
      if (!targets.has(id)) out.push(id);
    }
  }
  return out;
}

/**
 * Deterministic exact-subject fast-fails:
 *  1. note/claim admits no qualifying primary fact was found;
 *  2. note/claim quotes scraped nav/footer chrome;
 *  3. the question names a distinct doc/bill/docket/version identifier and
 *     the note cites a DIFFERENT doc without ever naming the target.
 */
export function failsExactSubjectDeterministic(
  market: CompetitionMarket,
  candidate: FactCheckCandidate,
): boolean {
  const blob = `${candidate.claim ?? ""} ${candidate.note ?? ""}`;
  if (NO_FACT_ADMISSION_RE.test(blob)) return true;
  if (CHROME_QUOTE_RE.test(blob)) return true;
  // Fetch-error admissions + site chrome in a note/claim are never evidence.
  if (failsNoteIntegrityCheck(candidate.note) !== null) return true;
  if (failsNoteIntegrityCheck(candidate.claim) !== null) return true;
  const ids = questionIdentifiers(market);
  if (!ids.length) return false;
  const norm = normText(blob);
  if (ids.some((id) => norm.includes(id))) return false;
  return competingDocIds(blob, ids).length > 0;
}

// ---------------------------------------------------------------------------
// Absence-as-proof gate — before the market deadline, "not listed yet / no
// tag / no vote record" is absence, not proof. Only an official
// cancellation, formal defeat/rejection/withdrawal, official postponement
// past the deadline, or an official published final figure/result/ruling
// can ground a pre-deadline claim.
// ---------------------------------------------------------------------------

export const ABSENCE_RE =
  /\b(no\s+\w{0,12}\s+(?:release\s+)?(?:tag|listing|record|tally|nomination|vote)s?\b|has\s+no\s+\w{0,12}\s+(?:tag|listing|record|tally)\b|not\s+yet\s+(?:listed|published|released|tagged|announced|adopted|voted|created|scheduled)|has\s+not\s+yet\s+(?:listed|published|released|tagged|announced|adopted|voted|created)|(?:is|remains?)\s+(?:unpublished|unreleased|unlisted|unannounced)|no\s+such\s+\w+\s+(?:record|listing|vote)\s+exists?|no\s+qualifying\s+primary\s+facts?|publishes?\s+no\s+(?:tally|record|listing|figure|result)|no\s+recorded\s+vote\b|no\s+nomination\s+record\b|0\s+open\s+(?:issues?|pull\s+requests?|PRs?)\b|does\s+not\s+(?:yet\s+)?(?:list|show|publish|contain)\b|has(?:n['’]t| not)\s+(?:listed|published|tagged|announced|released)|lists?\s+no\b|names?\s+no\b|shows?\s+no\b)/i;

/** Official negative/final outcomes that DO count as proof pre-deadline. */
export const POSITIVE_PROOF_RE =
  /\b(cancel(?:led|ed|lation)\w*|defeated|rejected|rejection|refused|withdrawn|postponed|postponement|delayed\s+(?:until|past|beyond)|adjourned|voted\s+down|failed\s+to\s+(?:pass|reach|secure)|fell\s+short|below\s+the\s+(?:required\s+)?(?:threshold|quorum)|official(?:ly)?\s+(?:cancelled|rejected|defeated|postponed|ruled|confirmed)|final\s+(?:figure|result|ruling|count|tally|vote|reading)\b|published\s+(?:final\s+)?(?:figure|result|ruling|tally|count|reading)\b|declined\s+to\s+(?:nominate|appoint|adopt))\b/i;

/**
 * Positive adoption/passage/approval status words in ANY language — an
 * official page that records e.g. Austrian "Beschlossen" is POSITIVE
 * proof of a legislative step, never a bare absence.
 */
export const POSITIVE_STATUS_RE =
  /\b(beschlossen|verabschiedet|angenommen|genehmigt|in\s+kraft\s+getreten|passed|adopted|approved|signed|enacted|ratified|confirmed|promulgated|adopt[ée]e?s?|promulgu[ée]e?s?|aprobado|aprovado|sancionado|vastu\s+v[õo]etud|kinnitatud|uchwalono|schv[áa]leno|prijato|vedtaget|antagen|hyv[äa]ksytty|可決|成立|公布|통과|가결|공포|принят[оа]?|ухвалено|затверджено)\b/i;

/** Weaker "the page has no listing yet" phrasing (direction = no only). */
const NO_LISTING_YET_RE =
  /\b(not\s+(?:yet\s+)?(?:listed|published|appears?|shown|present)|no\s+(?:entry|listing|mention|appearance)\s+(?:yet|found|on)|absence\s+(?:of|from)|does\s+not\s+(?:appear|show|list)|nothing\s+(?:yet|new)\b|still\s+(?:unlisted|awaiting|absent|not))\b/i;

/**
 * Tag-pushed positive evidence — "Git tag v1.38.0-rc.1 was pushed at
 * 2026-…T…" is a REAL upstream event (positive release-pipeline proof), so
 * its honest "GitHub release not yet published" disclaimer must be stripped
 * before absence matching. Pure absence notes (no tag pushed at all) still
 * fail both absence gates.
 */
export const TAG_PUSHED_POSITIVE_RE =
  /\b(?:git\s+)?tag\s+[A-Za-z0-9._-]*\d+\.\d+(?:\.\d+)?(?:-[A-Za-z0-9.]+)?\s+(?:was\s+)?pushed\s+at\s+20\d{2}-\d{2}-\d{2}T\d{2}:\d{2}/i;

const GH_RELEASE_NOT_YET_RE = /github\s+release\s+not\s+yet\s+published/gi;

/**
 * Deterministic absence-as-proof check. Before the deadline an absence
 * claim needs explicit positive proof (official cancellation/defeat/
 * postponement/published final figure); after the deadline, absence on the
 * official resolution source is permitted.
 */
export function failsAbsenceAsProofCheck(
  market: CompetitionMarket,
  candidate: FactCheckCandidate,
  nowMs = Date.now(),
): boolean {
  const deadlineMs =
    Date.parse(market.closesAt) || Date.parse(market.evidenceCutoffAt);
  if (!Number.isFinite(deadlineMs) || nowMs >= deadlineMs) return false;
  // Real milestone open/closed counts are progress evidence, not absence.
  if (isGitHubMilestoneProgress(candidate, market)) return false;
  let blob = `${candidate.claim ?? ""} ${candidate.note ?? ""}`;
  if (TAG_PUSHED_POSITIVE_RE.test(blob)) {
    blob = blob.replace(GH_RELEASE_NOT_YET_RE, "");
  }
  const absence =
    ABSENCE_RE.test(blob) ||
    (candidate.direction === "no" && NO_LISTING_YET_RE.test(blob));
  if (!absence) return false;
  // Positive multilingual status words ("Beschlossen", "vastu võetud",
  // "aprobado" …) on an official page are positive proof of a step, so the
  // claim is never a bare pre-deadline absence.
  if (POSITIVE_STATUS_RE.test(blob)) return false;
  return !POSITIVE_PROOF_RE.test(blob);
}

// ---------------------------------------------------------------------------
// Distinct procedural step detector — a committee referral, new reading,
// plenary scheduling, or a NEW dated measurement/status update is NOT a
// duplicate of earlier background context. Deterministic duplicate
// suppression must never block a real new step.
// ---------------------------------------------------------------------------

const PROCEDURAL_STEP_RE =
  /\b(committee|ausschuss|komitee|referr(?:al|ed)|first|second|third|final|plenary|reading|lesung|vote\s+scheduled|scheduled\s+(?:for|on)|hearing|session|sitzung|s[eé]ance|reading\s+(?:scheduled|held)|tabled|eingebracht|measurement|tiltmeter|reading|status\s+update)\b/i;

/** YYYY-MM-DD / DD.MM.YYYY / "8 December 2026" style dates in text. */
const STEP_DATE_RE =
  /\b(20\d{2}-\d{2}-\d{2}|\d{1,2}\.\d{1,2}\.\d{4}|\d{1,2}\s+(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+20\d{2}|(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+\d{1,2},?\s+20\d{2})\b/i;

/**
 * True when the candidate reports a DISTINCT procedural step/measurement
 * vs every existing note — a different date, a different stage (committee
 * referral vs first reading vs plenary vote), or a different quantitative
 * figure. Pure restatements return false.
 */
export function isDistinctProceduralStep(
  candidateText: string,
  existingNotes: string[],
): boolean {
  if (!PROCEDURAL_STEP_RE.test(candidateText)) return false;
  const NUM_RE = /\b\d{1,3}(?:[, ]\d{3})+(?:\.\d+)?\b|\b\d+\.\d+\b/g;
  const collect = (text: string) => ({
    dates: new Set(
      (text.match(new RegExp(STEP_DATE_RE.source, "gi")) ?? []).map((s) =>
        s.toLowerCase(),
      ),
    ),
    stages: new Set(
      (text.match(new RegExp(PROCEDURAL_STEP_RE.source, "gi")) ?? []).map(
        (s) => s.toLowerCase(),
      ),
    ),
    nums: new Set(text.match(NUM_RE) ?? []),
  });
  const cand = collect(candidateText);
  for (const note of existingNotes) {
    if (!note || !isNearDuplicateText(candidateText, note)) continue;
    // Textually similar — a distinct step must INTRODUCE something the note
    // lacks: a new stage word, a date that differs from a date the note
    // itself states, or a different quantitative figure. Merely adding a
    // timestamp to the same step is a restatement.
    const n = collect(note);
    const newStage = [...cand.stages].some((s) => !n.stages.has(s));
    const newDate =
      n.dates.size > 0 && [...cand.dates].some((d) => !n.dates.has(d));
    const newFigure = [...cand.nums].some((x) => !n.nums.has(x));
    if (!newStage && !newDate && !newFigure) return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// Release-market proof gate — release/version markets must positively show
// the exact target version listed on the official release page/feed, with a
// concrete in-window release date AND a verbatim quote containing both the
// version string and the date (never absence, never a milestone/issue page
// standing in for the release feed).
// ---------------------------------------------------------------------------

/** Version-shaped tokens (prerelease preserved): v26.14.0, go1.27.5,
 *  v1.38.0-rc.1, v1.37, version 1.37. */
const VERSION_TOKEN_RE =
  /\b(?:[a-z]{1,8}-?v?\d+\.\d+\.\d+(?:-[0-9A-Za-z]+(?:\.[0-9A-Za-z]+)*)?|v\d+\.\d+(?:-[0-9A-Za-z]+(?:\.[0-9A-Za-z]+)*)?|go\d+\.\d+(?:-[0-9A-Za-z]+(?:\.[0-9A-Za-z]+)*)?|version\s+v?\d+\.\d+(?:-[0-9A-Za-z]+(?:\.[0-9A-Za-z]+)*)?)\b/i;

/** True when this market asks whether a version will be released/listed. */
export function isReleaseMarket(market: CompetitionMarket): boolean {
  if (/\breleases_standards\b/i.test(market.category ?? "")) return true;
  const q = `${market.question} ${market.resolutionCriteria ?? ""}`;
  return (
    VERSION_TOKEN_RE.test(q) &&
    /(publish|release|listed?|availab|ship|tag)/i.test(q)
  );
}

/** Version tokens in `text` satisfying the target — exact semver equality
 *  (incl. prerelease) or semver-or-later via the shared comparator, so
 *  v1.38.0-rc.1 never satisfies v1.38.0-rc.10 or plain v1.38.0. */
function versionsSatisfying(
  text: string,
  targetTok: string,
  orLater: boolean,
): string[] {
  const t = parseSemver(targetTok.replace(/^version\s+/i, ""));
  if (!t) return [];
  const out: string[] = [];
  for (const m of text.matchAll(FULL_VERSION_TOKEN_RE)) {
    if (versionMatchesTarget(m[0], t.raw, orLater)) out.push(m[0]);
  }
  return out;
}

const ISO_OR_MONTH_DATE_RE =
  /\b20\d{2}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?Z?)?\b|\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+\d{1,2}(?:st|nd|rd|th)?,?\s+20\d{2}\b|\b\d{1,2}(?:st|nd|rd|th)?\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?,?\s+20\d{2}\b|\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+20\d{2}\b/gi;

function monthOf(tok: string): number | undefined {
  const t = tok.toLowerCase().slice(0, 9);
  for (const k of Object.keys(MONTH_FULL)) {
    if (t.startsWith(k.slice(0, 3)) && k.startsWith(t.slice(0, 3))) {
      return MONTH_FULL[k];
    }
  }
  return undefined;
}

/** All parseable timestamps (ISO or month-name dates) inside text. */
export function extractDateTimesMs(text: string): number[] {
  const out: number[] = [];
  for (const m of text.matchAll(ISO_OR_MONTH_DATE_RE)) {
    const raw = m[0];
    let ms = Date.parse(raw);
    if (!Number.isFinite(ms)) {
      const dm =
        /(\d{1,2})(?:st|nd|rd|th)?\s+([a-z]+)\.?,?\s+(20\d{2})/i.exec(raw) ??
        /([a-z]+)\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(20\d{2})/i.exec(raw);
      if (dm) {
        const swapped = /^\d/.test(dm[1]) ? [dm[2], dm[1], dm[3]] : [dm[1], dm[2], dm[3]];
        const mo = monthOf(swapped[0]);
        if (mo) ms = Date.UTC(Number(swapped[2]), mo - 1, Number(swapped[1]));
      } else {
        const my = /([a-z]+)\.?\s+(20\d{2})/i.exec(raw);
        const mo = my ? monthOf(my[1]) : undefined;
        if (my && mo) ms = Date.UTC(Number(my[2]), mo - 1, 1);
      }
    }
    if (Number.isFinite(ms)) out.push(ms);
  }
  return out;
}

/** Official release URLs/hosts named in the question or dataSources. */
export function namedReleaseSources(
  market: Pick<CompetitionMarket, "question" | "resolutionCriteria" | "dataSources">,
): { host: string; path: string }[] {
  const urls = new Set<string>();
  const urlRe = /https?:\/\/[^\s)"'<>|]+/g;
  // Bare host/path tokens (live questions often drop the scheme):
  // "nodejs.org/dist/index.json", "go.dev/doc/devel/release". The
  // `\.[a-z]{2,}` TLD requirement excludes decimal versions like "1.27.5/x".
  const bareRe =
    /\b((?:[a-z0-9-]+\.)+[a-z]{2,}\/[\w.~:/?#[\]@!$&'()*+,;=%-]*)/gi;
  for (const text of [
    market.question,
    market.resolutionCriteria ?? "",
    ...(market.dataSources ?? []),
  ]) {
    for (const m of text.matchAll(urlRe)) urls.add(m[0]);
    for (const m of text.matchAll(bareRe)) {
      urls.add(`https://${m[1].replace(/[.,;:)\]?]+$/, "")}`);
    }
  }
  const out: { host: string; path: string }[] = [];
  for (const u of urls) {
    try {
      const p = new URL(u);
      out.push({
        host: p.hostname.toLowerCase().replace(/^www\./, ""),
        path: p.pathname.replace(/\/+$/, ""),
      });
    } catch {
      /* ignore unparseable */
    }
  }
  return out;
}

function urlMatchesNamedSource(
  url: string,
  named: { host: string; path: string }[],
): boolean {
  let host: string;
  let path: string;
  try {
    const u = new URL(url);
    host = u.hostname.toLowerCase().replace(/^www\./, "");
    path = u.pathname.replace(/\/+$/, "");
  } catch {
    return false;
  }
  return named.some((n) => {
    if (!(host === n.host || host.endsWith(`.${n.host}`))) return false;
    const segs = n.path.split("/").filter(Boolean);
    if (segs.length && !path.toLowerCase().includes(segs[0].toLowerCase())) {
      return false;
    }
    if (segs.length > 1 && !path.toLowerCase().includes(segs[1].toLowerCase())) {
      return false;
    }
    // Repo milestone/issue/PR pages are never the release feed itself.
    if (
      /\/(milestone|issues|pull)\/?\d*$/i.test(path) ||
      /\/(milestone|issues|pull)s?\//i.test(path)
    ) {
      return false;
    }
    return true;
  });
}

/**
 * Deterministic release-market proof check. For release markets ALL of:
 *  1. positively confirms the target (or qualifying higher) version IS
 *     listed/published/released — never absence;
 *  2. cites the official release page/feed when the market names one
 *     (sourceUrl or a URL quoted in the note — never a milestone/issue page);
 *  3. states a concrete release date inside the evidence window;
 *  4. includes a verbatim quote containing BOTH the version and the date.
 */
export function failsReleaseMarketCheck(
  market: CompetitionMarket,
  candidate: FactCheckCandidate,
): boolean {
  if (!isReleaseMarket(market)) return false;
  // Real milestone open/closed counts on the market's own repo are
  // directional progress, not release absence.
  if (isGitHubMilestoneProgress(candidate, market)) return false;
  let blob = `${candidate.claim ?? ""} ${candidate.note ?? ""}`;
  const q = `${market.question} ${market.resolutionCriteria ?? ""}`;
  const targetTok = new RegExp(VERSION_TOKEN_RE.source, "i").exec(q)?.[0];
  const orLater =
    /\bor\s+(?:later|higher|newer)|>=|≥|at\s+least|plus\b/i.test(q);

  // Tag-pushed positive evidence: the honest "GitHub release not yet
  // published" disclaimer is stripped ONLY when a real tag-push with an
  // API timestamp is claimed — pure absence still fails everything.
  const tagPushedPositive = TAG_PUSHED_POSITIVE_RE.test(blob);
  if (tagPushedPositive) {
    blob = blob.replace(GH_RELEASE_NOT_YET_RE, "");
  }

  // 1. Positive confirmation of the version's release (never absence).
  if (ABSENCE_RE.test(blob)) return true;
  if (targetTok) {
    const hits = versionsSatisfying(blob, targetTok, orLater);
    if (!hits.length) return true;
    const positive =
      /\b(?:is|was|has\s+been|are|now)\s+(?:listed|published|released|tagged|available|live|out)\b|\b(?:listed|published|released|tagged|available)\s+(?:on|in|at|as|per)\b|lists?\s+v?\d|entry\s+(?:for|of)|shows?\s+v?\d+\.|pushed\s+at\s+20\d{2}/i;
    if (!positive.test(blob) && !tagPushedPositive) return true;
  }

  // 2. Official release page citation when the market names one.
  const named = namedReleaseSources(market);
  if (named.length) {
    const noteUrls = [
      ...blob.matchAll(/https?:\/\/[^\s)"'<>|]+/g),
    ].map((m) => m[0]);
    const urls = [candidate.sourceUrl ?? "", ...noteUrls].filter(Boolean);
    if (!urls.some((u) => urlMatchesNamedSource(u, named))) return true;
  }

  // 3. Concrete release date inside the window (after open, <= deadline).
  const listedMs = Date.parse(market.listedAt);
  const deadlineMs =
    Date.parse(market.closesAt) || Date.parse(market.evidenceCutoffAt);
  const dates = extractDateTimesMs(blob);
  const inWindow = dates.some(
    (d) =>
      (!Number.isFinite(listedMs) || d > listedMs) &&
      (!Number.isFinite(deadlineMs) || d <= deadlineMs),
  );
  if (!inWindow) return true;

  // 4. Verbatim quote containing BOTH version AND date, never chrome.
  if (targetTok) {
    const quotes = [...blob.matchAll(/["“«]([^"”»]{8,600})["”»]/g)].map(
      (m) => m[1],
    );
    const quoteOk = quotes.some((qt) => {
      ISO_OR_MONTH_DATE_RE.lastIndex = 0;
      return (
        versionsSatisfying(qt, targetTok, orLater).length > 0 &&
        ISO_OR_MONTH_DATE_RE.test(qt) &&
        !CHROME_QUOTE_RE.test(qt)
      );
    });
    if (!quoteOk) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Minimum-value gate — the note must carry a NEW, specific, cited fact that
// materially bears on the outcome. Boilerplate/meta notes, truncated notes,
// concrete-element-free notes, homepage-only sources, and stale raced-feed
// facts (checked against the fact's own in-note date, not fetch time) all
// fail deterministically before the LLM half runs.
// ---------------------------------------------------------------------------

const BOILERPLATE_NOTE_RE =
  /\b(reviewed\s+against\s+the\s+market\s+question|no\s+qualifying\s+primary\s+facts?|qualifying\s+primary\s+facts?\s*=\s*0|only\s+site-?navigation|contained\s+only\s+site-?navigation|nothing\s+has\s+changed|no\s+relevant\s+primary\s+facts?|no\s+actionable\s+facts?)\b/i;

export function failsMinimumValueDeterministic(
  market: CompetitionMarket,
  candidate: FactCheckCandidate,
): boolean {
  const note = (candidate.note ?? "").trim();
  const blob = `${candidate.claim ?? ""} ${note}`;
  if (BOILERPLATE_NOTE_RE.test(blob)) return true;
  if (note) {
    if (note.length < 80) return true;
    // Truncated mid-token (e.g. a half-cut ISO timestamp) or dangling bracket.
    if (/20\d{2}-\d{2}-\d{2}T\d{1,2}:\d{1,2}$/.test(note)) return true;
    if (/[:T]/u.test(note.slice(-2))) return true;
    const openP = (note.match(/\(/g) ?? []).length;
    const closeP = (note.match(/\)/g) ?? []).length;
    if (openP > closeP && note.length >= 1450) return true;
  }
  // At least one concrete verifiable element: a number/measurement, ISO
  // date, verbatim quote, official ID, or version — pure-prose notes fail.
  const hasConcrete =
    /\b\d+(?:[.,:/-]\d+)*\b/.test(blob) ||
    /["“][^"”]{12,}["”]/.test(blob) ||
    /\b[A-Z][A-Z0-9]{1,7}\s*(?:n[°o]\.?|N\.|no\.?|#)\s*\d+\b/.test(blob);
  if (!hasConcrete) return true;
  // Non-homepage deep official URL required.
  if (!candidate.sourceUrl) return true;
  try {
    const p = new URL(candidate.sourceUrl);
    if (p.pathname.replace(/\/+$/, "").length === 0) return true;
  } catch {
    return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Shared LLM-gate plumbing — all gates share ONE consolidated
// router.checkGateJson call (gemini_lite > deepseek — NEVER
// SubQ), cache their pass/fail verdict in
// fact_check_cache, and fail closed on any error.
// ---------------------------------------------------------------------------

function resolvePrecisionMode(deps: FactCheckDeps): boolean {
  if (deps.precisionMode !== undefined) return deps.precisionMode;
  try {
    return deps.db ? isPrecisionMode(deps.db.qualificationCounts()) : false;
  } catch {
    return false;
  }
}

/** Cached gate verdict: 1 = pass, 0 = fail; null fetches are never cached.
 *  DeepSeek-written notes use a `:self` key suffix so a normal-mode pass
 *  can never bypass the stricter 0.90 self-check thresholds. */
async function gateCached<T>(
  deps: FactCheckDeps,
  prefix: string,
  key: string,
  evaluate: (v: T | null) => boolean,
  fetcher: () => Promise<T | null>,
): Promise<boolean> {
  const ck =
    `${prefix}:${key}` +
    (deps.writerProvider === "deepseek" ? ":self" : "");
  if (deps.db) {
    const c = deps.db.factCheckCacheGet(ck, FC_CACHE_TTL_MS);
    if (c !== null) return c >= 0.5;
  }
  const v = await fetcher();
  // Fail closed, NEVER cached — a checker outage must not poison the cache
  // or drainAwaitingChecker would auto-fail after the Gemini reset.
  if (v === null || deps.consolidatedCheck?.unavailable) return false;
  const pass = evaluate(v);
  deps.db?.factCheckCacheSet(ck, pass ? 1 : 0);
  return pass;
}

/** Known-note corpus for the duplicate gate and the consolidated prompt. */
function collectKnownNotes(
  deps: FactCheckDeps,
  market: CompetitionMarket,
): string[] {
  const knownNotes: string[] = [];
  if (deps.db) {
    try {
      knownNotes.push(...deps.db.ownSubmissionTexts(market.address));
    } catch {
      /* note lookups are best-effort */
    }
  }
  knownNotes.push(...(deps.knownMarketNotes ?? []));
  return knownNotes;
}

/**
 * Subject-match verdict for one consolidated verdict. The HARD fabrication
 * check stays strictly fail-closed on false OR missing; an explicit LLM
 * subject rejection ALWAYS fails; an OMITTED subject field falls back to
 * the deterministic subject check — but only when the note also adds
 * material value at the criteria bar (a bare pass is never invented).
 */
function subjectCheckPassed(
  v: ConsolidatedCheckResult,
  critThreshold: number,
  confThreshold: number,
  detSubjectPassed: boolean,
): boolean {
  if (v.source_supports_fact !== true) return false;
  if (typeof v.confidence !== "number" || v.confidence < confThreshold) {
    return false;
  }
  const llmSubj =
    v.exact_entity_match !== undefined
      ? v.exact_entity_match
      : v.matches_exact_subject;
  if (llmSubj === false) return false;
  if (llmSubj === true) return true;
  return (
    detSubjectPassed &&
    v.adds_material_value === true &&
    typeof v.matches_resolution_criteria === "number" &&
    v.matches_resolution_criteria >= critThreshold
  );
}

/** DeepSeek self-check (wrote AND checked the note): every field required
 *  at the hardened 0.85 bar — including the HARD fabrication check. An
 *  omitted subject field may fall back to the deterministic subject check
 *  exactly like the normal path. */
function passesSelfCheck(
  v: ConsolidatedCheckResult,
  detSubjectPassed = false,
): boolean {
  return (
    subjectCheckPassed(v, 0.85, 0.85, detSubjectPassed) &&
    typeof v.matches_resolution_criteria === "number" &&
    v.matches_resolution_criteria >= 0.85 &&
    v.adds_new_fact === true &&
    v.likely_duplicate !== true &&
    v.adds_material_value === true
  );
}

/**
 * Mode-aware numeric threshold for one gate. DeepSeek self-check (deepseek
 * wrote AND deepseek checked) hardens every numeric threshold to 0.85.
 */
function checkerThreshold(
  deps: FactCheckDeps,
  provider: string | null,
  normal: number,
  precision: number,
): number {
  if (provider === "deepseek" && deps.writerProvider === "deepseek") {
    return 0.85;
  }
  return resolvePrecisionMode(deps) ? precision : normal;
}

/**
 * Untouched-market blitz: an OPEN market with ZERO of our submissions gets
 * a lowered single-checker bar (0.45 criteria / 0.55 confidence) so a first
 * verified directional fact is not choked out. DeepSeek self-check stays
 * hardened at 0.85 and source_supports_fact stays a 100% HARD gate.
 */
export function isUntouchedOpenMarket(
  deps: FactCheckDeps,
  market: CompetitionMarket,
): boolean {
  if (market.status !== "open") return false;
  if (deps.ownSubmissionsOnMarket !== undefined) {
    return deps.ownSubmissionsOnMarket === 0;
  }
  return deps.db
    ? deps.db.totalSubmissionsOnMarket(market.address) === 0
    : false;
}

/** fact_check_cache key for the LLM gates — `:u0` namespaces untouched-bar
 *  verdicts so a strict-mode verdict can never poison a 0-sub recheck. */
function fcKeyU0(
  deps: FactCheckDeps,
  market: CompetitionMarket,
  candidate: FactCheckCandidate,
): string {
  return (
    fcKey(market, candidate) +
    (isUntouchedOpenMarket(deps, market) ? ":u0" : "")
  );
}

/**
 * The ONE consolidated checker call (gemini_lite > deepseek) shared by all
 * four LLM gate dimensions. Memoized on deps so a runFactChecks pass costs
 * exactly one checker call; CheckerUnavailableError is recorded on the
 * memo (not thrown) so every gate still fails closed.
 */
/** A checker response carrying ZERO usable verdict fields — either an
 *  empty object or garbage that survived JSON.parse. */
/**
 * Coerce a checker score to the 0–1 unit range: booleans -> 1.0 / 0.0,
 * 0–100 integer percentages -> /100, anything else -> undefined.
 */
export function coerceUnitScore(raw: unknown): number | undefined {
  if (raw === true) return 1.0;
  if (raw === false) return 0.0;
  if (typeof raw === "number" && Number.isFinite(raw)) {
    if (raw >= 0 && raw <= 1) return raw;
    if (raw > 1 && raw <= 100) return raw / 100;
  }
  return undefined;
}

/** Fields a real consolidated checker payload must contain. */
const CHECKER_RESULT_FIELDS = new Set([
  "source_supports_fact",
  "exact_entity_match",
  "matches_exact_subject",
  "exact_event_match",
  "matches_resolution_criteria",
  "adds_new_fact",
  "likely_duplicate",
  "adds_material_value",
  "expected_verdict",
  "confidence",
  "reason",
]);

/**
 * Normalize a raw checker payload: unwrap `[{...}]` arrays and single-key
 * wrappers (`{result:{...}}`, `{data:{...}}`, `{verdict:{...}}`), coerce
 * boolean / 0–100 `crit` & `conf` fields into unit scores.
 * `source_supports_fact` is NEVER coerced — it stays strictly `=== true`
 * (fail-closed on false, `"true"`, `1`, or missing).
 */
export function normalizeCheckerResult(
  v: unknown,
): ConsolidatedCheckResult | null {
  let cur: unknown = v;
  if (Array.isArray(cur)) cur = cur[0];
  if (!cur || typeof cur !== "object" || Array.isArray(cur)) return null;
  let raw = cur as Record<string, unknown>;
  const keys = Object.keys(raw);
  if (keys.length === 1) {
    const inner = raw[keys[0]!];
    if (
      inner &&
      typeof inner === "object" &&
      !Array.isArray(inner) &&
      Object.keys(inner).some((k) => CHECKER_RESULT_FIELDS.has(k))
    ) {
      raw = inner as Record<string, unknown>;
    }
  }
  return {
    ...(raw as ConsolidatedCheckResult),
    source_supports_fact:
      raw.source_supports_fact === true
        ? true
        : raw.source_supports_fact === false
          ? false
          : undefined,
    matches_resolution_criteria: coerceUnitScore(
      raw.matches_resolution_criteria,
    ),
    confidence: coerceUnitScore(raw.confidence),
  };
}

/** Compact shape descriptor for malformed checker payloads in logs. */
function describeRawShape(v: unknown): string {
  if (v === null) return "null";
  if (v === undefined) return "undefined";
  if (Array.isArray(v)) {
    const first: unknown = v[0];
    if (first && typeof first === "object" && !Array.isArray(first)) {
      return `array(${v.length})[${Object.keys(first).join(",")}]`;
    }
    return `array(${v.length})`;
  }
  if (typeof v === "object") {
    const keys = Object.keys(v);
    return keys.length === 0 ? "<empty>" : keys.slice(0, 12).join(",");
  }
  return typeof v;
}

function isMalformedCheckerResult(
  v: ConsolidatedCheckResult | null | undefined,
): boolean {
  return (
    !v ||
    (v.exact_entity_match === undefined &&
      v.matches_exact_subject === undefined &&
      v.source_supports_fact === undefined &&
      v.matches_resolution_criteria === undefined)
  );
}

async function getCheckerOutcome(
  deps: FactCheckDeps,
  market: CompetitionMarket,
  candidate: FactCheckCandidate,
): Promise<NonNullable<FactCheckDeps["consolidatedCheck"]>> {
  if (deps.consolidatedCheck?.fetched) return deps.consolidatedCheck;
  const outcome = {
    fetched: true,
    unavailable: false,
    provider: null as string | null,
    result: null as ConsolidatedCheckResult | null,
  };
  deps.consolidatedCheck = outcome;
  if (!deps.router) return outcome;
  const prompt = buildConsolidatedCheckPrompt(deps, market, candidate);
  let lastRawData: unknown;
  const callChecker = async (
    label: string,
    onlyProvider: "deepseek" | "gemini_lite" | undefined,
  ) => {
    const r = await deps.router!.checkGateJson<ConsolidatedCheckResult>(
      prompt,
      {
        label,
        mode: deps.mode,
        onlyProvider,
        responseSchema: CONSOLIDATED_CHECK_SCHEMA,
      },
    );
    lastRawData = r.data;
    return r;
  };
  try {
    const res = await callChecker(
      "consolidated_check",
      deps.onlyCheckerProvider,
    );
    outcome.result = normalizeCheckerResult(res.data);
    outcome.provider = res.provider ?? null;
    const firstProvider = outcome.provider;
    if (isMalformedCheckerResult(outcome.result)) {
      // Malformed/empty JSON is NOT a silent 0 — INSTANT failover: a bad
      // gemini_lite payload (unpinned) goes straight to DeepSeek in the
      // same request, never wasting time on a Gemini retry first.
      if (!deps.onlyCheckerProvider && firstProvider === "gemini_lite") {
        try {
          const r3 = await callChecker(
            "consolidated_check_fallback",
            "deepseek",
          );
          outcome.result = normalizeCheckerResult(r3.data);
          outcome.provider = r3.provider ?? null;
        } catch (e) {
          if (!(e instanceof CheckerUnavailableError)) throw e;
          // DeepSeek down/capped — one last shot on Gemini before deferring.
          try {
            const r2 = await callChecker(
              "consolidated_check_retry",
              "gemini_lite",
            );
            outcome.result = normalizeCheckerResult(r2.data);
            outcome.provider = r2.provider ?? null;
          } catch (e2) {
            if (!(e2 instanceof CheckerUnavailableError)) throw e2;
          }
        }
      } else {
        // Pinned provider, or deepseek-first (Gemini already down): one
        // same-provider retry.
        try {
          const r2 = await callChecker(
            "consolidated_check_retry",
            deps.onlyCheckerProvider ??
              (firstProvider === "gemini_lite" ? "gemini_lite" : undefined),
          );
          outcome.result = normalizeCheckerResult(r2.data);
          outcome.provider = r2.provider ?? null;
        } catch (e) {
          if (!(e instanceof CheckerUnavailableError)) throw e;
        }
      }
      if (isMalformedCheckerResult(outcome.result)) {
        // STILL malformed after retry + fallback — defer the candidate
        // instead of caching a false failure.
        console.log(
          `[checker-zero] market=${market.address} provider=${outcome.provider ?? "?"} reason=malformed_or_empty_json keys=${describeRawShape(lastRawData)}`,
        );
        outcome.unavailable = true;
        outcome.result = null;
      }
    }
  } catch (e) {
    if (e instanceof CheckerUnavailableError) outcome.unavailable = true;
  }
  return outcome;
}

/**
 * Shared single-call LLM gate evaluation: runs the memoized consolidated
 * checker, applies `pred` with the mode-aware threshold, and caches the
 * boolean under `prefix:key` exactly like the legacy per-gate calls.
 */
async function consolidatedGate(
  deps: FactCheckDeps,
  prefix: string,
  market: CompetitionMarket,
  candidate: FactCheckCandidate,
  normal: number,
  precision: number,
  pred: (
    v: ConsolidatedCheckResult,
    threshold: number,
    selfCheck: boolean,
  ) => boolean,
): Promise<boolean> {
  let provider: string | null = null;
  const pass = await gateCached<ConsolidatedCheckResult>(
    deps,
    prefix,
    fcKeyU0(deps, market, candidate),
    (v) =>
      v !== null &&
      pred(
        v,
        checkerThreshold(deps, provider, normal, precision),
        provider === "deepseek" && deps.writerProvider === "deepseek",
      ),
    async () => {
      const o = await getCheckerOutcome(deps, market, candidate);
      provider = o.provider;
      return o.result;
    },
  );
  // Log + preserve the exact reason a real checker verdict scored a gate 0.
  if (!pass && deps.consolidatedCheck?.result && !deps.consolidatedCheck.checkerReason) {
    const v = deps.consolidatedCheck.result;
    const reason = v.reason ?? "below_threshold";
    deps.consolidatedCheck.checkerReason = reason;
    console.log(
      `[checker-zero] market=${market.address} provider=${provider ?? deps.consolidatedCheck.provider ?? "?"} ` +
        `reason=${reason} scores=${JSON.stringify({
          sf: v.source_supports_fact,
          subj: v.exact_entity_match ?? v.matches_exact_subject,
          crit: v.matches_resolution_criteria,
          dup: [v.adds_new_fact, v.likely_duplicate],
          val: v.adds_material_value,
          conf: v.confidence,
        })}`,
    );
  }
  return pass;
}

function buildConsolidatedCheckPrompt(
  deps: FactCheckDeps,
  market: CompetitionMarket,
  candidate: FactCheckCandidate,
): string {
  const knownNotes = collectKnownNotes(deps, market);
  const potAlreadyDropped = judgementPotDropped(market);
  const untouched = isUntouchedOpenMarket(deps, market);
  return [
    gatePromptBase(market, candidate),
    `JUDGEMENT POT ALREADY DROPPED (earlier entrants already submitted the obvious public sources): ${potAlreadyDropped}`,
    knownNotes.length
      ? `KNOWN NOTES ON THIS MARKET:\n${knownNotes
          .slice(0, 12)
          .map((n) => `- ${n.slice(0, 400)}`)
          .join("\n")}`
      : "KNOWN NOTES ON THIS MARKET: (none)",
    `IMPORTANT FOR OPEN MARKETS BEFORE RESOLUTION: Most Delphi markets close evidence BEFORE the final event occurs. A fresh, dated official update, quantitative measurement, monitoring notice (e.g. USGS tiltmeter reading, central bank data, official TSO demand), committee referral/vote, mid-match official score (e.g. Game 10 of 14), or NEW procedural step (bill status "Beschlossen", filing, new reading) from the exact named authority about the exact named subject IS a valid, high-value leading fact (matches_resolution_criteria >= 0.55, adds_new_fact=true, likely_duplicate=false, adds_material_value=true) even before the final resolution event occurs. NEVER score low just because the final resolution event has not occurred yet.`,
    `A NEW procedural step (committee vote, plenary referral, new reading, new dated measurement/status update) is NOT a duplicate of earlier background context (adds_new_fact=true, likely_duplicate=false).`,
    `DIRECTIONAL SIGNAL TEST (HARD): if the note ONLY states a schedule/agenda/planned date, a playoff qualification or tournament format/bracket structure, a raw weather or grid reading taken more than 18h before the target settlement timestamp, or an inconclusive disclaimer (absence of tally, does not evidence/exclude, undetermined winner), then matches_resolution_criteria <= 0.2, adds_material_value = false, confidence <= 0.3.`,
    `Conversely, verified pre-event directional evidence — whip counts, committee vote tallies/recommendations, union pay-offer rejections/acceptances/ballot results, council officer recommendations, roster/stand-in/injury or head-to-head form, upstream grain/CPI/customs estimates, and target-date official forecasts — IS valid high-value evidence (matches_resolution_criteria >= 0.65, adds_material_value = true, confidence >= 0.65).`,
    `Evaluate ALL checks below in ONE JSON response.`,
    `1) source_supports_fact (HARD YES/NO — MUST BE true): Verify the SUBMITTED NOTE ONLY against the SOURCE EXCERPT (the exact fetched body text of the attached URL). Does that excerpt actually state this specific dated fact, figure, or quote without fabrication, hallucination, or distortion? Answer false if the excerpt does not contain it, is fabricated, misquoted, unsupported, or is an error/block page.`,
    `2) exact_entity_match (boolean — MUST BE true): Is this about the right entity/country/bill/match/project named in the market (NOT a completely unrelated bill, scrutin, or version)?`,
    `3) matches_resolution_criteria (0.0-1.0 — pass >= ${untouched ? 0.45 : 0.55}): how directly does this dated fact bear on the exact resolution criteria? A dated development/measurement/procedural step that shifts the outcome probability qualifies even pre-resolution.`,
    `4) adds_new_fact / likely_duplicate: likely_duplicate is true ONLY if the exact same fact/date is already in KNOWN NOTES. A new procedural step, new date, or new figure is false.`,
    `5) adds_material_value: will THIS specific note genuinely move a sharp forecaster's probability by AT LEAST 2-3 percentage points (>0.02 nats) beyond what is already known? Return false if it is a weak indirect proxy (e.g. an annual average for a single-week target), neutral, or background noise.`,
    `6) confidence (0.0-1.0 — pass >= ${untouched ? 0.55 : 0.65}): your confidence that this is real, verified, probability-relevant evidence worth submitting.`,
    `Reply JSON {"source_supports_fact":<bool>,"exact_entity_match":<bool>,"matches_resolution_criteria":<0.0-1.0>,"adds_new_fact":<bool>,"likely_duplicate":<bool>,"adds_material_value":<bool>,"confidence":<0.0-1.0>,"reason":"<short>"} only.`,
  ]
    .join("\n")
    .slice(0, 8000);
}

// ---------------------------------------------------------------------------
// Freshness gate — English news/press, GitHub/software releases, and
// sports/chess scores decay in 12h (a competitor already submitted them).
// ---------------------------------------------------------------------------
// Same-market 6h cooldown — two submissions on ONE market inside 6 hours is
// a wasted slot UNLESS the new evidence is a material delta: a fresh
// threshold reading, a tag-pushed event, or a distinct newer procedural
// step than the last submission carried.
// ---------------------------------------------------------------------------

// Split cooldown: re-submitting the SAME verified source carries the full
// 6h wait; a genuinely DIFFERENT verified source only needs 30 minutes — a
// second distinct fact on a hot market must not be choked by the first.
export const SAME_SOURCE_COOLDOWN_MS = 6 * 3600 * 1000;
export const SAME_MARKET_COOLDOWN_MS = SAME_SOURCE_COOLDOWN_MS;
export const DIFFERENT_SOURCE_COOLDOWN_MS = 30 * 60 * 1000;

const normCooldownUrl = (u?: string | null): string | null => {
  if (!u) return null;
  try {
    const p = new URL(u);
    return (
      p.hostname.toLowerCase().replace(/^www\./, "") +
      p.pathname.replace(/\/+$/, "") +
      p.search
    );
  } catch {
    return null;
  }
};

const normCooldownHost = (u?: string | null): string | null => {
  if (!u) return null;
  try {
    return new URL(u).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return null;
  }
};

/**
 * Same-source verdict: exact normalized URL, or the same normalized
 * hostname on BOTH sides (data.elexon.co.uk / caiso.com repeats get the
 * full 6h wait). No URLs at all -> fall back to sourceType (or true when
 * both sides carry neither, preserving legacy stub-only callers).
 */
export function isSameSourceSubmission(
  cand: FactCheckCandidate,
  sub: { sourceUrl?: string | null; sourceType?: string | null },
): boolean {
  const cu = normCooldownUrl(cand.sourceUrl);
  const su = normCooldownUrl(sub.sourceUrl);
  if (cu && su && cu === su) return true;
  const ch = normCooldownHost(cand.sourceUrl);
  const sh = normCooldownHost(sub.sourceUrl);
  if (ch && sh) return ch === sh;
  if (!ch && !sh) {
    const cs = (cand.sourceType ?? "").trim().toLowerCase();
    const ss = (sub.sourceType ?? "").trim().toLowerCase();
    if (!cs && !ss) return true;
    return cs !== "" && cs === ss;
  }
  return false;
}

export function failsSameMarketCooldown(
  db:
    | (Pick<DelphiDb, "lastSubmissionForMarket"> &
        Partial<Pick<DelphiDb, "recentSubmissionsForMarket">>)
    | undefined,
  market: CompetitionMarket,
  candidate: FactCheckCandidate,
  nowMs = Date.now(),
): boolean {
  const lastSub = db?.lastSubmissionForMarket?.(market.address) ?? null;
  const subs: {
    createdAt: string;
    note?: string | null;
    sourceUrl?: string | null;
    sourceType?: string | null;
  }[] =
    db?.recentSubmissionsForMarket?.(market.address, 10) ??
    (lastSub ? [lastSub] : []);
  if (subs.length === 0) return false;
  const lastMs = Date.parse(lastSub?.createdAt ?? subs[0]!.createdAt);
  const blob = `${candidate.claim ?? ""} ${candidate.note ?? ""}`;
  if (candidate.materialDelta === true) return false;
  if (TAG_PUSHED_POSITIVE_RE.test(blob)) return false;
  if (
    Number.isFinite(lastMs) &&
    isDistinctProceduralStep(blob, [subs[0]!.note ?? ""])
  ) {
    // The new step must be strictly newer than the last submission's
    // own event — a restated same-date step stays blocked.
    const candMs = Math.max(
      Date.parse(candidate.dateUtc ?? "") || 0,
      Date.parse(candidate.updatedAtUtc ?? "") || 0,
    );
    if (Number.isFinite(candMs) && candMs > lastMs) return false;
  }
  for (const sub of subs) {
    const age = nowMs - Date.parse(sub.createdAt);
    if (!Number.isFinite(age) || age < 0) continue;
    if (isSameSourceSubmission(candidate, sub)) {
      if (age < SAME_SOURCE_COOLDOWN_MS) return true;
    } else if (age < DIFFERENT_SOURCE_COOLDOWN_MS) {
      return true;
    }
  }
  return false;
}

/** Exact-subject gate: deterministic fast-fails + LLM entity/event match. */
export async function matchesExactSubject(
  deps: FactCheckDeps,
  market: CompetitionMarket,
  candidate: FactCheckCandidate,
): Promise<boolean> {
  if (failsExactSubjectDeterministic(market, candidate)) return false;
  const threshold = resolvePrecisionMode(deps) ? 0.85 : 0.75;
  if (deps.checkExactSubject) {
    const checker = deps.checkExactSubject;
    return gateCached(
      deps,
      "subj",
      fcKeyU0(deps, market, candidate),
      (v) =>
        v !== null &&
        v.exact_entity_match === true &&
        v.exact_event_match === true &&
        typeof v.confidence === "number" &&
        v.confidence >= threshold,
      () => checker({ market, candidate }).catch(() => null),
    );
  }
  if (!deps.router) return true;
  // Pre-event bar: entity match + HARD fabrication check + confidence 0.65
  // — 0.55 on an untouched 0-sub open market. exact_event_match was dropped
  // — pre-resolution leading facts count.
  const untouched = isUntouchedOpenMarket(deps, market);
  const subjBar = untouched ? 0.55 : 0.65;
  const critBar = untouched ? 0.45 : 0.55;
  return consolidatedGate(
    deps,
    "subj",
    market,
    candidate,
    subjBar,
    subjBar,
    // detSubjectPassed=true — failsExactSubjectDeterministic above already
    // returned false when the deterministic subject check failed.
    (v, t, self) =>
      self
        ? passesSelfCheck(v, true)
        : subjectCheckPassed(v, critBar, t, true),
  );
}

/** Minimum-value gate: deterministic fast-fails + LLM material-value check. */
export async function passesMinimumValueGate(
  deps: FactCheckDeps,
  market: CompetitionMarket,
  candidate: FactCheckCandidate,
): Promise<boolean> {
  if (failsMinimumValueDeterministic(market, candidate)) {
    return false;
  }
  const threshold = resolvePrecisionMode(deps) ? 0.85 : 0.7;
  if (deps.checkMinimumValue) {
    const checker = deps.checkMinimumValue;
    return gateCached(
      deps,
      "val",
      fcKeyU0(deps, market, candidate),
      (v) =>
        v !== null &&
        v.adds_material_value === true &&
        v.expected_verdict === "paid" &&
        typeof v.confidence === "number" &&
        v.confidence >= threshold,
      () => checker({ market, candidate }).catch(() => null),
    );
  }
  if (!deps.router) return true;
  // LLM bar: HARD fabrication check + confidence 0.65 — 0.55 on an
  // untouched 0-sub open market (expected_verdict dropped — the judge's
  // payout guess is no longer a gate input).
  const valBar = isUntouchedOpenMarket(deps, market) ? 0.55 : 0.65;
  return consolidatedGate(
    deps,
    "val",
    market,
    candidate,
    valBar,
    valBar,
    (v, t, self) =>
      self
        ? passesSelfCheck(
            v,
            !failsExactSubjectDeterministic(market, candidate),
          )
        : v.source_supports_fact === true &&
          typeof v.confidence === "number" &&
          v.confidence >= t,
  );
}

function gatePromptBase(
  market: CompetitionMarket,
  candidate: FactCheckCandidate,
): string {
  return [
    `MARKET QUESTION: ${market.question}`,
    `RESOLUTION CRITERIA: ${market.resolutionCriteria ?? "(none)"}`,
    `MARKET DEADLINE: ${market.closesAt ?? market.evidenceCutoffAt ?? "(none)"}`,
    `CANDIDATE FACT: ${candidate.claim ?? ""}`,
    `SOURCE URL: ${candidate.sourceUrl ?? ""}`,
    `FACT DATE UTC: ${candidate.dateUtc ?? ""}`,
    candidate.sourceExcerpt
      ? `SOURCE EXCERPT:\n${candidate.sourceExcerpt.slice(0, 2500)}`
      : "",
    candidate.note ? `SUBMITTED NOTE: ${candidate.note.slice(0, 1500)}` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

/** Check 5 — one market, one direction (chosen_direction lock; a verified
 *  official-API reading also fixes the estimated side pre-first-submit —
 *  settlement netting makes an opposite-direction note a guaranteed loss). */
export function sameDirectionOnly(
  db: DelphiDb | undefined,
  market: CompetitionMarket,
  direction: Direction,
): boolean {
  if (!db) return true;
  const locked =
    db.getChosenDirection(market.address) ??
    (db.totalSubmissionsOnMarket(market.address) === 0
      ? (db.getState(
          `estimated_direction_${market.address}`,
        ) as Direction | null)
      : null);
  return !locked || locked === direction;
}

// ---------------------------------------------------------------------------
// Extreme-odds confirming — at >=0.88 YES (or <=0.12, i.e. >=0.88 NO) a
// confirming note adds zero information the market doesn't already price
// in; contrarian notes stay researchable, contested markets unaffected.
// ---------------------------------------------------------------------------

export const EXTREME_ODDS_YES_THRESHOLD = 0.88;
export const EXTREME_ODDS_NO_THRESHOLD = 0.12;

export function failsExtremeOddsConfirmingCheck(
  market: Pick<CompetitionMarket, "odds">,
  direction: Direction,
): boolean {
  const yes = market.odds.yes;
  if (direction === "yes" && yes >= EXTREME_ODDS_YES_THRESHOLD) return true;
  if (direction === "no" && yes <= EXTREME_ODDS_NO_THRESHOLD) return true;
  return false;
}

export function isContrarian(
  market: { odds: { yes: number } },
  direction: Direction,
): boolean {
  return (
    (market.odds.yes > 0.5 && direction === "no") ||
    (market.odds.yes < 0.5 && direction === "yes")
  );
}

const FC_CACHE_TTL_MS = 6 * 60 * 60 * 1000;

function fcKey(m: CompetitionMarket, c: FactCheckCandidate): string {
  return createHash("sha256")
    .update(`${m.address}|${c.claim ?? ""}|${c.sourceUrl ?? ""}`)
    .digest("hex")
    .slice(0, 24);
}

/** Check 3 — cached binary resolution-criteria match (>= 0.55 = hit). */
export async function hitsResolutionCriteria(
  deps: FactCheckDeps,
  market: CompetitionMarket,
  candidate: FactCheckCandidate,
): Promise<boolean> {
  const untouched = isUntouchedOpenMarket(deps, market);
  const key =
    fcKey(market, candidate) +
    (deps.writerProvider === "deepseek" ? ":self" : "") +
    (untouched ? ":u0" : "");
  let score: number | null = null;
  let provider: string | null = null;
  if (deps.matchCriteria) {
    if (deps.db) {
      const cached = deps.db.factCheckCacheGet(key, FC_CACHE_TTL_MS);
      if (cached !== null) score = cached;
    }
    if (score === null) {
      score = await deps.matchCriteria({ market, candidate }).catch(() => null);
      if (score !== null) deps.db?.factCheckCacheSet(key, score);
    }
  } else if (deps.router) {
    // Consolidated checker path — memoized single call per candidate.
    if (deps.db) {
      const cached = deps.db.factCheckCacheGet(key, FC_CACHE_TTL_MS);
      if (cached !== null) score = cached;
    }
    if (score === null) {
      const o = await getCheckerOutcome(deps, market, candidate);
      provider = o.provider;
      const self = provider === "deepseek" && deps.writerProvider === "deepseek";
      if (self) {
        score =
          o.result !== null &&
          passesSelfCheck(
            o.result,
            !failsExactSubjectDeterministic(market, candidate),
          )
            ? 1
            : 0;
      } else {
        const v = o.result?.matches_resolution_criteria;
        score = typeof v === "number" && Number.isFinite(v) ? v : null;
      }
      // Unavailable/null scores are NEVER cached (same poison rule).
      if (score !== null && !o.unavailable) deps.db?.factCheckCacheSet(key, score);
    }
  } else {
    return false; // no way to verify a fact-bears-on-criteria -> fail closed
  }
  // Pre-event bar: a dated fact bearing on the criteria passes at 0.55 —
  // 0.45 on an untouched 0-sub open market (DeepSeek self-check hardens
  // to 0.85 via checkerThreshold either way).
  const threshold = checkerThreshold(
    deps,
    provider,
    untouched ? 0.45 : 0.55,
    untouched ? 0.45 : 0.55,
  );
  return score !== null && score >= threshold;
}

/**
 * Run all 6 binary checks in order. ALL must pass to submit; first failure
 * names land in `failed` (we stop at the first fail per check — cheap).
 */
export async function runFactChecks(
  deps: FactCheckDeps,
  market: CompetitionMarket,
  candidate: FactCheckCandidate,
): Promise<FactCheckResult> {
  const direction = candidate.direction ?? "yes";
  const failed: FactCheckName[] = [];
  const nowMs = deps.nowMs ?? Date.now();

  // ---- Phase 1: ALL zero-cost deterministic checks FIRST (fail closed).
  // A deterministic rejection NEVER spends a checker call.
  if (!publishedAfterMarketOpened(market, candidate, nowMs)) {
    failed.push("publishedAfterMarketOpened");
  }
  // Same-market 6h cooldown — never burn two slots on one market.
  if (failsSameMarketCooldown(deps.db, market, candidate, nowMs)) {
    failed.push("sameMarketCooldown");
  }
  // Note-integrity lock — fetch-error admissions / site-chrome leaks.
  if (
    failsNoteIntegrityCheck(candidate.note) !== null ||
    failsNoteIntegrityCheck(candidate.claim) !== null
  ) {
    failed.push("noteIntegrity");
  }
  // Junk-source ban: official domains, organizers AND credible press all
  // pass — ONLY social/blog/wiki/prediction-market/aggregator/forecast junk
  // is blocked. Truth is enforced by the HARD source_supports_fact check.
  if (!isAllowedEvidenceDomain(candidate.sourceUrl, market)) {
    failed.push("isOfficialPrimarySource");
  }
  if (failsProjectionCheck(market, candidate)) {
    failed.push("notProjectionOrOwnMath");
  }
  if (failsStatPeriodCheck(market, candidate)) {
    failed.push("matchesTargetStatPeriod");
  }
  if (failsNonEventCheck(candidate)) {
    failed.push("notNonEvent");
  }
  // Directional-signal gate — schedule-only, qualification/format-only,
  // >18h-early raw weather readings and inconclusive admissions never
  // reach the checker.
  if (failsDirectionalSignalCheck(market, candidate, nowMs)) {
    failed.push("directionalSignal");
  }
  // No absence-as-proof before the market deadline.
  if (failsAbsenceAsProofCheck(market, candidate, nowMs)) {
    failed.push("noAbsenceAsProof");
  }
  // Release markets: official page + version + in-window date + quote.
  if (failsReleaseMarketCheck(market, candidate)) {
    failed.push("releaseMarketProof");
  }
  if (!sameDirectionOnly(deps.db, market, direction)) {
    failed.push("sameDirectionOnly");
  }
  if (failsExtremeOddsConfirmingCheck(market, direction)) {
    failed.push("notExtremeOddsConfirming");
  }
  // Deterministic halves of the four LLM gates — evaluated here so the
  // checker is never consulted on a deterministic rejection.
  const detExact = failsExactSubjectDeterministic(market, candidate);
  const detMinValue = failsMinimumValueDeterministic(market, candidate);
  const detDup = await failsAlreadyKnownDeterministic(deps, market, candidate);

  const hooksInjected = !!(
    deps.checkExactSubject ||
    deps.matchCriteria ||
    deps.checkDuplicate ||
    deps.checkMinimumValue
  );

  // Deterministic gate failures get their names now — whether or not we
  // still run the LLM gates below (injected-hook test paths).
  if (detExact) failed.push("matchesExactSubject");
  if (detDup) failed.push("notAlreadyKnown");
  if (detMinValue) failed.push("passesMinimumValue");

  // Deterministic rejection + no injected per-gate test hooks -> return NOW
  // without calling deps.router.checkGateJson (zero checker quota spent,
  // and never a false checkerUnavailable on a dead-on-arrival candidate).
  const detRejected = failed.length > 0;
  if (detRejected && !hooksInjected) {
    return {
      pass: false,
      failed,
      contrarian: isContrarian(market, direction),
      direction,
    };
  }

  // ---- Phase 2: the four gates — injected test hooks or ONE consolidated
  // checker call (gemini_lite > deepseek — NEVER SubQ).
  if (
    !failed.includes("matchesExactSubject") &&
    !(await matchesExactSubject(deps, market, candidate))
  ) {
    failed.push("matchesExactSubject");
  }
  if (!(await hitsResolutionCriteria(deps, market, candidate))) {
    failed.push("hitsResolutionCriteria");
  }
  if (
    !failed.includes("notAlreadyKnown") &&
    (await failsAlreadyKnown(deps, market, candidate))
  ) {
    failed.push("notAlreadyKnown");
  }
  // Minimum-value gate — deterministic fast-fails + LLM verdict check.
  if (
    !failed.includes("passesMinimumValue") &&
    !(await passesMinimumValueGate(deps, market, candidate))
  ) {
    failed.push("passesMinimumValue");
  }

  // HARD fabrication check — enforced on EVERY consolidated verdict: the
  // cited source/excerpt must actually state the fact. Fail closed on
  // false OR missing source_supports_fact.
  const cc = deps.consolidatedCheck;
  if (
    cc?.fetched &&
    !cc.unavailable &&
    cc.result &&
    cc.result.source_supports_fact !== true
  ) {
    failed.push("sourceSupportsFact");
  }

  // Both checkers down: NEVER submit — caller defers to the Gemini reset.
  if (deps.consolidatedCheck?.unavailable) {
    return {
      pass: false,
      failed: ["checkerUnavailable"],
      contrarian: isContrarian(market, direction),
      direction,
      checkerUnavailable: true,
    };
  }
  const result: FactCheckResult = {
    pass: failed.length === 0,
    failed,
    contrarian: isContrarian(market, direction),
    direction,
  };
  if (deps.consolidatedCheck?.provider) {
    result.checkerProvider = deps.consolidatedCheck.provider;
  }
  if (deps.consolidatedCheck?.checkerReason) {
    result.checkerReason = deps.consolidatedCheck.checkerReason;
  }
  return result;
}
