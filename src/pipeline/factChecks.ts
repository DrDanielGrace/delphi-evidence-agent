import type { CompetitionMarket, Direction } from "../types.js";
import type { DelphiDb } from "../db/sqlite.js";
import type { ProviderRouter, QuotaMode } from "../llm/providerRouter.js";
import { isOfficialPrimaryDomain } from "../sources/search.js";
import { isNearDuplicateText } from "../utils/sanitize.js";
import { createHash } from "node:crypto";

// ---------------------------------------------------------------------------
// Fact Checks — the ONLY submit gate. Six deterministic/factual binary checks
// replace all AI 1–10 scoring, second opinions, and 8.5/8.0 gates. A
// candidate submits only when ALL 6 pass; the first failure becomes the
// block_reason. `contrarian` is a priority hint (NOT a gate) — contrarian
// facts sort first in the submit queue, confirming facts still submit.
// ---------------------------------------------------------------------------

export type FactCheckName =
  | "publishedAfterMarketOpened"
  | "isOfficialPrimarySource"
  | "hitsResolutionCriteria"
  | "notAlreadyKnown"
  | "sameDirectionOnly"
  | "notProjectionOrOwnMath"
  | "matchesTargetStatPeriod"
  | "notNonEvent"
  | "notStalePublicFeed";

export interface FactCheckCandidate {
  claim?: string | null;
  dateUtc?: string | null;
  direction?: Direction | null;
  sourceUrl?: string | null;
  sourceType?: string | null;
  note?: string | null;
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
}

export interface FactCheckResult {
  pass: boolean;
  failed: FactCheckName[];
  /** Priority hint: fact argues AGAINST the crowd (>+100 queue boost). */
  contrarian: boolean;
  direction: Direction;
}

/**
 * Synthetic projections & public-forecast restatements earn $0 — anything
 * built from already-public gauge/weather/forecast time-series (or our own
 * extrapolation math) is not a newly published primary fact.
 */
export const PROJECTION_RE =
  /nwps|national water prediction|\brfc\b|river forecast|interpolat|forecast stage|projected stage|model ensemble|open-?meteo|linear extrapolat|extrapolat|pegelonline|wsv\.de|elwis|wasserstand|\bgauge\b|\briver\b|stage (?:forecast|level)|forecast points|ensemble forecast|trend extrapolat|our (?:own )?project|swpc\.noaa\.gov\/.*forecast|3-day-geomag-forecast|bmrs\/api\/v1\/forecast|\/forecast\/demand|api\.open-meteo\.com|public forecast/i;

/** River/gauge market ban — mirrors the scorer's market-level ban. */
export { isRiverGaugeMarket } from "../config/scoring.js";
import { isRiverGaugeMarket } from "../config/scoring.js";

/**
 * Check 6 — reject public forecast restatements, river/gauge submissions,
 * and our own projection/extrapolation math built on old public data.
 */
export function failsProjectionCheck(
  market: CompetitionMarket,
  candidate: FactCheckCandidate,
): boolean {
  const blob = [
    candidate.claim ?? "",
    candidate.note ?? "",
    candidate.sourceUrl ?? "",
    candidate.sourceType ?? "",
    market.question,
    market.resolutionCriteria ?? "",
  ].join("\n");
  return PROJECTION_RE.test(blob) || isRiverGaugeMarket(market);
}

/**
 * Check 1 — candidate dateUtc is a valid date strictly after market open
 * AND at or before the evidence cutoff (post-cutoff "facts" can't exist
 * inside the evidence window).
 */
export function publishedAfterMarketOpened(
  market: CompetitionMarket,
  candidate: FactCheckCandidate,
): boolean {
  const listedMs = Date.parse(market.listedAt);
  const dateMs = Date.parse(candidate.dateUtc ?? "");
  if (!Number.isFinite(listedMs) || !Number.isFinite(dateMs)) return false;
  const cutoffMs = Date.parse(market.evidenceCutoffAt);
  return dateMs > listedMs && (!Number.isFinite(cutoffMs) || dateMs <= cutoffMs);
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
  /\b(no\s+(?:qualifying\s+)?(?:release|tag|v?\d+\.\d+(?:\.\d+)?)\s+(?:tag\s+)?(?:exists|appears|has\s+been\s+(?:published|created|released)|is\s+listed)|tag\s+not\s+yet\s+created|has\s+not\s+(?:yet\s+)?been\s+(?:created|published|released|tagged)|not\s+yet\s+(?:published|released|tagged|created)|no\s+release\s+tagged|zero\s+open\s+release-?blocker|0\s+open\s+release-?blocker|nothing\s+has\s+changed|remains?\s+unchanged|no\s+new\s+(?:vote|ruling|filing|release|data|update)|still\s+(?:no|awaiting|pending))\b/i;

// Positive assertion that the target event itself happened — only this can
// rescue a claim that also trips NON_EVENT_RE ("tag not yet created, but
// v1.37.4 was published" is still an event).
const EVENT_ASSERT_RE =
  /\btag\s+exists\b|\balready\s+exists\b|\bpublished\s+(?:the\s+)?(?:tag|release|figure|reading|ruling|result)\b|\b(?:tag|release|vote|ruling|measure|bill|decision|reading|figure)\s+(?:was|has\s+been|is)\s+(?:published|released|tagged|created|passed|ruled|announced|recorded)\b|\bv?\d+\.\d+\.\d+[\w.-]*\s+(?:was|has\s+been)\s+(?:published|released|tagged)\b|\b(?:published|released|tagged)\s+(?:tag|release|version)?\s*v?\d+\.\d+\.\d+/i;

/**
 * Check 8 — reject claims/notes whose core statement is that nothing
 * changed, no release/tag exists yet, zero blockers, or still pending.
 */
export function failsNonEventCheck(candidate: FactCheckCandidate): boolean {
  const blob = `${candidate.claim ?? ""} ${candidate.note ?? ""}`;
  if (!NON_EVENT_RE.test(blob)) return false;
  return !EVENT_ASSERT_RE.test(blob);
}

// ---------------------------------------------------------------------------
// Check 9 — raced public feeds. GitHub, software-release feeds, and
// mainstream English news wires are watched by every competing bot: if the
// fact is older than 30 minutes the prize is already gone. Official
// local-language / gov / court / stats portals are NOT raced — submissions
// there still pay days later.
// ---------------------------------------------------------------------------

export const RACED_PUBLIC_FEED_MAX_AGE_MS = 30 * 60 * 1000;

const RACED_FEED_DOMAINS = [
  "github.com",
  "api.github.com",
  "raw.githubusercontent.com",
  "nodejs.org",
  "go.dev",
  "reuters.com",
  "apnews.com",
  "bbc.com",
  "bbc.co.uk",
  "bloomberg.com",
  "cnbc.com",
  "cnn.com",
  "theguardian.com",
  "ft.com",
  "wsj.com",
  "nytimes.com",
  "news.google.com",
];

/** Is this source a fast-raced public feed other bots monitor? */
export function isFastRacedPublicFeed(
  url?: string | null,
  sourceType?: string | null,
): boolean {
  if (sourceType === "software-release-pipeline") return true;
  if (!url) return false;
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return false;
  }
  return RACED_FEED_DOMAINS.some((d) => host === d || host.endsWith(`.${d}`));
}

/**
 * Check 9 — raced-feed facts must be <=30 minutes old or another bot has
 * already submitted them. Non-raced sources return false (always fresh
 * enough to consider).
 */
export function failsRacedPublicFeedCheck(
  candidate: FactCheckCandidate,
  nowMs = Date.now(),
): boolean {
  if (!isFastRacedPublicFeed(candidate.sourceUrl, candidate.sourceType)) {
    return false;
  }
  const dateMs = Date.parse(candidate.dateUtc ?? "");
  if (!Number.isFinite(dateMs)) return true;
  return nowMs - dateMs > RACED_PUBLIC_FEED_MAX_AGE_MS;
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

/** Check 4 — not verbatim in dataSources, not mainstream news, not own-dup. */
export async function failsAlreadyKnown(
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
  // Near-duplicate of our own prior submissions on this market.
  if (deps.db) {
    for (const n of deps.db.ownSubmissionTexts(market.address)) {
      if (isNearDuplicateText(claim, n)) return true;
    }
  }
  return false;
}

/** Check 5 — one market, one direction (chosen_direction lock). */
export function sameDirectionOnly(
  db: DelphiDb | undefined,
  market: CompetitionMarket,
  direction: Direction,
): boolean {
  if (!db) return true;
  const locked = db.getChosenDirection(market.address);
  return !locked || locked === direction;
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
  const matcher =
    deps.matchCriteria ??
    (deps.router ? defaultCriteriaMatcher(deps.router, deps.mode) : null);
  if (!matcher) return false; // no way to verify a fact-bears-on-criteria -> fail closed
  const key = fcKey(market, candidate);
  let score: number | null = null;
  if (deps.db) {
    const cached = deps.db.factCheckCacheGet(key, FC_CACHE_TTL_MS);
    if (cached !== null) score = cached;
  }
  if (score === null) {
    score = await matcher({ market, candidate }).catch(() => null);
    if (score !== null) deps.db?.factCheckCacheSet(key, score);
  }
  return score !== null && score >= 0.55;
}

/** Production matcher: decisions provider (gemini decisions / groq / free). */
function defaultCriteriaMatcher(
  router: ProviderRouter,
  mode: QuotaMode = "background",
): NonNullable<FactCheckDeps["matchCriteria"]> {
  return async ({ market, candidate }) => {
    const prompt = [
      `MARKET QUESTION: ${market.question}`,
      `RESOLUTION CRITERIA: ${market.resolutionCriteria ?? "(none)"}`,
      `CANDIDATE FACT: ${candidate.claim ?? ""}`,
      candidate.note ? `NOTE: ${candidate.note.slice(0, 1500)}` : "",
      `Does this fact directly bear on the exact resolution criteria? ` +
        `Reply JSON {"matches_resolution_criteria": <0.0-1.0>} only.`,
    ]
      .filter(Boolean)
      .join("\n")
      .slice(0, 8000);
    const res = await router
      .generateReaderJson<{ matches_resolution_criteria?: number }>(prompt, {
        label: "fact_check_criteria",
        task: "fact_check_criteria",
        mode,
      })
      .catch(() => null);
    const v = res?.data?.matches_resolution_criteria;
    return typeof v === "number" && Number.isFinite(v) ? v : null;
  };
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

  if (!publishedAfterMarketOpened(market, candidate)) {
    failed.push("publishedAfterMarketOpened");
  }
  if (!isOfficialPrimaryDomain(candidate.sourceUrl, market)) {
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
  // Qualify mode skips ONLY this external yield gate (raced-feed staleness).
  if (!deps.qualifyMode && failsRacedPublicFeedCheck(candidate, deps.nowMs)) {
    failed.push("notStalePublicFeed");
  }
  if (!sameDirectionOnly(deps.db, market, direction)) {
    failed.push("sameDirectionOnly");
  }
  if (!(await hitsResolutionCriteria(deps, market, candidate))) {
    failed.push("hitsResolutionCriteria");
  }
  if (await failsAlreadyKnown(deps, market, candidate)) {
    failed.push("notAlreadyKnown");
  }

  return {
    pass: failed.length === 0,
    failed,
    contrarian: isContrarian(market, direction),
    direction,
  };
}
