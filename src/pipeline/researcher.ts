import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import type { Config } from "../config/env.js";
import { isOfficialLiveFeedSource, type DelphiDb } from "../db/sqlite.js";
import {
  buildExtractAndNoveltyPrompt,
  buildFastExtractAndWritePrompt,
  buildNoteWriterPrompt,
  buildQueryPlanPrompt,
} from "../config/prompts.js";
import {
  DEFAULT_QUALITY_GATE,
  expectedMoveNats,
  isFinal3hSettlementSniper,
  isRhinePegelonlineMarket,
  RESERVE_RELEASE_MINUTE_UTC,
  scoreOddsOpportunity,
} from "../config/scoring.js";
import type { DelphiEvidenceClient } from "../delphi/client.js";
import type { DeepSeekClient } from "../llm/deepseek.js";
import type { ProviderRouter, QuotaMode } from "../llm/providerRouter.js";
import {
  nextGeminiResetMs,
  providerDayStartMs,
} from "../llm/providerRouter.js";
import { QUOTA_SPECS } from "../llm/quota.js";
import { parseMarketRules } from "./rulesParser.js";
import {
  checkNeutralWording,
  failsNoteIntegrityCheck,
  failsUngroundedNumberCheck,
  isErrorOrBlockPageText,
  isNearDuplicateText,
  sanitizeScrapedText,
  trimNoteToSentence,
} from "../utils/sanitize.js";
import {
  fetchOfficialEvidence,
  hasOfficialApiMatch,
  isFetcherErrorText,
  isPureDirectFeedMarket,
  officialApiMatchName,
} from "../sources/officialApis.js";
import {
  detectNativeLanguage,
  inferSourceLanguage,
  matchLocalPrimary,
  type LocalPrimaryPlan,
} from "../sources/recipes/localPrimary.js";
import { requestApproval, requiresHumanApproval } from "./approval.js";
import {
  runFactChecks,
  isContrarian,
  publishedAfterMarketOpened,
  failsProjectionCheck,
  failsStatPeriodCheck,
  failsNonEventCheck,
  failsExternalNovelty,
  failsExactSubjectDeterministic,
  failsAbsenceAsProofCheck,
  failsReleaseMarketCheck,
  failsMinimumValueDeterministic,
  failsExtremeOddsConfirmingCheck,
  failsSameMarketCooldown,
  failsDirectionalSignalCheck,
  sameDirectionOnly,
  type FactCheckName,
} from "./factChecks.js";
import {
  evaluateQualifyMode,
  isPrecisionMode,
  QUALIFY_DAILY_CAP,
  syncQualifyMode,
} from "./qualifyMode.js";
import {
  isPdfUrl,
  sanitizeSubmitLinksAndFiles,
} from "../sources/judgeReadability.js";
import { candidateIdempotencyKey } from "../utils/idempotency.js";
import {
  buildCleanFallbackQueryPlan,
  fetchMainstreamNewsHeadlines,
  fetchSanitizedPage,
  isAllowedEvidenceDomain,
  isOfficialPrimaryDomain,
  searchBreakingNews,
  SERPER_NEWS_CATEGORIES,
  searchWeb,
  validateSearchQuery,
  verifiedSiteDomainsForMarket,
  type SearchResult,
} from "../sources/search.js";
import {
  buildReleaseRaceNote,
  containsUnfilledPlaceholder,
} from "./prewrittenNotes.js";
import {
  detectReleaseEventFromPayload,
  evaluateReleaseTimestamp,
  shouldSkipLateReleaseEvent,
} from "../sources/recipes/softwareReleases.js";
import type { HostGuard } from "../sources/hostGuard.js";
import { officialUrlFor } from "./releaseCalendar.js";
import { buildAlertEmbed, buildSubmissionEmbed, DiscordNotifier } from "../notify/discord.js";
import { formatAlertHtml, TelegramNotifier } from "../notify/telegram.js";
import type {
  CompetitionMarket,
  Direction,
  EvidenceCandidate,
  MarketRanking,
  OfficialApiResult,
  ScoreCandidate,
} from "../types.js";

export interface ResearchDeps {
  db: DelphiDb;
  cfg: Config;
  delphi?: DelphiEvidenceClient;
  deepseek?: DeepSeekClient;
  router?: ProviderRouter;
  discord?: DiscordNotifier;
  telegram?: TelegramNotifier;
}

/** Market recipes whose evidence goes stale fast — pre-submit re-check applies. */
const REALTIME_RECIPES = new Set(["river", "weather_metar", "grid_energy"]);
const STALE_REALTIME_MS = 4 * 60 * 60 * 1000;

/**
 * Reader/writer model call — BOTH route through router.writeJson
 * (subq > groq > openrouter > deepseek). Returns the data plus which
 * provider produced it (writerProvider for the checker self-check rule).
 * No router and no direct DeepSeek client -> null (fail closed).
 */
async function readerJson<T>(
  deps: ResearchDeps,
  prompt: string,
  label: string,
  mode: QuotaMode = "background",
  subqOpts?: {
    task?: "query-plan" | "extract";
    fullPrompt?: string;
    marketAddress?: string;
  },
): Promise<T | null> {
  const r = await writerJson<T>(deps, prompt, label, subqOpts?.marketAddress, {
    mode,
    task: subqOpts?.task,
    fullPrompt: subqOpts?.fullPrompt,
  });
  return r?.data ?? null;
}

/** Writer-model call: router.writeJson, else direct DeepSeek client. */
async function writerJson<T>(
  deps: ResearchDeps,
  prompt: string,
  label: string,
  marketAddress?: string,
  opts: { mode?: QuotaMode; task?: "query-plan" | "extract"; fullPrompt?: string } = {},
): Promise<{ data: T; provider: string } | null> {
  if (deps.router) {
    try {
      const r = await deps.router.writeJson<T>(prompt, {
        label,
        mode: opts.mode,
        task: opts.task,
        fullPrompt: opts.fullPrompt,
        marketAddress,
      });
      return { data: r.data, provider: r.provider };
    } catch {
      return null;
    }
  }
  if (!deps.deepseek) return null;
  try {
    const r = await deps.deepseek.generateJson<T>({
      prompt,
      thinking: "disabled",
      label,
    });
    return { data: r.data, provider: "deepseek" };
  } catch {
    return null;
  }
}

/**
 * Pre-submit re-check: entry-state re-verification + staleness guard for
 * real-time recipes (river/weather/grid data >4h old is re-fetched-worthy).
 */
export function preSubmitRecheck(
  market: CompetitionMarket,
  official: OfficialApiResult[],
  entry: { canSubmit: boolean; remainingOnMarket: number } | null,
): { ok: boolean; reason?: string } {
  if (entry && (!entry.canSubmit || entry.remainingOnMarket === 0)) {
    return {
      ok: false,
      reason: `entry-state revoked (canSubmit=${entry.canSubmit}, remaining=${entry.remainingOnMarket})`,
    };
  }
  const rules = parseMarketRules(market);
  if (REALTIME_RECIPES.has(rules.recipe)) {
    const freshest = official
      .map((o) => Date.parse(o.sourceUpdatedAtUtc ?? o.retrievedAtUtc))
      .filter(Number.isFinite)
      .sort((a, b) => b - a)[0];
    if (freshest !== undefined && Date.now() - freshest > STALE_REALTIME_MS) {
      return {
        ok: false,
        reason: `stale real-time data (${Math.round((Date.now() - freshest) / 3600e3)}h old > 4h for ${rules.recipe})`,
      };
    }
  }
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Fresh-data rebuild — every submission re-fetches official data + rewrites
// the note right before it goes live, so timestamps/readings/CSVs are never
// stale by the time the judge sees them.
// ---------------------------------------------------------------------------

/**
 * Last-line dead-market check run right before EVERY submit path:
 * banned Rhine/Pegelonline, closed evidence, or a drained judgement pot.
 * Returns the block reason, or null when safe to proceed.
 */
export function deadMarketBlockReason(
  market: CompetitionMarket,
  nowMs = Date.now(),
): string | null {
  if (isRhinePegelonlineMarket(market)) return "rhine_pegelonline";
  if (!market.evidenceOpen || market.status !== "open") return "dead_market";
  if (Number(market.potsRemaining.judgement) <= 0) {
    // Contested Final-3h settlement sniper stays live on a drained judgement
    // pot — the intact settlement pot still pays a winning submission.
    const cutoffMs = Date.parse(market.evidenceCutoffAt);
    const hoursToCutoff = (cutoffMs - nowMs) / 3600e3;
    const contestedFinal3h =
      hoursToCutoff > 0 &&
      hoursToCutoff <= 3 &&
      market.odds.yes >= 0.2 &&
      market.odds.yes <= 0.8 &&
      Number(market.potsRemaining.settlement ?? "0") > 0;
    if (!contestedFinal3h) return "pot_empty";
  }
  const cutoffMs = Date.parse(market.evidenceCutoffAt);
  if (Number.isFinite(cutoffMs) && nowMs >= cutoffMs) {
    return "past_evidence_cutoff";
  }
  return null;
}

/**
 * Tier-1 Alpha candidate — the 4 fast-lane conditions that may spend the
 * held-back final hourly slot before RESERVE_RELEASE_MINUTE_UTC:
 *   1. brand-new $20 market (<15m old, untouched pot)
 *   2. 60s RSS / pot-shock / sniper trigger flag
 *   3. official-PDF finding (queueFlag "pdf" or a .pdf sourceUrl)
 *   4. Final-3h settlement-pot sniper
 */
export function isTier1AlphaCandidate(
  candidate: { queueFlag?: string | null; sourceUrl?: string | null },
  market: CompetitionMarket | null,
  opts: { nowMs?: number; marketSubmissionsCount?: number } = {},
): boolean {
  const nowMs = opts.nowMs ?? Date.now();
  if (
    market &&
    market.listedAt &&
    nowMs - Date.parse(market.listedAt) <= 15 * 60_000 &&
    Number(market.pots.judgement) >= 20_000_000 &&
    Number(market.potsRemaining.judgement) >= Number(market.pots.judgement)
  ) {
    return true;
  }
  if (
    candidate.queueFlag === "sniper" ||
    candidate.queueFlag === "rss" ||
    candidate.queueFlag === "pot_shock"
  ) {
    return true;
  }
  if (
    candidate.queueFlag === "pdf" ||
    (candidate.sourceUrl != null && isPdfUrl(candidate.sourceUrl))
  ) {
    return true;
  }
  if (
    candidate.queueFlag === "settlement_sniper" ||
    (market !== null &&
      isFinal3hSettlementSniper(market, {
        nowMs,
        existingSubmissionsOnMarket: opts.marketSubmissionsCount ?? 0,
      }))
  ) {
    return true;
  }
  return false;
}

export interface SubmitCandidateLike {
  direction: Direction | null;
  note?: string | null;
  claim?: string | null;
  sourceUrl?: string | null;
  sourceType?: string | null;
  filePath?: string | null;
  /** Qualify-mode candidate: bypasses ONLY the zero-pay yield guard. */
  qualifyMode?: boolean;
  /** Candidate row creation time — fresh-skip needs the mint timestamp. */
  createdAt?: string;
  /** The checker provider that passed this candidate originally — a
   *  rebuild re-check must run the SAME checker, never a second model. */
  checkerProvider?: string | null;
  /** Release-race fast path: the candidate was minted seconds ago from an
   *  API payload that just changed — re-fetching the whole recipe before
   *  submit is redundant latency, so skip straight to the note. */
  skipOfficialRefetch?: boolean;
}

export interface RebuildFreshResult {
  ok: boolean;
  reason?: string;
  directionFlipped?: boolean;
  note?: string;
  summaryOneLine?: string;
  filePath?: string;
  official: OfficialApiResult[];
}

/**
 * Rebuild evidence from FRESH data immediately before a live submit:
 * 1. Re-check entry-state + hourly limits.
 * 2. For official-API markets: re-fetch, regenerate the CSV, verify the
 *    inferred direction still matches (abort + direction_flipped on flip),
 *    and rewrite the note via the DeepSeek writer (thinking disabled).
 * 3. On fetch failure, fall back only when the existing artifact is <4h old;
 *    stale realtime data aborts the submit.
 */
export async function rebuildFreshBeforeSubmit(
  market: CompetitionMarket,
  candidate: SubmitCandidateLike,
  deps: ResearchDeps,
): Promise<RebuildFreshResult> {
  const official: OfficialApiResult[] = [];

  // 0. Hard dead-market gate (incl. past_evidence_cutoff).
  const deadReason = deadMarketBlockReason(market);
  if (deadReason) return { ok: false, official, reason: deadReason };

  // Note-integrity lock — a queued note with fetch-error admissions or
  // site-chrome text can never reach the wire.
  const preIntegrity = failsNoteIntegrityCheck(candidate.note);
  if (preIntegrity) {
    return { ok: false, official, reason: `noteIntegrity:${preIntegrity}` };
  }

  // 1. Live entry-state + limits re-check.
  let entry:
    | Awaited<ReturnType<DelphiEvidenceClient["getEntryState"]>>
    | null = null;
  if (deps.delphi && !deps.cfg.dryRun) {
    entry = await deps.delphi.getEntryState(market.address).catch(() => null);
    if (entry && (!entry.data.canSubmit || entry.data.remainingOnMarket === 0)) {
      return {
        ok: false,
        official,
        reason: `entry-state revoked (canSubmit=${entry.data.canSubmit}, remaining=${entry.data.remainingOnMarket})`,
      };
    }
    if (
      entry &&
      Number(
        (entry.data as { judgementPotRemainingBaseUnits?: string })
          .judgementPotRemainingBaseUnits ?? "0",
      ) <= 0
    ) {
      // An intact settlement pot still pays: untouched 0-sub markets and
      // Final-3h settlement snipers submit against settlement, not judgement.
      const settlementPot = Number(
        market.potsRemaining.settlement ?? market.pots.settlement ?? "0",
      );
      const untouchedOrSniper =
        deps.db.totalSubmissionsOnMarket(market.address) === 0 ||
        isFinal3hSettlementSniper(market, {
          nowMs: Date.now(),
          existingSubmissionsOnMarket: deps.db.totalSubmissionsOnMarket(
            market.address,
          ),
        });
      if (!(settlementPot > 0 && untouchedOrSniper)) {
        return { ok: false, official, reason: "pot_empty" };
      }
    }
    const limits = await deps.delphi.getLimits().catch(() => null);
    if (limits) await checkStanding(deps, limits.data);
    if (limits && limits.data.submitsLeftThisHour <= 0) {
      return { ok: false, official, reason: "no submits left this hour" };
    }
  }

  if (candidate.skipOfficialRefetch || !hasOfficialApiMatch(market)) {
    return {
      ok: true,
      official,
      note: candidate.note ?? undefined,
      filePath: candidate.filePath ?? undefined,
    };
  }

  // 2. Re-fetch official data + regenerate CSV.
  let fresh: OfficialApiResult[] = [];
  try {
    fresh = await fetchOfficialEvidence(market, deps.cfg.artifactsDir, {
      db: deps.db,
      cfg: deps.cfg,
      router: deps.router,
    });
    fresh = fresh.filter((o) => o.summary && !o.summary.startsWith("Fetcher error"));
  } catch {
    fresh = [];
  }

  const rules = parseMarketRules(market);
  if (!fresh.length) {
    // Fetch failed — fall back only when the existing artifact is still fresh.
    const artifactMs = candidate.filePath ? statAgeMs(candidate.filePath) : null;
    const stale =
      REALTIME_RECIPES.has(rules.recipe) &&
      (artifactMs === null || artifactMs > STALE_REALTIME_MS);
    if (stale) {
      await alertTelegram(
        deps,
        `⚠️ Submit aborted — official API fetch failed and ${rules.recipe} data is stale (>4h). Will retry next cycle.`,
      );
      return { ok: false, official, reason: "official fetch failed + stale data" };
    }
    return {
      ok: true,
      official,
      note: candidate.note ?? undefined,
      filePath: candidate.filePath ?? undefined,
      reason: "official fetch failed — reused fresh-enough artifact",
    };
  }
  official.push(...fresh);

  // 3. Direction consistency: fresh numbers must still support the locked
  //    direction — abort + flip-lock the market when they don't.
  const best = fresh.find((o) => o.csvPath) ?? fresh[0];
  const inferred = inferDirection(market, best);
  const locked =
    deps.db.getChosenDirection(market.address) ??
    (deps.db.totalSubmissionsOnMarket(market.address) === 0
      ? (deps.db.getState(
          `estimated_direction_${market.address}`,
        ) as Direction | null)
      : null);
  const expected = locked ?? candidate.direction;
  if (inferred && expected && inferred !== expected) {
    deps.db.setDirectionFlipped(market.address);
    await alertTelegram(
      deps,
      `🔀 Direction FLIPPED on ${market.question.slice(0, 80)} — fresh ${best.fetcher} ` +
        `data now implies ${inferred.toUpperCase()} vs locked ${expected.toUpperCase()}. ` +
        `Submit aborted; market locked out.`,
    );
    return {
      ok: false,
      official,
      directionFlipped: true,
      reason: `fresh data implies ${inferred} vs locked ${expected}`,
    };
  }

  // 3b. Fresh-skip: a candidate minted <2 min ago on an unchanged official
  //     feed (sourceUpdatedAtUtc not newer than its createdAt, or the same
  //     reading) needs NO note rewrite and NO second LLM check — the same
  //     fact was just written and checked once. Deterministic guards only.
  const createdMs = Date.parse(candidate.createdAt ?? "");
  const srcUpdatedMs = Date.parse(best.sourceUpdatedAtUtc ?? "");
  const sameReading =
    Number.isFinite(createdMs) &&
    Date.now() - createdMs < 2 * 60_000 &&
    (!Number.isFinite(srcUpdatedMs) || srcUpdatedMs <= createdMs);
  if (sameReading) {
    if (candidate.note && containsUnfilledPlaceholder(candidate.note)) {
      return { ok: false, official, reason: "unfilled_placeholder" };
    }
    const recheck = preSubmitRecheck(market, fresh, entry?.data ?? null);
    if (!recheck.ok) return { ok: false, official, reason: recheck.reason };
    return {
      ok: true,
      official,
      note: candidate.note ?? undefined,
      filePath: best.csvPath ?? candidate.filePath ?? undefined,
      reason: "fresh <2m candidate on unchanged feed — skipped rewrite",
    };
  }

  // 4. Rewrite the note from the fresh data (thinking disabled) + neutrality.
  const csvPath = best.csvPath ?? fresh.find((o) => o.csvPath)?.csvPath;
  const freshCandidate: EvidenceCandidate = {
    claim: best.summary,
    dateUtc: best.sourceUpdatedAtUtc ?? best.retrievedAtUtc,
    direction: (expected ?? inferred ?? "yes") as Direction,
    sourceUrl: best.sourceUrl,
    sourceTitle: best.title,
    publisher: best.publisher,
    originalQuote: "",
    englishQuote: "",
    isLocalLanguage: false,
    appearsInDataSources: false,
    appearsInMainstreamNews: false,
    passesPreFilter: true,
    preFilterReason: "fresh rebuild before submit",
    mathSummary: best.mathSummary ?? "",
  };
  const noteRes = await writerJson<NoteResponse>(
    deps,
    buildNoteWriterPrompt(market, freshCandidate, csvPreviewFor(csvPath)),
    "rebuild-note",
    market.address,
  );
  const neutral = noteRes?.data.note
    ? checkNeutralWording(noteRes.data.note)
    : { safe: false };
  const note =
    noteRes?.data.note && neutral.safe
      ? trimNoteToSentence(noteRes.data.note, 1500)
      : undefined;

  // A rewritten note must still pass every deterministic precision gate —
  // never submit a rebuild that reintroduces absence, wrong-doc chrome,
  // boilerplate, or unverified release claims. Full runFactChecks re-runs
  // on the rewritten text so the submit queue can never carry a stale pass.
  if (note) {
    const fcCandidate = {
      claim: best.summary,
      dateUtc: best.sourceUpdatedAtUtc ?? best.retrievedAtUtc,
      direction: (expected ?? candidate.direction ?? "yes") as Direction,
      sourceUrl: best.sourceUrl,
      sourceType: best.fetcher,
      note,
      // The official summary IS the fetched source text behind this
      // candidate — lets the HARD source_supports_fact check verify it.
      sourceExcerpt: best.summary,
    };
    const detReasons: FactCheckName[] = [];
    if (failsExactSubjectDeterministic(market, fcCandidate)) {
      detReasons.push("matchesExactSubject");
    }
    if (failsAbsenceAsProofCheck(market, fcCandidate)) {
      detReasons.push("noAbsenceAsProof");
    }
    if (failsReleaseMarketCheck(market, fcCandidate)) {
      detReasons.push("releaseMarketProof");
    }
    if (failsMinimumValueDeterministic(market, fcCandidate)) {
      detReasons.push("passesMinimumValue");
    }
    if (detReasons.length) {
      return {
        ok: false,
        official,
        reason: `rebuilt note failed gates: ${detReasons.join(", ")}`,
      };
    }
    const fc = await runFactChecks(
      {
        db: deps.db,
        router: deps.router,
        mode: "background",
        precisionMode: isPrecisionMode(deps.db.qualificationCounts()),
        writerProvider: noteRes?.provider,
        // Single-checker rebuild: the SAME checker that passed the note
        // originally re-checks it — never a second model fallback.
        onlyCheckerProvider:
          candidate.checkerProvider === "gemini_lite" ||
          candidate.checkerProvider === "deepseek"
            ? candidate.checkerProvider
            : undefined,
      },
      market,
      fcCandidate,
    );
    if (!fc.pass) {
      return {
        ok: false,
        official,
        reason: `post-rebuild fact-check fail: ${fc.failed.join(", ")}`,
      };
    }
  }

  return {
    ok: true,
    official,
    note: note ?? candidate.note ?? undefined,
    summaryOneLine: noteRes?.data.summaryOneLine,
    filePath: csvPath ?? candidate.filePath ?? undefined,
  };
}

function statAgeMs(path: string): number | null {
  try {
    return Date.now() - statSync(path).mtimeMs;
  } catch {
    return null;
  }
}

async function alertTelegram(deps: ResearchDeps, msg: string): Promise<void> {
  await deps.telegram?.sendUrgent(formatAlertHtml({ title: "Fresh-data rebuild", detail: msg })).catch(() => false);
}

export interface SampleNote {
  marketQuestion: string;
  marketAddress: string;
  marketUrl: string;
  direction: string;
  candidate: EvidenceCandidate;
  note: string;
  summaryOneLine: string;
  scores: ScoreCandidate;
  csvPath?: string;
  csvPreview?: string;
  officialApiUsed?: string;
  /** Passed the DeepSeek adversarial-scorer quality gate. */
  gatePassed?: boolean;
}

export interface ResearchCycleResult {
  marketsConsidered: number;
  candidatesExtracted: number;
  notesWritten: number;
  submitted: number;
  samples: SampleNote[];
  log: string[];
}

interface QueryPlan {
  localLanguage?: string;
  localQueries?: string[];
  englishQueries?: string[];
  keyEntity?: string;
  targetThreshold?: string;
  officialDataAngles?: string[];
}

interface ExtractResponse {
  candidates?: EvidenceCandidate[];
}

interface NoteResponse {
  note: string;
  summaryOneLine?: string;
}

const MAX_MARKETS_PER_CYCLE = 20;
/** Diversity: at least this many slots per cycle go to non-river markets. */
const MAX_QUERIES_PER_MARKET = 3;
const MAX_PAGES_PER_MARKET = 4;
const MAX_CANDIDATES_PER_MARKET = 2;
const SUBMIT_MAX_ITEMS = 3; // note + links + files must be <= 3 items total
const UA = "cg-research-miner/1.0";

function csvPreviewFor(path?: string): string {
  if (!path) return "";
  try {
    return readFileSync(path, "utf8").split("\n").slice(0, 30).join("\n");
  } catch {
    return "";
  }
}

/**
 * Static quality gate: minOverall stays 8 (pillars >= 7). Account-level
 * safety is handled by auto_submit_paused, not by raising the bar.
 */
export function currentGateState(db: DelphiDb, marketAddress: string) {
  return {
    ...DEFAULT_QUALITY_GATE,
    chosenDirection: db.getChosenDirection(marketAddress),
  };
}

/** Fast plain-HTTP snippet (<=1500 chars) for the hard novelty pre-check. */
async function fetchDataSourceSnippet(
  url: string,
  db?: DelphiDb,
): Promise<string> {
  // 6h url_cache — dataSource snippets must not re-fetch every cycle.
  const cached = db?.getUrlCache(url, 6 * 3600e3);
  if (cached !== null && cached !== undefined) return cached;
  const res = await fetch(url, {
    headers: { "User-Agent": UA },
    signal: AbortSignal.timeout(8000),
    redirect: "follow",
  });
  if (!res.ok) return "";
  const html = await res.text();
  const snippet = sanitizeScrapedText(
    html
      .replace(/<script[\s\S]*?<\/script>/g, " ")
      .replace(/<style[\s\S]*?<\/style>/g, " ")
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .trim(),
  ).slice(0, 1500);
  if (snippet) db?.putUrlCache(url, snippet);
  return snippet;
}

/**
 * SHA-256 fingerprint of an official-API result's content — identical
 * payloads across polls must never re-enter the candidate pipeline.
 */
export function fingerprintOfficialResult(o: OfficialApiResult): string {
  return createHash("sha256")
    .update(
      `${o.fetcher}|${o.sourceUrl}|${o.sourceUpdatedAtUtc ?? ""}|${o.summary}|${o.mathSummary ?? ""}`,
    )
    .digest("hex");
}

const QUERY_PLAN_CACHE_TTL_MS = 6 * 3600_000;

interface LlmQueryPlan {
  localLanguage?: string;
  localQuery?: string;
  englishQuery?: string;
  upstreamQuery?: string;
  keyEntity?: string;
}

/**
 * Market query plan resolution — 6h SQLite cache first, then the FREE-only
 * LLM writer chain (writeFreeJson: subq/groq/openrouter, NEVER DeepSeek),
 * every returned query hard-validated through validateSearchQuery, and any
 * missing/invalid slot filled by the clean keyword-only fallback plan.
 */
export async function resolveMarketQueryPlan(
  market: CompetitionMarket,
  deps: ResearchDeps,
  lp: LocalPrimaryPlan | null,
  native: { hl: string; gl: string; lang?: string } | null,
  potDropping = false,
): Promise<QueryPlan> {
  const cached = deps.db.getCachedQueryPlan<QueryPlan>(
    market.address,
    QUERY_PLAN_CACHE_TTL_MS,
  );
  if (cached) return cached;

  const officialUrl = officialUrlFor(market);
  const allowed = verifiedSiteDomainsForMarket(market, officialUrl);
  // Recipe-emitted site: hosts are pre-verified code, not model output.
  const recipeAllowed = new Set(allowed);
  for (const q of lp?.queries ?? []) {
    for (const m of q.matchAll(/(?<![\w-])site:([^\s"]+)/gi)) {
      recipeAllowed.add(
        m[1]!.toLowerCase().replace(/^www\./, "").replace(/\/.*$/, ""),
      );
    }
  }

  const fallback = buildCleanFallbackQueryPlan(market, lp, native, officialUrl);
  let source = "fallback";
  let llm: LlmQueryPlan | null = null;
  if (deps.router?.writeFreeJson) {
    try {
      const r = await deps.router.writeFreeJson<LlmQueryPlan>(
        buildQueryPlanPrompt(market, potDropping),
        { task: "query-plan", label: "query-plan", mode: "background" },
      );
      llm = r.data;
      source = r.provider;
    } catch {
      llm = null;
    }
  }

  const localQueries: string[] = [];
  const pushLocal = (q: string | null | undefined, allow: Set<string>) => {
    const v = q ? validateSearchQuery(q, allow) : null;
    if (v && !localQueries.includes(v)) localQueries.push(v);
  };
  pushLocal(llm?.localQuery, allowed);
  for (const q of lp?.queries ?? []) pushLocal(q, recipeAllowed);
  for (const q of fallback.localQueries) pushLocal(q, recipeAllowed);

  const englishQueries: string[] = [];
  const pushEn = (q: string | null | undefined) => {
    const v = q ? validateSearchQuery(q, allowed) : null;
    if (v && !englishQueries.includes(v)) englishQueries.push(v);
  };
  pushEn(llm?.englishQuery);
  pushEn(llm?.upstreamQuery);
  for (const q of fallback.englishQueries) pushEn(q);

  const plan: QueryPlan = {
    localLanguage:
      llm?.localLanguage ?? lp?.sourceLanguage ?? native?.lang ?? "en",
    localQueries: localQueries.slice(0, 4),
    englishQueries: englishQueries.slice(0, 4),
    keyEntity: llm?.keyEntity?.trim() || fallback.keyEntity,
  };
  deps.db.putCachedQueryPlan(market.address, plan, source);
  return plan;
}

export async function gatherPrimaryContent(
  market: CompetitionMarket,
  plan: QueryPlan,
  official: OfficialApiResult[] | Promise<OfficialApiResult[]>,
  deps: ResearchDeps,
  lp: LocalPrimaryPlan | null = null,
  native?: { hl: string; gl: string } | null,
  opts: {
    mode?: QuotaMode;
    preEvent?: boolean;
    /** Filled with sha256(pageText.slice(0,20000)) per fetched URL so the
     *  caller can mark rejected-URL memory on deterministic rejects. */
    urlHashes?: Map<string, string>;
    /** Filled url -> [UPDATED_UTC:] stamp per fetched page. */
    updatedAtByUrl?: Map<string, string>;
    /** Filled url -> fetched page text (checker source_supports_fact input). */
    urlTexts?: Map<string, string>;
    /** Paid-search gate forwarded to searchWeb (top-20 EV / <=6h cutoff). */
    allowPaidSearch?: boolean;
    /** Pure direct-feed market: NEVER run searchWeb — the official API
     *  payload is the entire evidence bundle. */
    skipWebSearch?: boolean;
    /** Zero-second new-market blitz — official may still be in flight. */
    newMarketBlitz?: boolean;
    /** Brand-new market — arms Serper /news alongside web queries. */
    isNewMarket?: boolean;
    /** <=6h to cutoff — arms Serper /news at qdr:h. */
    isUrgentCutoff?: boolean;
    /** Scheduler hint to arm Serper /news for this pass. */
    useSerperNews?: boolean;
    /** Pot-drop/odds-shock trigger context — Serper /news qdr:h. */
    potShockContext?: string;
    /** Breaking official-feed item that fired this pass — fetched first. */
    rssTrigger?: {
      title: string;
      url: string;
      pubDate?: string;
      summary?: string;
    };
    /** PDF text extractor override (test injection). */
    extractPdfFn?: (buf: Buffer) => Promise<string>;
  } = {},
): Promise<string> {
  const officialP = Promise.resolve(official);
  const parts: string[] = [];
  if (opts.preEvent) {
    parts.push(
      "[PRE-EVENT WINDOW] This market's key event occurs AFTER the evidence " +
        "cutoff. Look ONLY for official pre-event primary data published " +
        "before cutoff (e.g. advance-poll turnout, official voter/ballot " +
        "counts, candidate withdrawals, published committee/officer reports, " +
        "preliminary official notices). Do not invent outcomes or projections.",
    );
  }
  if (opts.potShockContext) {
    parts.push(
      "[POT-DROP / ODDS-SHOCK FOLLOW-UP] " +
        opts.potShockContext +
        " — target the primary official record or counter-evidence; do NOT " +
        "duplicate whatever just moved the pot.",
    );
  }
  if (opts.rssTrigger?.url) {
    parts.push(
      `[BREAKING RSS ITEM] ${opts.rssTrigger.title}` +
        (opts.rssTrigger.pubDate
          ? ` (published ${opts.rssTrigger.pubDate})`
          : "") +
        `\nurl: ${opts.rssTrigger.url}` +
        (opts.rssTrigger.summary ? `\n${opts.rssTrigger.summary}` : ""),
    );
  }

  // Pure direct-feed markets stop here — the official API payload above is
  // the evidence; web search would only burn queries on a feed we already
  // hold.
  if (opts.skipWebSearch) {
    for (const o of await officialP) {
      parts.push(
        `[OFFICIAL API: ${o.fetcher}] ${o.title}\n${o.summary}\nsource: ${o.sourceUrl}` +
          (o.mathSummary ? `\ncalc: ${o.mathSummary}` : "") +
          (o.csvPath ? `\nattached CSV: ${o.csvPath}` : ""),
      );
    }
    return parts.join("\n\n---\n\n").slice(0, 30_000);
  }

  // Local-primary recipe: official-domain queries first, with Serper hl/gl
  // for native-language results, plus the recipe's extraction hint. Every
  // emitted query must pass the hard validator — recipe site: hosts are
  // pre-verified (they come from audited recipe code, not question text).
  const lpAllowed = verifiedSiteDomainsForMarket(
    market,
    officialUrlFor(market),
  );
  for (const q of lp?.queries ?? []) {
    for (const m of q.matchAll(/(?<![\w-])site:([^\s"]+)/gi)) {
      lpAllowed.add(
        m[1]!.toLowerCase().replace(/^www\./, "").replace(/\/.*$/, ""),
      );
    }
  }
  const lpQueries = (lp?.queries ?? [])
    .map((q) => validateSearchQuery(q, lpAllowed))
    .filter((q): q is string => q !== null)
    .slice(0, MAX_QUERIES_PER_MARKET);
  const planQueries = [...(plan.localQueries ?? []), ...(plan.englishQueries ?? [])];
  if (lp) {
    parts.push(
      `[PRIMARY-SOURCE RECIPE: ${lp.sourceType} (${lp.sourceLanguage})]\n${lp.hint}`,
    );
  }
  const results: SearchResult[] = [];
  // Freshness comes from the market's own listing date — listedAt drives
  // qdr:d / qdr:w + SearXNG time_range/after: inside searchWeb (the stale
  // month-wide window was removed; never re-add a per-query tbs override).
  const runQuery = async (q: string) => {
    try {
      results.push(
        ...(await searchWeb(q, deps.db, deps.cfg, {
          router: deps.router,
          hl: lp ? lp.hl : (native?.hl ?? undefined),
          gl: lp ? lp.gl : (native?.gl ?? undefined),
          listedAt: market.listedAt,
          mode: opts.mode,
          allowPaidSearch: opts.allowPaidSearch,
        })),
      );
    } catch {
      /* one bad query shouldn't kill the cycle */
    }
  };

  // Serper /news breaking-speed lane — arms on brand-new markets, <=6h
  // cutoffs, pot-shocks, and top-20 markets in fast-news categories; the
  // hour-recency window fires on shocks/cutoffs, day window elsewhere.
  const wantsBreakingNews =
    (Boolean(deps.cfg.serperApiKey) || Boolean(deps.cfg.tavilyApiKey)) &&
    (opts.newMarketBlitz === true ||
      opts.isNewMarket === true ||
      opts.isUrgentCutoff === true ||
      opts.useSerperNews === true ||
      Boolean(opts.potShockContext) ||
      (opts.allowPaidSearch === true &&
        SERPER_NEWS_CATEGORIES.has(market.category ?? "")));
  const newsBatch = wantsBreakingNews
    ? searchBreakingNews(
        plan.keyEntity ?? planQueries[0] ?? market.question.slice(0, 80),
        deps.db,
        deps.cfg,
        {
          hl: lp ? lp.hl : (native?.hl ?? undefined),
          gl: lp ? lp.gl : (native?.gl ?? undefined),
          tbs: opts.potShockContext || opts.isUrgentCutoff ? "qdr:h" : "qdr:d",
          mode: opts.mode,
        },
      )
        .then((rs) => {
          results.push(...rs);
        })
        .catch(() => {})
    : Promise.resolve();

  // Official-domain (site:-restricted) queries first — all in parallel; if
  // ALL of them come back empty, retry de-scoped so the official site is
  // still found by name.
  const lpResultCountBefore = results.length;
  await Promise.allSettled(lpQueries.map((q) => runQuery(q)));
  if (lp && results.length === lpResultCountBefore) {
    const broad = lpQueries
      .map((q) => q.replace(/site:\S+\s*/g, "").replace(/\s{2,}/g, " ").trim())
      .filter((q) => q.length > 10)
      .slice(0, 2);
    await Promise.allSettled(broad.map((q) => runQuery(q)));
  }
  const planCap = Math.max(1, MAX_QUERIES_PER_MARKET - Math.min(lpQueries.length, 2));
  await Promise.all([
    Promise.allSettled(planQueries.slice(0, planCap).map((q) => runQuery(q))),
    newsBatch,
  ]);
  // Official API payloads emit AFTER the search kickoff — a blitz pass
  // leaves the official fetch in flight while queries already run.
  for (const o of await officialP) {
    parts.push(
      `[OFFICIAL API: ${o.fetcher}] ${o.title}\n${o.summary}\nsource: ${o.sourceUrl}` +
        (o.mathSummary ? `\ncalc: ${o.mathSummary}` : "") +
        (o.csvPath ? `\nattached CSV: ${o.csvPath}` : ""),
    );
  }
  const seen = new Set<string>();
  const unique = results.filter((r) => {
    if (seen.has(r.url)) return false;
    seen.add(r.url);
    return true;
  });
  // Prefer deep dated/article/PDF paths over bare root homepages — landing
  // pages like `parlament.ch/index.htm` carry no evidence.
  const depth = (u: string): number => {
    try {
      const p = new URL(u).pathname;
      if (/\.(pdf|csv|xml)$/i.test(p)) return 3;
      if (/\/(index|home|start)?\.?(html?|php)?$/i.test(p) || p === "/") return 0;
      return /\d{4}/.test(p) ? 2 : 1;
    } catch {
      return 1;
    }
  };
  unique.sort((a, b) => depth(b.url) - depth(a.url));
  // The breaking official-feed item leads the fetch list — it is the
  // primary document that just fired this pass.
  if (
    opts.rssTrigger?.url &&
    !unique.some((u) => u.url === opts.rssTrigger!.url)
  ) {
    unique.unshift({
      title: opts.rssTrigger.title,
      url: opts.rssTrigger.url,
      snippet: opts.rssTrigger.summary ?? "",
      source: "searxng",
      publishedDate: opts.rssTrigger.pubDate,
    });
  }
  // Top pages fetched in parallel through the 6h url_cache
  // (fetchSanitizedPage sanitizes + caches — repeat cycles cost zero fetches).
  // 6h per-market rejected-URL skip — a URL that already failed for this
  // market (schedule-only page, unreadable, fact-check blocked) is never
  // re-fetched, re-extracted, or re-checked inside the TTL.
  const topPages = unique
    .filter((r) => !deps.db.isMarketUrlRejected(market.address, r.url))
    .slice(0, MAX_PAGES_PER_MARKET);
  const fetchPagesIntoParts = async (
    pages: SearchResult[],
  ): Promise<number> => {
    let usable = 0;
    // Bounded 4-way fetch fan-out — fast pages don't wait on a slow one,
    // and source hosts never see a burst beyond 4 concurrent requests.
    for (let off = 0; off < pages.length; off += MAX_PAGE_FETCH_CONCURRENCY) {
      const chunk = pages.slice(off, off + MAX_PAGE_FETCH_CONCURRENCY);
      const fetched = await Promise.allSettled(
        chunk.map((r) =>
          fetchSanitizedPage(r.url, deps.db, {
            artifactsDir: deps.cfg.artifactsDir,
            extractPdfFn: opts.extractPdfFn,
          }),
        ),
      );
    fetched.forEach((f, i) => {
      const r = chunk[i];
      const text = f.status === "fulfilled" ? f.value : "";
      // [UPDATED_UTC: iso] stamp from fetchSanitizedPage — carries the
      // page's post-listing update timestamp to the candidate.
      const updMatch = /^\[UPDATED_UTC:\s*([^\]\s]+)\]/.exec(text);
      if (r && updMatch && opts.updatedAtByUrl) {
        opts.updatedAtByUrl.set(r.url, updMatch[1]!);
      }
      if (text) {
        // Rejected-URL memory: same URL + same content hash was already
        // dropped by a deterministic gate — never re-extract a stale
        // pre-listing page. A changed page (new hash) passes through again.
        const hash = createHash("sha256")
          .update(text.slice(0, 20_000))
          .digest("hex");
        opts.urlHashes?.set(r.url, hash);
        opts.urlTexts?.set(r.url, text);
        if (deps.db.isUrlRejected(r.url, hash)) return;
      }
      // Only real readable bodies enter extraction — dead/474/JS-shell URLs
      // carry no evidence and must never appear as citable [PAGE] sources.
      if (text.length >= 250 && !isErrorOrBlockPageText(text)) {
        parts.push(`[PAGE ${r.url}]\n${text.slice(0, 8000)}`);
        usable += 1;
      }
    });
    }
    return usable;
  };
  const usablePages = await fetchPagesIntoParts(topPages);
  // Untouched-market blitz: a 0-submission open market that produced ZERO
  // usable pages from the past-24h pass gets ONE widened pass — top 2 plan
  // queries run `since market.listedAt` (skipping the 24h clamp) so a
  // starved market never leaves the sweep empty-handed.
  if (
    usablePages === 0 &&
    planQueries.length > 0 &&
    market.status === "open" &&
    deps.db.totalSubmissionsOnMarket(market.address) === 0
  ) {
    const tried = new Set(results.map((r) => r.url));
    const extra: SearchResult[] = [];
    await Promise.allSettled(
      planQueries.slice(0, 2).map(async (q) => {
        try {
          extra.push(
            ...(await searchWeb(q, deps.db, deps.cfg, {
              router: deps.router,
              hl: lp ? lp.hl : (native?.hl ?? undefined),
              gl: lp ? lp.gl : (native?.gl ?? undefined),
              listedAt: market.listedAt,
              mode: opts.mode,
              allowPaidSearch:
                opts.allowPaidSearch === true ||
                Boolean(deps.cfg.serperApiKey) ||
                Boolean(deps.cfg.tavilyApiKey),
              forceSinceListedAt: true,
            })),
          );
        } catch {
          /* one bad query shouldn't kill the rescue pass */
        }
      }),
    );
    const extraPages = extra
      .filter((r) => {
        if (tried.has(r.url)) return false;
        tried.add(r.url);
        return !deps.db.isMarketUrlRejected(market.address, r.url);
      })
      .slice(0, MAX_PAGES_PER_MARKET);
    await fetchPagesIntoParts(extraPages);
  }
  return parts.join("\n\n---\n\n").slice(0, 30_000);
}

/**
 * Infer preliminary direction from an official-API result's own numbers
 * vs the market threshold. Returns null when it can't — the DeepSeek
 * writer/scorer then derives direction purely from the data.
 */
export function inferDirection(
  market: CompetitionMarket,
  official: OfficialApiResult,
): Direction | null {
  const q = market.question;
  const under = /under|below|less than|fewer|lower|at most|no more than|drop below/i.test(q);
  const over = /over|above|exceed|at least|reach|higher|more than|≥|>=|surpass/i.test(q);
  if (!under && !over) return null;

  const text = `${official.summary} ${official.mathSummary ?? ""}`;
  let valueVsThreshold: number | null = null;
  const delta = /delta\s+(-?\d+(?:\.\d+)?)/i.exec(text);
  if (delta) valueVsThreshold = Number(delta[1]);
  else {
    const pct = /(\d+(?:\.\d+)?)%\s*of models\s*([≥≤])/i.exec(text);
    if (pct) {
      const crossing = Number(pct[1]) >= 50;
      // "models ≥ T" crossing means value above threshold; "≤" means below.
      const above = pct[2] === "≥" ? crossing : !crossing;
      valueVsThreshold = above ? 1 : -1;
    }
  }
  if (valueVsThreshold === null || valueVsThreshold === 0) return null;
  const aboveThreshold = valueVsThreshold > 0;
  return under ? (aboveThreshold ? "no" : "yes") : aboveThreshold ? "yes" : "no";
}

/**
 * ANY `restricted` flag -> halt the daemon's write path immediately:
 * pause the scheduler AND auto-submit, then fire an instant urgent alert.
 * /resume in Telegram clears paused + auto_submit_paused + the $0 streak.
 */
async function alertRestricted(
  deps: ResearchDeps,
  reasons?: string[],
): Promise<void> {
  deps.db.setState("auto_submit_paused", "1");
  deps.db.setState("paused", "1");
  const msg =
    "Account standing tier became RESTRICTED — auto-submit paused and daemon halted. " +
    `Reasons: ${reasons?.length ? reasons.join(", ") : "not provided"}. ` +
    "Send /resume on Telegram to clear after review.";
  await deps.discord
    ?.postAlert(buildAlertEmbed("Restricted tier — paused", msg))
    .catch(() => false);
  await deps.telegram
    ?.sendUrgent(
      formatAlertHtml({ title: "Restricted tier — auto-submit paused", detail: msg }),
    )
    .catch(() => false);
}

/**
 * Read standing.tier + restrictedReasons out of a /v1/limits or
 * /entry-state payload. Returns the tier ("standard" when absent) and
 * pauses + alerts on any restricted flag.
 */
export async function checkStanding(
  deps: ResearchDeps,
  data: unknown,
): Promise<string> {
  const d = (data ?? {}) as {
    standing?: {
      tier?: string;
      restrictedReasons?: string[];
      strikes?: { inWindow?: number; windowSeconds?: number; blockAt?: number };
      yield?: { value?: number; judgedPairs?: number };
    };
    tier?: string;
    restricted?: boolean;
    restrictedReasons?: string[];
    duplicateRefundsLeft?: number;
  };
  const tier =
    d.standing?.tier ?? d.tier ?? (d.restricted ? "restricted" : "standard");
  const reasons = d.standing?.restrictedReasons ?? d.restrictedReasons;
  const prev = deps.db.getState("standing_tier");
  deps.db.setState("standing_tier", tier);
  if (tier === "restricted" && prev !== "restricted") {
    await alertRestricted(deps, reasons);
  }
  // Duplicate-refund budget (10/24h): server count wins; fall back to our
  // local 24h duplicate-verdict tally.
  const dupUsed24h =
    d.duplicateRefundsLeft !== undefined
      ? Math.max(0, 10 - Number(d.duplicateRefundsLeft))
      : deps.db.duplicatesInLast24h();
  deps.db.setState("dup_used_24h", String(dupUsed24h));
  if (d.duplicateRefundsLeft !== undefined) {
    deps.db.setState("dup_refunds_left", String(d.duplicateRefundsLeft));
  } else {
    deps.db.setState("dup_refunds_left", String(10 - dupUsed24h));
  }
  // Rolling-20-pair yield — ALERT ONLY (never throttles, never bumps
  // thresholds): one deduped Telegram alert per 24h when judgedPairs >= 5
  // and the rolling yield goes negative.
  if (d.standing?.yield) {
    const yv = Number(d.standing.yield.value);
    const pairs = Number(d.standing.yield.judgedPairs);
    if (Number.isFinite(yv) && Number.isFinite(pairs)) {
      const prevYield = Number(deps.db.getState("rolling_yield_value") ?? "NaN");
      deps.db.setState("rolling_yield_prev",
        Number.isFinite(prevYield) ? String(prevYield) : "");
      deps.db.setState("rolling_yield_value", String(yv));
      deps.db.setState("rolling_yield_pairs", String(pairs));
      if (pairs >= 5 && yv < 0) {
        const alerted = deps.db.getState("yield_below_zero_alerted_at");
        if (!alerted || Date.now() - Date.parse(alerted) > 24 * 3600e3) {
          deps.db.setState(
            "yield_below_zero_alerted_at",
            new Date().toISOString(),
          );
          await deps.telegram
            ?.sendUrgent(
              `⚠️ Rolling yield below 0 (${yv.toFixed(4)} over ${pairs} pairs) ` +
                `— alert only, not throttling.`,
            )
            .catch(() => false);
        }
      }
    }
  }
  // 8-strike auto-stop — server strike window vs our own rejected rows.
  await updateStrikeCount(deps, d.standing?.strikes?.inWindow);
  return tier;
}

/**
 * Auto-submit pauses at STRIKE_AUTO_STOP_LIMIT strikes in 24h — Delphi's
 * hard ban is 10, so 8 leaves headroom for a human review. Fires ONE urgent
 * alert per 24h.
 */
export const STRIKE_AUTO_STOP_LIMIT = 8;

export async function updateStrikeCount(
  deps: Pick<ResearchDeps, "db" | "telegram">,
  serverInWindow?: number,
): Promise<number> {
  const strikes24h = Math.max(serverInWindow ?? 0, deps.db.strikesInLast24h());
  deps.db.setState("strikes_24h", String(strikes24h));
  if (strikes24h >= STRIKE_AUTO_STOP_LIMIT) {
    deps.db.setState("auto_submit_paused", "1");
    if (!deps.db.getState("strike_stop_at")) {
      deps.db.setState("strike_stop_at", new Date().toISOString());
    }
    const alertedAt = deps.db.getState("strike_stop_alerted_at");
    const alertDue =
      !alertedAt || Date.now() - Date.parse(alertedAt) > 24 * 3600e3;
    if (alertDue) {
      deps.db.setState("strike_stop_alerted_at", new Date().toISOString());
      await deps.telegram
        ?.sendUrgent(
          `🛑 Auto-submit stopped: ${strikes24h}/${STRIKE_AUTO_STOP_LIMIT} strikes in 24h ` +
            `(Delphi ban threshold is 10). Send /resume after review.`,
        )
        .catch(() => false);
    }
  }
  return strikes24h;
}

/** Auto-submit is allowed only when the account is clean and unpaused. */
export function autoSubmitAllowed(db: DelphiDb): boolean {
  return (
    db.getState("standing_tier") !== "restricted" &&
    db.getState("auto_submit_paused") !== "1" &&
    db.strikesInLast24h() < STRIKE_AUTO_STOP_LIMIT
  );
}

function pendingCard(
  market: CompetitionMarket,
  direction: Direction,
  scores: ScoreCandidate,
) {
  return buildSubmissionEmbed({
    question: market.question,
    marketUrl: market.delphiUrl,
    direction,
    score: {
      overall: scores.overall,
      novelty: scores.novelty,
      relevance: scores.relevance,
      sourceStrength: scores.sourceStrength,
    },
    state: { kind: "queued" },
  });
}

/**
 * Runs one research pass over ranked markets. When `collectSamples` is set,
 * stops after that many fully-scored sample notes and returns them without
 * submitting (the Delphi client independently hard-blocks submits in dry-run).
 */
const escapeHtml = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export type FastPathKind =
  | "structured"
  | "hedged_subq"
  | "hedged_groq"
  | "standard";

/**
 * <2s deterministic fast-path — a verified structured official feed is
 * already the exact evidence the judge needs, so the note is built with
 * zero writer/checker LLM calls. Returns null whenever the payload is not
 * a clean directional reading (the caller falls back to the LLM path).
 */
export function buildStructuredFastNote(
  market: CompetitionMarket,
  official: OfficialApiResult,
): {
  claim: string;
  note: string;
  direction: Direction;
  dateUtc: string;
  sourceUrl: string;
  sourceType: string;
  summaryOneLine: string;
} | null {
  if (official.contextOnly) return null;
  if (!official.summary || isFetcherErrorText(official.summary)) return null;
  const summary = official.summary;
  const stamp = official.sourceUpdatedAtUtc ?? official.retrievedAtUtc;

  let direction: Direction | null = null;
  switch (official.fetcher) {
    case "software-release-pipeline": {
      const negated = /not yet|no matching|0 matching/i.test(summary);
      if (
        !negated &&
        (official.materialDelta === true ||
          /published|released|tag/i.test(summary))
      ) {
        direction = "yes";
      }
      break;
    }
    case "wikipedia-siteinfo": {
      const num = (re: RegExp): number | null => {
        const m = re.exec(summary);
        return m ? Number(m[1]!.replace(/,/g, "")) : null;
      };
      const gap = num(/gap to [\d,]+\s*=\s*(-?[\d,]+)/i);
      const avg14 = num(/14d=\s*([\d.]+)/i);
      const requiredPerDay = num(/required rate\s*([\d.]+)\/day/i);
      if (gap !== null && gap <= 0) direction = "yes";
      else if (avg14 !== null && requiredPerDay !== null) {
        direction = avg14 >= requiredPerDay ? "yes" : "no";
      }
      break;
    }
    case "usdm":
    case "metar": {
      if (official.materialDelta !== true) return null;
      if (/currently\s+MET\b/i.test(summary)) direction = "yes";
      else if (/currently\s+not\s+met\b/i.test(summary)) direction = "no";
      break;
    }
    default:
      return null;
  }
  if (!direction) return null;

  // Threshold-gap-math first: the fetcher summary already leads with the
  // exact verified reading vs the market threshold — keep it sentence 1.
  const cleanSummary = summary.replace(/\.+$/, "");
  const math = official.mathSummary?.trim().replace(/\.+$/, "");
  const note = trimNoteToSentence(
    `${cleanSummary}. ` +
      (math && !cleanSummary.includes(math) ? `${math}. ` : "") +
      `"${cleanSummary}" — ${official.publisher}, verified ${stamp} UTC. ` +
      `Direct source: ${official.sourceUrl}.`,
    1500,
  );
  if (!checkNeutralWording(note).safe) return null;
  if (failsNoteIntegrityCheck(note)) return null;
  const claim = (summary.split(/[.;]\s*/)[0] ?? summary).slice(0, 300);
  return {
    claim,
    note,
    direction,
    dateUtc: stamp,
    sourceUrl: official.sourceUrl,
    sourceType: official.fetcher,
    summaryOneLine: claim,
  };
}

export interface ResearchCycleOpts {
  collectSamples?: number;
  sampleMinOverall?: number;
  /** Early-stop counts only DISTINCT markets passing DS + second opinion. */
  maxMarkets?: number;
  limits?: { submitsLeftThisHour: number; submitsPerHour: number };
  /**
   * Express sniper pass (new listing / release-calendar trigger): queued
   * candidates jump the submit queue with the +1000 sniper flag.
   */
  sniper?: boolean;
  /**
   * Qualification safety net (persisted in bot_state, synced by
   * syncQualifyMode): relaxes ONLY the external yield gates — raced-feed
   * staleness and external novelty — while every safety/accuracy check
   * stays ON. Candidates that needed the relaxation are tagged
   * qualify_mode and capped at QUALIFY_DAILY_CAP submits/day.
   */
  qualifyMode?: boolean;
  /** Research workers run in parallel (shared provider rate limiters). */
  concurrency?: number;
  /**
   * Paid-search gate (Serper/Tavily/Grounding credits). Default: only
   * sniper passes or <=6h urgent-cutoff markets may spend; the scheduler
   * also enables it for the top-20 highest-EV markets.
   */
  allowPaidSearch?: boolean;
  /**
   * Zero-second new-market blitz (scheduler priority-200 trigger):
   * official APIs, Serper /news, and SearXNG queries run fully in
   * parallel on the fallback keyword plan — no serialized LLM planning.
   */
  newMarketBlitz?: boolean;
  /** Scheduler hint to arm Serper /news for this pass. */
  useSerperNews?: boolean;
  /** Pot-drop / odds-shock trigger context (scheduler priority-160). */
  potShockContext?: string;
  /** Breaking official RSS/Atom item that fired this pass. */
  rssTrigger?: {
    title: string;
    url: string;
    pubDate?: string;
    summary?: string;
  };
  /** Tier-1 queue flag stamped onto passing candidates from the trigger. */
  tier1QueueFlag?: "sniper" | "rss" | "pot_shock" | "settlement_sniper";
  /** PDF text extractor override (test injection). */
  extractPdfFn?: (buf: Buffer) => Promise<string>;
}

export async function runResearchCycle(
  ranked: { market: CompetitionMarket; ranking: MarketRanking }[],
  deps: ResearchDeps,
  opts: ResearchCycleOpts = {},
): Promise<ResearchCycleResult> {
  const out: ResearchCycleResult = {
    marketsConsidered: 0,
    candidatesExtracted: 0,
    notesWritten: 0,
    submitted: 0,
    samples: [],
    log: [],
  };
  const note = (s: string) => out.log.push(s);
  const live = !deps.cfg.dryRun && !!deps.delphi;

  const maxMarkets = opts.maxMarkets ?? MAX_MARKETS_PER_CYCLE;
  // Skip markets that already have an active pending/held approval so we
  // never queue duplicate approvals for the same market.
  const approvalBlocked = ranked.filter((r) =>
    deps.db.hasActiveApproval(r.market.address),
  );
  if (approvalBlocked.length > 0) {
    note(
      `[cycle] ${approvalBlocked.length} market(s) skipped: active pending/held approval`,
    );
  }
  const available = ranked.filter(
    (r) => !deps.db.hasActiveApproval(r.market.address),
  );
  const batch = available.slice(0, maxMarkets);

  const sampleLimitHit = () =>
    !!opts.collectSamples &&
    out.samples.filter(
      (s) => s.scores.overall >= (opts.sampleMinOverall ?? 0),
    ).length >= opts.collectSamples;

  // Release/new-listing sniper passes may dip into each provider's 50%
  // sniper reserve; background sweeps stop at the background cap.
  const quotaMode: QuotaMode = opts.sniper ? "sniper" : "background";

  const processOne = async (
    item: { market: CompetitionMarket; ranking: MarketRanking },
  ): Promise<void> => {
    const { market, ranking } = item;
    const discoveredAtMs = Date.now();
    out.marketsConsidered++;
    deps.db.touchLastResearched(market.address);
    // Anti-re-search cooldown bookkeeping: only set once the market gets
    // past the early skip gates and actually runs the research body.
    let ranResearch = false;
    let foundNewEvidence = false;
    try {
      // 0. No flip-flop: markets where high-confidence evidence contradicted
      //    our locked direction are permanently locked out.
      if (deps.db.isDirectionFlipped(market.address)) {
        note(`[${market.address}] skip: direction_flipped — locked out`);
        return;
      }
      // 0b. Dead-market gate: banned/closed/empty-pot/past-cutoff markets are
      //     never researched (wastes quota on evidence that can never submit).
      const deadReason = deadMarketBlockReason(market);
      if (deadReason) {
        note(`[${market.address}] skip: ${deadReason}`);
        return;
      }
      const rulesSpec = parseMarketRules(market);
      const lp = matchLocalPrimary(market);
      // Native-language fallback: every non-English market gets hl/gl even
      // without a dedicated recipe.
      const native = lp ? null : detectNativeLanguage(market);
      const potDropping = ranking.potDropping === true;
      const secondShot = ranking.secondShot === true;

      // 0a. Live gate: entry state + account tier.
      if (live) {
        const entry = await deps.delphi!.getEntryState(market.address).catch(() => null);
        if (entry) {
          const standing = (entry.data as {
            standing?: { tier?: string; restrictedReasons?: string[] };
          }).standing;
          const tier =
            standing?.tier ??
            (entry.data as { tier?: string }).tier ??
            (entry.data.restricted ? "restricted" : "standard");
          const prevTier = deps.db.getState("standing_tier");
          deps.db.setState("standing_tier", tier);
          if (tier === "restricted" && prevTier !== "restricted") {
            await alertRestricted(deps, standing?.restrictedReasons);
          }
          if (!entry.data.canSubmit || entry.data.remainingOnMarket === 0) {
            note(
              `[${market.address}] skip: canSubmit=${entry.data.canSubmit} ` +
                `remainingOnMarket=${entry.data.remainingOnMarket}`,
            );
            return;
          }
          if (
            Number(
              (entry.data as { judgementPotRemainingBaseUnits?: string })
                .judgementPotRemainingBaseUnits ?? "0",
            ) <= 0
          ) {
            note(`[${market.address}] skip: pot_empty`);
            return;
          }
        }
      }

      ranResearch = true; // past the early gates — this cycle counts.

      // 1. Official APIs — strongest, cheapest evidence first. Pure
      //    direct-feed markets (METAR/USDM/Wikipedia/grid/SWPC/release)
      //    additionally skip the votes-gov-local fetcher, whose internal
      //      searchWeb calls would defeat the zero-web-search routing.
      const pureFeed = isPureDirectFeedMarket(market);
      let officialFetchedAt = Date.now();
      const allowPaidSearch =
        opts.allowPaidSearch ??
        (opts.sniper === true || ranking.isUrgentCutoff === true);
      // Blitz launches the official fetch immediately and resolves it
      // lazily — searches run fully in parallel instead of serializing
      // behind the slowest fetcher.
      const fpP = fetchOfficialEvidence(
        market,
        deps.cfg.artifactsDir,
        {
          db: deps.db,
          cfg: deps.cfg,
          router: deps.router,
          mode: quotaMode,
        },
        pureFeed ? { skipFetchers: new Set(["votes-gov-local"]) } : undefined,
      ).then((official) => {
        // Persist the recipe's expected-release estimate so sourceWatcher's
        // nearExpectedRelease 5s cadence is driven by live milestone data.
        const expectedUtc = official.find((o) => o.expectedReleaseUtc)
          ?.expectedReleaseUtc;
        if (expectedUtc) {
          deps.db.setState(
            `release_expected_utc_${market.address}`,
            expectedUtc,
          );
        }
        // Track source freshness — a newer timestamp feeds the +150 ranking
        // boost next cycle. The payload fingerprint also detects an
        // UNCHANGED API body: identical responses are filtered out below so
        // they never reach the extractor or burn an LLM call again.
        const changedFetchers = new Set<string>();
        for (const o of official) {
          const updated = o.sourceUpdatedAtUtc ?? o.retrievedAtUtc;
          if (updated) {
            const f = deps.db.touchSourceFreshness(
              market.address,
              o.fetcher,
              updated,
              fingerprintOfficialResult(o),
            );
            if (f.changed) changedFetchers.add(o.fetcher);
            if (f.isNewer && f.previous !== null) {
              note(
                `[${market.address}] source freshened: ${o.fetcher} ${f.previous} -> ${updated}`,
              );
            }
          }
        }
        // Unchanged official payloads are dropped before they can generate
        // a duplicate candidate — a routine noon re-poll of the same
        // numbers is not new evidence.
        return {
          official,
          freshOfficial: official.filter((o) =>
            changedFetchers.has(o.fetcher),
          ),
        };
      });

      // Pre-event hint + page maps are needed by both paths — compute
      // before the blitz branch launches its early gather.
      const preEvent =
        deps.db.nextReleaseForMarket(market.address)?.snipeMode ===
          "pre_event" ||
        (Number.isFinite(Date.parse(market.closesAt)) &&
          Number.isFinite(Date.parse(market.evidenceCutoffAt)) &&
          Date.parse(market.closesAt) > Date.parse(market.evidenceCutoffAt));
      const urlHashes = new Map<string, string>();
      const updatedAtByUrl = new Map<string, string>();
      const urlTexts = new Map<string, string>();

      let plan!: QueryPlan;
      let primaryContent!: string;
      if (opts.newMarketBlitz) {
        // Zero-second blitz: official + Serper /news + SearXNG all in
        // flight at once on the keyword plan — no serialized LLM planning.
        plan = buildCleanFallbackQueryPlan(
          market,
          lp,
          native,
          officialUrlFor(market),
        );
        primaryContent = await gatherPrimaryContent(
          market,
          plan,
          fpP.then((x) => x.freshOfficial),
          deps,
          lp,
          native,
          {
            mode: quotaMode,
            preEvent,
            urlHashes,
            updatedAtByUrl,
            urlTexts,
            allowPaidSearch: true,
            newMarketBlitz: true,
            isNewMarket: true,
            isUrgentCutoff: ranking.isUrgentCutoff,
            useSerperNews: opts.useSerperNews,
            potShockContext: opts.potShockContext,
            rssTrigger: opts.rssTrigger,
            extractPdfFn: opts.extractPdfFn,
          },
        );
      }

      const { official, freshOfficial } = await fpP;
      // Estimated-direction lock: a verified official-API reading vs the
      // market threshold fixes the side even before our first submit —
      // settlement netting makes hedged opposite-direction notes a loss.
      // A newer official reading may re-set it; nothing else may.
      const bestOfficial = official.find((o) => o.csvPath) ?? official[0];
      const estimatedDir = bestOfficial
        ? inferDirection(market, bestOfficial)
        : null;
      if (estimatedDir) {
        deps.db.setState(
          `estimated_direction_${market.address}`,
          estimatedDir,
        );
      }

      if (!opts.newMarketBlitz) {
        // 2. Query plan — pure direct-feed markets need ZERO search queries:
        //    the official API payload IS the evidence, so LLM planning and
        //    web search are both skipped. Everything else resolves a cached
        //    6h LLM plan (free providers only) with the keyword fallback.
        plan = pureFeed
          ? buildCleanFallbackQueryPlan(market, lp, native, officialUrlFor(market))
          : await resolveMarketQueryPlan(market, deps, lp, native, potDropping);
      }

      // 3. Novelty context: mainstream headlines + real dataSource snippets +
      //    own submissions (local DB AND server-side, to never self-duplicate).
      const keyEntity = plan.keyEntity ?? market.question.slice(0, 80);
      const headlines = await fetchMainstreamNewsHeadlines(keyEntity, deps.db).catch(
        () => [] as string[],
      );

      const dsParts: string[] = [];
      for (const u of (market.dataSources ?? []).slice(0, 2)) {
        const snippet = await fetchDataSourceSnippet(u, deps.db).catch(() => "");
        dsParts.push(snippet ? `[${u}]\n${snippet}` : `- ${u}`);
      }
      for (const u of (market.dataSources ?? []).slice(2)) dsParts.push(`- ${u}`);
      const dataSourcesSnippets = dsParts.join("\n\n");

      const ownNotesList = deps.db.getCandidateNotesForMarket(market.address);
      if (live) {
        const serverSubs = await deps.delphi!
          .listSubmissions({ market: market.address, limit: 20 })
          .catch(() => null);
        for (const s of serverSubs?.data.items ?? []) {
          if (s.note) ownNotesList.push(s.note);
        }
      }
      const ownNotes = ownNotesList.join("\n---\n");

      // 3b. STRUCTURED FAST PATH — a verified structured official feed
      //     (GitHub release/tag, Wikipedia siteinfo, USDM, METAR) becomes
      //     a deterministic note: 0 writer LLM calls, 0 Playwright, <2s.
      if (live && autoSubmitAllowed(deps.db) && !requiresHumanApproval(deps.db)) {
        let structuredDone = false;
        for (const o of freshOfficial) {
          const built = buildStructuredFastNote(market, o);
          if (!built) continue;
          const fastFc = await runFactChecks(
            {
              db: deps.db,
              router: deps.router,
              mainstreamHeadlines: async () => headlines,
              mode: quotaMode,
              qualifyMode: opts.qualifyMode === true,
              precisionMode: isPrecisionMode(deps.db.qualificationCounts()),
              knownMarketNotes: ownNotesList,
              dataSourcesSnippets,
              writerProvider: "deterministic",
            },
            market,
            {
              claim: built.claim,
              dateUtc: built.dateUtc,
              direction: built.direction,
              sourceUrl: built.sourceUrl,
              sourceType: built.sourceType,
              note: built.note,
              materialDelta: o.materialDelta === true,
              sourceExcerpt: [o.title, o.summary, o.mathSummary]
                .filter(Boolean)
                .join(" | "),
            },
          );
          if (!fastFc.pass) continue;
          const candId = deps.db.insertCandidate({
            marketAddress: market.address,
            claim: built.claim,
            direction: fastFc.direction,
            sourceUrl: built.sourceUrl,
            sourceTitle: o.title,
            note: built.note,
            status: "queued_ready",
            attachmentPath: o.csvPath,
            sourceType: built.sourceType,
            sourceLanguage: "en",
            queuePriority:
              ranking.score + ranking.judgementRemainingUsd + 500,
            queueFlag:
              opts.tier1QueueFlag ??
              (ranking.isSettlementSniper ? "settlement_sniper" : "sniper"),
          });
          deps.db.setCandidateIdempotencyKey(
            candId,
            candidateIdempotencyKey(candId, market.address, built.note),
          );
          deps.db.setCandidateRationale(
            candId,
            JSON.stringify({
              fastPath: "structured",
              discoveredAtMs,
              dateUtc: built.dateUtc,
              sourceExcerpt: o.summary,
              materialDelta: o.materialDelta === true,
            }),
          );
          structuredDone = true;
          foundNewEvidence = true;
          out.candidatesExtracted++;
          out.notesWritten++;
          note(
            `[${market.address}] structured fast-path -> queued_ready (${o.fetcher})`,
          );
          break;
        }
        if (structuredDone) {
          void drainSubmitQueue(deps).catch(() => undefined);
          return;
        }
      }

      // 4. Gather primary content — localPrimary official-domain queries
      //    run FIRST (SearXNG -> Serper hl/gl -> Tavily -> Grounding -> RSS),
      //    then the generic plan queries fill the rest. Markets whose key
      //    event lands after the evidence cutoff get the pre-event hint.
      //    (Blitz passes already gathered in parallel above.)
      if (!opts.newMarketBlitz) {
        primaryContent = await gatherPrimaryContent(
          market,
          plan,
          freshOfficial,
          deps,
          lp,
          native,
          {
            mode: quotaMode,
            preEvent,
            urlHashes,
            updatedAtByUrl,
            urlTexts,
            allowPaidSearch,
            skipWebSearch: pureFeed !== null,
            isNewMarket: ranking.isNewMarket,
            isUrgentCutoff: ranking.isUrgentCutoff,
            useSerperNews: opts.useSerperNews,
            potShockContext: opts.potShockContext,
            rssTrigger: opts.rssTrigger,
            extractPdfFn: opts.extractPdfFn,
          },
        );
      }

      // Self-report coverage gaps: a non-pure-feed market that found no
      // usable page text AND no changed official payload is a query-plan
      // failure we need to see. Markets that DO get data clear any prior
      // gap record.
      const hasUsableEvidence = urlTexts.size > 0 || official.length > 0;
      if (hasUsableEvidence) {
        const raw = deps.db.getState("coverage_gaps_json");
        if (raw && raw.includes(market.address)) {
          try {
            const gaps = JSON.parse(raw) as Record<string, unknown>;
            delete gaps[market.address];
            deps.db.setState("coverage_gaps_json", JSON.stringify(gaps));
          } catch {
            /* corrupt state — leave it */
          }
        }
      } else if (pureFeed === null) {
        const gapQueries = [
          ...(plan.localQueries ?? []),
          ...(plan.englishQueries ?? []),
        ];
        note(
          `[coverage-gap] market=${market.address} cat=${market.category} ` +
            `queries=${JSON.stringify(gapQueries)} ` +
            `q="${market.question.slice(0, 60)}"`,
        );
        try {
          const gaps = JSON.parse(
            deps.db.getState("coverage_gaps_json") ?? "{}",
          ) as Record<string, unknown>;
          gaps[market.address] = {
            question: market.question,
            category: market.category,
            queries: gapQueries,
            at: new Date().toISOString(),
          };
          deps.db.setState("coverage_gaps_json", JSON.stringify(gaps));
        } catch {
          /* state write is best-effort */
        }
      }

      // 5. Extract + novelty pre-filter (reader chain). Never burn an LLM
      //    call on an empty/near-empty page bundle.
      // Tier-1 breaking triggers get ONE hedged extract+write call — SubQ
      // immediately, Groq racing in after 4s — producing candidates with
      // their notes already written (skips the second writer LLM call).
      const isTier1Breaking =
        opts.newMarketBlitz === true ||
        Boolean(opts.rssTrigger) ||
        Boolean(opts.potShockContext) ||
        opts.tier1QueueFlag === "settlement_sniper" ||
        ranking.isSettlementSniper === true ||
        (ranking.isNewMarket === true && ranking.judgementRemainingUsd >= 19.99);
      let fastPath: FastPathKind = "standard";
      let candidates: EvidenceCandidate[] = [];
      if (primaryContent.trim().length < 40) {
        note(
          `[${market.address}] extract skipped: no primary content (${primaryContent.trim().length} chars)`,
        );
      } else {
        if (isTier1Breaking && deps.router?.writeHedgedJson) {
          const isNonEnglish =
            /[\u0400-\u05ff\u0600-\u06ff\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/.test(
              primaryContent,
            ) ||
            ((plan.localLanguage ?? "en").toLowerCase() !== "en");
          try {
            const hedged = await deps.router.writeHedgedJson<ExtractResponse>(
              buildFastExtractAndWritePrompt(
                market,
                primaryContent,
                dataSourcesSnippets,
                headlines.join("\n"),
                ownNotes,
                opts.qualifyMode === true,
              ),
              {
                label: "fast-extract-write",
                mode: quotaMode,
                task: "extract",
                marketAddress: market.address,
                allowGroqHedge: !isNonEnglish,
                fullPrompt:
                  deps.router.effectiveSubqMode?.() === "primary" ||
                  deps.router.effectiveSubqMode?.() === "shadow"
                    ? buildFastExtractAndWritePrompt(
                        market,
                        primaryContent,
                        dataSourcesSnippets,
                        headlines.join("\n"),
                        ownNotes,
                        opts.qualifyMode === true,
                        750_000,
                      )
                    : undefined,
                validate: (data) =>
                  Array.isArray((data as { candidates?: unknown })?.candidates),
              },
            );
            const raw = (Array.isArray(hedged.data)
              ? hedged.data
              : hedged.data.candidates ?? []) as EvidenceCandidate[];
            const usable = raw.filter(
              (c) =>
                c.passesPreFilter !== false &&
                !/hits across|primary pages fetched|targeted queries|pages fetched/i.test(
                  c.claim ?? "",
                ) &&
                !isFetcherErrorText(c.claim) &&
                !isFetcherErrorText(c.sourceTitle) &&
                typeof c.note === "string" &&
                c.note.trim().length > 0,
            );
            if (usable.length > 0) {
              candidates = usable;
              fastPath = hedged.fastPath;
              note(
                `[${market.address}] hedged extract+write: ${usable.length} candidate(s) via ${fastPath}`,
              );
            }
          } catch (e) {
            note(
              `[${market.address}] hedged extract+write failed (${e instanceof Error ? e.message : e}) — standard path`,
            );
          }
        }
        if (candidates.length === 0) {
        const res = await readerJson<ExtractResponse>(
          deps,
          buildExtractAndNoveltyPrompt(
            market,
            primaryContent,
            dataSourcesSnippets,
            headlines.join("\n"),
            ownNotes,
            opts.qualifyMode === true,
          ),
          "extract",
          quotaMode,
          {
            task: "extract",
            marketAddress: market.address,
            // Primary/shadow: SubQ gets the full ~750k-char page context
            // (shadow validates the same prompt primary would use) while
            // fallback providers keep the condensed ≤7.8k prompt.
            fullPrompt:
              deps.router?.effectiveSubqMode?.() === "primary" ||
              deps.router?.effectiveSubqMode?.() === "shadow"
                ? buildExtractAndNoveltyPrompt(
                    market,
                    primaryContent,
                    dataSourcesSnippets,
                    headlines.join("\n"),
                    ownNotes,
                    opts.qualifyMode === true,
                    750_000,
                  )
                : undefined,
          },
        );
        if (res) {
          const raw = (Array.isArray(res) ? res : res.candidates ?? []) as EvidenceCandidate[];
          candidates = raw.filter(
            (c) =>
              c.passesPreFilter !== false &&
              // Coverage/meta lines ("8 hits across 3 queries", "N primary
              // pages fetched") are gather stats, never evidence claims.
              !/hits across|primary pages fetched|targeted queries|pages fetched/i.test(
                c.claim ?? "",
              ) &&
              // Fetcher-error firewall: exception text / HTTP 4xx-5xx /
              // stack traces can NEVER enter drafting or submission.
              !isFetcherErrorText(c.claim) &&
              !isFetcherErrorText(c.sourceTitle),
          );
          // Carry the page's post-listing update stamp (Last-Modified /
          // dateModified) onto the candidate so publishedAfterMarketOpened
          // can honor an updated-old page.
          for (const c of candidates) {
            c.updatedAtUtc ??= c.sourceUrl
              ? (updatedAtByUrl.get(c.sourceUrl) ?? null)
              : null;
          }
        } else {
          note(`[${market.address}] extraction failed (all reader providers)`);
        }
        }
      }
      // Official-API computation candidate: always first when a fetcher
      // produced data — it out-scores web-sourced candidates (the dry-run's
      // dual-gate 8+ samples all came from this path).
      if (freshOfficial.length) {
        const best =
          freshOfficial.find((o) => o.csvPath && !o.contextOnly) ??
          freshOfficial.find((o) => !o.contextOnly);
        if (best && !candidates.some((c) => c.sourceUrl === best.sourceUrl)) {
          const inferred = inferDirection(market, best);
          candidates.unshift({
            claim: best.summary,
            // True publication/observation date — never fake it with the
            // fetch timestamp or a stale stat looks "published today".
            dateUtc: best.sourceUpdatedAtUtc ?? best.retrievedAtUtc,
            direction: inferred ?? "yes",
            sourceUrl: best.sourceUrl,
            sourceTitle: best.title,
            publisher: best.publisher,
            originalQuote: "",
            englishQuote: "",
            isLocalLanguage: false,
            appearsInDataSources: false,
            appearsInMainstreamNews: false,
            passesPreFilter: true,
            preFilterReason: inferred
              ? `primary official API computation (inferred direction: ${inferred})`
              : "primary official API computation (direction unknown — derive from numbers vs threshold)",
            mathSummary: best.mathSummary ?? "",
            sourceType: best.fetcher,
            sourceLanguage: "en",
          });
        }
      }
      // Learn-loop tagging: localPrimary recipe wins, else the official
      // fetcher whose URL backs the candidate.
      for (const c of candidates) {
        c.sourceType ??=
          lp?.sourceType ??
          official.find((o) => o.sourceUrl === c.sourceUrl)?.fetcher ??
          "web_search";
        // Real-source language inference beats any tag the extractor or
        // the market's jurisdiction guessed — an English article on a
        // foreign institution is "en" (the Knesset/ja mis-tag fix).
        c.sourceLanguage = inferSourceLanguage(
          c.sourceUrl,
          urlTexts.get(c.sourceUrl) ?? c.originalQuote ?? c.englishQuote,
          c.sourceLanguage ??
            lp?.sourceLanguage ??
            (c.isLocalLanguage ? plan.localLanguage : undefined) ??
            native?.lang,
        );
      }
      // Anti-ban: 4-gram near-duplicate of any note WE already submitted on
      // this market is blocked before it ever reaches the pre-check.
      const preDup = candidates.length;
      candidates = candidates.filter((c) => {
        const dup = ownNotesList.some((n) =>
          isNearDuplicateText(`${c.claim} ${c.englishQuote}`, n),
        );
        if (dup) {
          note(
            `[${market.address}] near-duplicate blocked vs own prior submission: ` +
              `${(c.claim ?? "").slice(0, 80)}`,
          );
        }
        return !dup;
      });
      if (preDup !== candidates.length) {
        out.candidatesExtracted -= preDup - candidates.length;
      }
      // Prioritize: odds-opportunity value first (contrarian/big-odds-shift
      // facts ALWAYS outrank already-priced-in confirmations), then
      // official-API backed or math-carrying candidates.
      const oddsOpp = (c: EvidenceCandidate) =>
        scoreOddsOpportunity({
          potRemainingUsd: ranking.judgementRemainingUsd,
          currentOddsYes: market.odds.yes,
          impliedProbYes: c.direction === "no" ? 0.15 : 0.85,
          confidence: 0.7,
          freshness: 1.0,
        });
      const pri = (c: EvidenceCandidate) =>
        (c.mathSummary ? 2 : 0) +
        (freshOfficial.some((o) => o.sourceUrl === c.sourceUrl) ? 1 : 0);
      candidates.sort((a, b) => {
        const d = oddsOpp(b) - oddsOpp(a);
        return d !== 0 ? d : pri(b) - pri(a);
      });
      out.candidatesExtracted += candidates.length;

      for (const candidate of candidates.slice(0, MAX_CANDIDATES_PER_MARKET)) {
        // Strict source-URL match only — Source A's CSV/summary must never
        // attach to a candidate citing Source B's URL.
        const matchedOfficial = freshOfficial.find(
          (o) => candidate.sourceUrl === o.sourceUrl,
        );
        const csvPath = matchedOfficial?.csvPath;
        const csvPreview = csvPreviewFor(csvPath);

        // 5b. Fast deterministic checks FIRST (zero-cost) — never spend
        //     DeepSeek tokens writing a note for a candidate that fails a
        //     binary check: fresh date, official primary domain, not a
        //     projection/forecast, and same-direction lock. Full 6-check
        //     runFactChecks runs after note-writer below.
        const detFailed: FactCheckName[] = [];
        if (!publishedAfterMarketOpened(market, candidate)) {
          detFailed.push("publishedAfterMarketOpened");
          // Rejected-URL memory — same page content must never re-enter
          // the extraction context on the next rotation pass.
          if (candidate.sourceUrl) {
            const h =
              urlHashes.get(candidate.sourceUrl) ??
              createHash("sha256")
                .update(`${candidate.sourceUrl}|${candidate.claim ?? ""}`)
                .digest("hex");
            deps.db.markUrlRejected(
              candidate.sourceUrl,
              h,
              "publishedAfterMarketOpened",
            );
          }
        }
        // Junk-source ban: social/blog/wiki/prediction-market/aggregator/
        // forecast junk is blocked outright. Official domains, organizers
        // AND credible press pass — a candidate's sourceUrl is NEVER
        // swapped to a different URL after extraction.
        if (!isAllowedEvidenceDomain(candidate.sourceUrl, market)) {
          detFailed.push("isOfficialPrimarySource");
        }
        if (failsProjectionCheck(market, candidate)) {
          detFailed.push("notProjectionOrOwnMath");
        }
        if (failsStatPeriodCheck(market, candidate)) {
          detFailed.push("matchesTargetStatPeriod");
        }
        if (failsNonEventCheck(candidate)) {
          detFailed.push("notNonEvent");
        }
        // Precision gates: admission/chrome/wrong-doc subject fails and
        // pre-deadline absence-as-proof never reach the note writer.
        if (failsExactSubjectDeterministic(market, candidate)) {
          detFailed.push("matchesExactSubject");
        }
        if (failsAbsenceAsProofCheck(market, candidate)) {
          detFailed.push("noAbsenceAsProof");
        }
        if (failsSameMarketCooldown(deps.db, market, candidate)) {
          detFailed.push("sameMarketCooldown");
        }
        if (!sameDirectionOnly(deps.db, market, candidate.direction ?? "yes")) {
          detFailed.push("sameDirectionOnly");
        }
        if (
          failsExtremeOddsConfirmingCheck(
            market,
            candidate.direction ?? "yes",
          )
        ) {
          detFailed.push("notExtremeOddsConfirming");
        }
        // Directional-signal gate — schedule-only, qualification/format-only,
        // >18h-early raw weather readings, and inconclusive admissions die
        // here before any writer or checker call is spent.
        if (failsDirectionalSignalCheck(market, candidate)) {
          detFailed.push("directionalSignal");
        }
        if (detFailed.length > 0) {
          deps.db.insertCandidate({
            marketAddress: market.address,
            claim: candidate.claim,
            sourceUrl: candidate.sourceUrl,
            sourceTitle: candidate.sourceTitle,
            status: "rejected_factcheck",
            attachmentPath: csvPath,
            sourceType: candidate.sourceType,
            sourceLanguage: candidate.sourceLanguage,
            blockReason: detFailed.join(", "),
          });
          // 6h per-market rejected-URL memory — a deterministically dead
          // page is never re-fetched for this market inside the TTL.
          // Official API/feed endpoints are never recorded.
          if (
            candidate.sourceUrl &&
            candidate.sourceUrl !== matchedOfficial?.sourceUrl &&
            !isOfficialLiveFeedSource(candidate.sourceType, candidate.sourceUrl) &&
            !(detFailed.length === 1 && detFailed[0] === "sameMarketCooldown")
          ) {
            deps.db.markMarketUrlRejected(
              market.address,
              candidate.sourceUrl,
              detFailed[0],
            );
          }
          note(
            `[${market.address}] deterministic fact-check dropped: ${detFailed.join(", ")}`,
          );
          continue;
        }

        // Candidate survived all deterministic gates — it moves forward to
        // the note writer / 6-check fact-checks, so this cycle found
        // actionable (possibly new) evidence.
        // SOURCE EXCERPT — the exact fetched body behind the cited URL is
        // what the checker's source_supports_fact must verify against. A
        // candidate whose source we cannot read can never be checked, so
        // it is dropped here before burning a writer/checker call.
        // Official-API candidates are backed by the fetcher's own structured
        // summary (often ~220 chars — never a fetched page body), so they get
        // a lighter readability bar and never a page refetch.
        const isOfficialApiBacked =
          !!matchedOfficial &&
          candidate.sourceUrl === matchedOfficial.sourceUrl;
        let sourceExcerpt = isOfficialApiBacked
          ? [matchedOfficial.title, matchedOfficial.summary, matchedOfficial.mathSummary]
              .filter(Boolean)
              .join(" | ")
          : (candidate.sourceUrl
              ? urlTexts.get(candidate.sourceUrl)
              : undefined) ?? null;
        const excerptMin = isOfficialApiBacked ? 40 : 250;
        if (
          !isOfficialApiBacked &&
          (!sourceExcerpt ||
            sourceExcerpt.length < excerptMin ||
            isErrorOrBlockPageText(sourceExcerpt)) &&
          candidate.sourceUrl &&
          /^https?:/i.test(candidate.sourceUrl)
        ) {
          try {
            sourceExcerpt =
              (await fetchSanitizedPage(candidate.sourceUrl, deps.db, {
                artifactsDir: deps.cfg.artifactsDir,
              })) || null;
            if (sourceExcerpt) {
              urlTexts.set(candidate.sourceUrl, sourceExcerpt);
            }
          } catch {
            sourceExcerpt = null;
          }
        }
        if (
          !sourceExcerpt ||
          sourceExcerpt.length < excerptMin ||
          isErrorOrBlockPageText(sourceExcerpt)
        ) {
          deps.db.insertCandidate({
            marketAddress: market.address,
            claim: candidate.claim,
            sourceUrl: candidate.sourceUrl,
            sourceTitle: candidate.sourceTitle,
            status: "rejected_factcheck",
            attachmentPath: csvPath,
            sourceType: candidate.sourceType,
            sourceLanguage: candidate.sourceLanguage,
            blockReason: "source_unreadable",
          });
          if (candidate.sourceUrl && !isOfficialApiBacked) {
            deps.db.markMarketUrlRejected(
              market.address,
              candidate.sourceUrl,
              "source_unreadable",
            );
          }
          note(
            `[${market.address}] dropped: source_unreadable (${candidate.sourceUrl ?? "no-url"})`,
          );
          continue;
        }

        // 6. Note writer — hedged fast-path candidates already carry the
        //    note from the SAME extract call; everyone else takes the
        //    dedicated writer (subq > groq > openrouter > deepseek).
        const preNote =
          typeof candidate.note === "string" ? candidate.note.trim() : "";
        const noteRes = preNote
          ? {
              data: {
                note: preNote,
                summaryOneLine: candidate.summaryOneLine ?? "",
              },
              provider: `fast_${fastPath}`,
              model: undefined as string | undefined,
            }
          : await writerJson<NoteResponse>(
              deps,
              buildNoteWriterPrompt(market, candidate, csvPreview, {
                potDropping,
                secondShot,
              }),
              "note-writer",
              market.address,
            );
        if (!noteRes?.data.note) continue;
        out.notesWritten++;
        const noteText = trimNoteToSentence(noteRes.data.note, 1500);
        // Fetcher-error firewall — a leaked exception/HTTP-error string can
        // NEVER be submitted as a note.
        if (isFetcherErrorText(noteText)) {
          console.log(`[fetcher-error] ${market.address} note contains error text — dropped`);
          continue;
        }

        // Deterministic neutral-wording screen — no judge-addressing or
        // pipeline vocabulary may survive into a submitted note.
        const neutral = checkNeutralWording(noteText);
        if (!neutral.safe) {
          note(
            `[${market.address}] neutral-wording rejected note: ${neutral.issues.join(", ")}`,
          );
          continue;
        }
        // Note-integrity lock — fetch-error admissions, site-chrome leaks,
        // internal prompt leaks, or invented statistics can NEVER be submitted.
        const integrity =
          failsNoteIntegrityCheck(noteText) ??
          failsUngroundedNumberCheck(
            noteText,
            sourceExcerpt,
            `${market.question}\n${market.resolutionCriteria ?? ""}`,
          );
        if (integrity) {
          deps.db.insertCandidate({
            marketAddress: market.address,
            claim: candidate.claim,
            sourceUrl: candidate.sourceUrl,
            sourceTitle: candidate.sourceTitle,
            status: "rejected_factcheck",
            sourceType: candidate.sourceType,
            sourceLanguage: candidate.sourceLanguage,
            blockReason: `noteIntegrity:${integrity}`,
          });
          if (candidate.sourceUrl && !isOfficialApiBacked) {
            deps.db.markMarketUrlRejected(
              market.address,
              candidate.sourceUrl,
              `noteIntegrity:${integrity}`,
            );
          }
          note(`[${market.address}] note-integrity dropped: ${integrity}`);
          continue;
        }

        // 7. FACT CHECKS — deterministic/factual binary gates replace all
        //    AI 1-10 scoring, second opinions, and 8.5/8.0 gates. ALL must
        //    pass -> submit immediately (queued_ready; the 3-min dispatcher
        //    drains up to 5/hr). No approval cards.
        const factRes = await runFactChecks(
          {
            db: deps.db,
            router: deps.router,
            mainstreamHeadlines: async () => headlines,
            mode: quotaMode,
            qualifyMode: opts.qualifyMode === true,
            precisionMode: isPrecisionMode(deps.db.qualificationCounts()),
            knownMarketNotes: ownNotesList,
            dataSourcesSnippets,
            writerProvider: noteRes.provider,
          },
          market,
          {
            claim: candidate.claim,
            dateUtc: candidate.dateUtc,
            direction: candidate.direction,
            sourceUrl: candidate.sourceUrl,
            sourceType: candidate.sourceType,
            note: noteText,
            updatedAtUtc: candidate.updatedAtUtc,
            materialDelta: candidate.materialDelta,
            sourceLanguage: candidate.sourceLanguage,
            // Fetched page text (or official-API summary) behind the cited
            // URL — powers the HARD source_supports_fact fabrication check.
            sourceExcerpt,
          },
        );
        const direction: Direction = factRes.direction;
        // Did this candidate pass ONLY because qualify mode relaxed the
        // external novelty gate? Strict-pass candidates stay normal (no
        // qualify flag, no daily-cap consumption); relaxed-only passers
        // are tagged qualify_mode so they count against the 6/day cap.
        const relaxedOnly =
          opts.qualifyMode === true &&
          factRes.pass &&
          (await failsExternalNovelty(
            { mainstreamHeadlines: async () => headlines },
            market,
            { claim: candidate.claim, note: noteText },
          ));
        // Contrarian facts sort first in the submit queue (+250) — a
        // priority hint, never a gate. Odds-opportunity value adds up to
        // +500 so big-shift facts jump above priced-in confirmations.
        const candFactMs = Math.max(
          Date.parse(candidate.dateUtc ?? "") || 0,
          Date.parse(candidate.updatedAtUtc ?? "") || 0,
        );
        const candAgeMs = Number.isFinite(candFactMs) ? Date.now() - candFactMs : Infinity;
        const isNichePrimary =
          (candidate.sourceLanguage && candidate.sourceLanguage !== "en") ||
          isOfficialPrimaryDomain(candidate.sourceUrl, market);
        const breakingBoost =
          isNichePrimary && candAgeMs < 4 * 3600e3
            ? 400
            : isNichePrimary && candAgeMs < 6 * 3600e3
              ? 250
              : 0;
        const queuePriority =
          ranking.score +
          (factRes.contrarian ? 250 : 0) +
          Math.min(
            600,
            Math.round(
              expectedMoveNats(
                market.odds.yes,
                direction === "no" ? 0.15 : 0.85,
              ) * 1500,
            ),
          ) +
          Math.min(
            500,
            scoreOddsOpportunity({
              potRemainingUsd: ranking.judgementRemainingUsd,
              currentOddsYes: market.odds.yes,
              impliedProbYes: direction === "no" ? 0.15 : 0.85,
              confidence: 0.7,
              freshness: 1.0,
            }) / 10,
          ) +
          (candidate.sourceLanguage && candidate.sourceLanguage !== "en"
            ? 300
            : 0) +
          breakingBoost +
          (opts.sniper || ranking.isNewMarket ? 1000 : 0) +
          // Untouched 0-submission market — jump the front of the queue.
          (deps.db.totalSubmissionsOnMarket(market.address) === 0 ? 500 : 0) +
          ranking.judgementRemainingUsd;
        const scores: ScoreCandidate = {
          novelty: 0,
          relevance: 0,
          sourceStrength: 0,
          overall: 0,
          direction,
          contradictsStrongOdds: factRes.contrarian,
          safetyPassed: true,
          // Persist the event-delta flag so drainSubmitQueue's same-market
          // cooldown can exempt a real new event on a 6h-covered market.
          rationale: JSON.stringify({
            materialDelta: candidate.materialDelta === true,
            fastPath,
            discoveredAtMs,
            dateUtc: candidate.dateUtc ?? null,
          }),
        };
        const candidateId = deps.db.insertCandidate({
          marketAddress: market.address,
          claim: candidate.claim,
          direction,
          sourceUrl: candidate.sourceUrl,
          sourceTitle: candidate.sourceTitle,
          sourceType: candidate.sourceType,
          sourceLanguage: candidate.sourceLanguage,
          note: noteText,
          scores,
          queuePriority,
          attachmentPath: csvPath,
          queueFlag:
            opts.tier1QueueFlag ??
            (opts.sniper || ranking.isNewMarket
              ? "sniper"
              : ranking.isSettlementSniper
                ? "settlement_sniper"
                : candidate.sourceUrl && isPdfUrl(candidate.sourceUrl)
                  ? "pdf"
                  : ranking.secondShot
                    ? "cutoff"
                    : relaxedOnly
                      ? "qualify"
                      : undefined),
          qualifyMode: relaxedOnly,
          checkerProvider: factRes.checkerProvider,
        });
        // Stable Idempotency-Key — retries/drains can never double-post.
        deps.db.setCandidateIdempotencyKey(
          candidateId,
          candidateIdempotencyKey(candidateId, market.address, noteText),
        );
        deps.db.setCandidateRationale(
          candidateId,
          JSON.stringify({
            fastPath,
            discoveredAtMs,
            dateUtc: candidate.dateUtc ?? null,
            sourceExcerpt: (sourceExcerpt ?? "").slice(0, 2500),
            materialDelta: candidate.materialDelta === true,
          }),
        );

        if (factRes.checkerUnavailable) {
          // Both checkers (Gemini + DeepSeek) down — NEVER submit. Back off
          // 2 minutes on a transient blip (far below the daily cap), or to
          // the next Gemini reset near/at cap — either way, only when the
          // cutoff still allows it with a margin; otherwise skip.
          const nowMs = Date.now();
          const retryAtMs = awaitingCheckerRetryMs(deps.db, nowMs);
          const cutoffMs = Date.parse(market.evidenceCutoffAt);
          const marginMs =
            retryAtMs - nowMs <= CHECKER_TRANSIENT_BACKOFF_MS
              ? 2 * 60_000
              : 15 * 60_000;
          if (retryAtMs + marginMs < cutoffMs) {
            deps.db.updateCandidateStatus(
              candidateId,
              "awaiting_checker",
              `awaiting_checker:${new Date(retryAtMs).toISOString()}`,
            );
            deps.db.setCandidateRationale(
              candidateId,
              JSON.stringify({
                writerProvider: noteRes.provider,
                dateUtc: candidate.dateUtc ?? null,
                sourceExcerpt: (sourceExcerpt ?? "").slice(0, 2500),
                materialDelta: candidate.materialDelta === true,
                fastPath,
                discoveredAtMs,
              }),
            );
            note(
              `[${market.address}] awaiting checker until ${new Date(retryAtMs).toISOString()}`,
            );
          } else {
            deps.db.updateCandidateStatus(
              candidateId,
              "skipped_checker_unavailable",
              "checker_past_cutoff",
            );
            note(`[${market.address}] skipped — no checker before cutoff`);
          }
          continue;
        }
        if (!factRes.pass) {
          deps.db.updateCandidateStatus(
            candidateId,
            "rejected_factcheck",
            factRes.failed.join(","),
          );
          if (
            candidate.sourceUrl &&
            candidate.sourceUrl !== matchedOfficial?.sourceUrl &&
            !isOfficialLiveFeedSource(candidate.sourceType, candidate.sourceUrl) &&
            !(factRes.failed.length === 1 && factRes.failed[0] === "sameMarketCooldown")
          ) {
            deps.db.markMarketUrlRejected(
              market.address,
              candidate.sourceUrl,
              factRes.failed[0] ?? "factcheck",
            );
          }
          note(
            `[${market.address}] fact-check blocked: ${factRes.failed.join(", ")}`,
          );
          continue;
        }
        foundNewEvidence = true; // a candidate PASSED runFactChecks
        deps.db.setState("last_qualifying_at", new Date().toISOString());

        out.samples.push({
          marketQuestion: market.question,
          marketAddress: market.address,
          marketUrl: market.delphiUrl,
          direction,
          candidate,
          note: noteText,
          summaryOneLine: noteRes.data.summaryOneLine ?? "",
          scores,
          csvPath,
          csvPreview,
          officialApiUsed: matchedOfficial?.fetcher,
          gatePassed: true,
        });
        if (sampleLimitHit()) return;

        // 8. All 6 checks pass -> SUBMIT IMMEDIATELY. A manual pause still
        //    holds the queue (blocked, not an approval card).
        if (!live) continue;
        if (!autoSubmitAllowed(deps.db) || requiresHumanApproval(deps.db)) {
          deps.db.updateCandidateStatus(candidateId, "blocked", "paused");
          note(`[${market.address}] fact-check pass held (submits paused)`);
          continue;
        }
        deps.db.updateCandidateStatus(candidateId, "queued_ready");
        note(
          `[${market.address}] queued_ready (all 6 checks pass` +
            `${factRes.contrarian ? ", contrarian +250" : ""}, priority ${queuePriority.toFixed(0)})`,
        );
        // Dispatch in seconds, not on the 3-minute timer — the in-flight
        // guard inside drainSubmitQueue keeps concurrent triggers safe.
        void drainSubmitQueue(deps).catch(() => undefined);
      }
    } catch (e) {
      note(`[${market.address}] cycle error: ${e instanceof Error ? e.message : e}`);
    } finally {
      // Anti-re-search cooldown: a full sweep that surfaced nothing new
      // backs the market off for 6h (or until its next release window);
      // early skips (canSubmit=false/pot_empty/direction_flipped) don't
      // touch the cooldown.
      if (ranResearch) {
        if (foundNewEvidence) deps.db.clearMarketNoNewEvidence(market.address);
        else deps.db.markMarketNoNewEvidence(market.address);
      }
    }
  };

  // Continuous parallel worker pool — N markets researched at a time, all
  // sharing ProviderRouter's per-provider RPM/TPM limiters.
  const queue = [...batch];
  const concurrency = Math.max(1, Math.min(opts.concurrency ?? 3, queue.length));
  const workers = Array.from({ length: concurrency }, async () => {
    while (queue.length > 0) {
      if (sampleLimitHit()) break;
      const item = queue.shift()!;
      await processOne(item);
    }
  });
  await Promise.all(workers);
  return out;
}

/**
 * 3-minute submit dispatcher — drains `queued_ready` (and legacy
 * `queued_reserve`) candidates into live submissions. Uses ALL hourly
 * slots: normal candidates may submit while `submitsLeftThisHour > 1`
 * before :35 UTC — ONE slot stays reserved for new-listing/release
 * snipers until `RESERVE_RELEASE_MINUTE_UTC`, then it's released to the
 * best queued candidate so no hourly slot is ever wasted.
 */
/**
 * Gemini-reset drain: once the checker quota resets (00:00 Pacific), re-run
 * runFactChecks on `awaiting_checker` candidates. Passers promote to
 * queued_ready and dispatch immediately; failures reject normally.
 */
/** Bounded page-fetch fan-out inside gatherPrimaryContent. */
export const MAX_PAGE_FETCH_CONCURRENCY = 4;

/** Candidates minted <3 minutes ago skip the pre-submit rebuild — they
 *  just passed the full check suite on data this fresh. */
export const FRESH_CANDIDATE_SKIP_REBUILD_MS = 3 * 60_000;

/** Transient checker outage backoff — retry in 2 minutes, not tomorrow. */
export const CHECKER_TRANSIENT_BACKOFF_MS = 2 * 60_000;

/**
 * When the consolidated checker is unavailable, how long to park an
 * `awaiting_checker` candidate: a short 2-minute retry while gemini_lite
 * is far below its daily cap (a 429 there is a rate blip), or the next
 * Gemini daily reset once usage is genuinely near/at the cap.
 */
export function awaitingCheckerRetryMs(
  db: Pick<DelphiDb, "serviceCountSince">,
  nowMs = Date.now(),
): number {
  const dayStartIso = new Date(
    providerDayStartMs("America/Los_Angeles", new Date(nowMs)),
  ).toISOString();
  const usedToday = db.serviceCountSince("gemini_lite", dayStartIso);
  const dailyCap = QUOTA_SPECS.gemini_lite.maxDailyCap;
  if (usedToday < Math.floor(dailyCap * 0.9)) {
    return nowMs + CHECKER_TRANSIENT_BACKOFF_MS;
  }
  return nextGeminiResetMs(nowMs);
}

export async function drainAwaitingChecker(deps: ResearchDeps): Promise<number> {
  if (!deps.router) return 0;
  const nowMs = Date.now();
  let promoted = 0;
  for (const c of deps.db.listAwaitingCheckerCandidates(20)) {
    const m = /^awaiting_checker:(\S+)/.exec(c.blockReason ?? "");
    const eligibleAfterMs = m ? Date.parse(m[1]!) : NaN;
    if (Number.isFinite(eligibleAfterMs) && nowMs < eligibleAfterMs) continue;
    const market = deps.db.getMarket(c.marketAddress);
    if (
      !market ||
      !market.evidenceOpen ||
      !c.note ||
      !c.direction ||
      Date.parse(market.evidenceCutoffAt) <= nowMs
    ) {
      deps.db.updateCandidateStatus(
        c.id,
        "skipped_checker_unavailable",
        "checker_past_cutoff",
      );
      continue;
    }
    let meta: {
      writerProvider?: string;
      dateUtc?: string | null;
      sourceExcerpt?: string;
    } = {};
    try {
      meta = JSON.parse(c.rationale ?? "{}");
    } catch {
      /* keep empty meta */
    }
    const fc = await runFactChecks(
      {
        db: deps.db,
        router: deps.router,
        precisionMode: isPrecisionMode(deps.db.qualificationCounts()),
        writerProvider: meta.writerProvider,
      },
      market,
      {
        claim: c.claim ?? undefined,
        dateUtc: meta.dateUtc ?? undefined,
        direction: c.direction,
        sourceUrl: c.sourceUrl,
        sourceType: c.sourceType,
        sourceLanguage: c.sourceLanguage ?? undefined,
        note: c.note,
        sourceExcerpt: meta.sourceExcerpt ?? null,
      },
    );
    if (fc.checkerUnavailable) {
      // Still down — park for another short backoff instead of tight-looping.
      deps.db.updateCandidateStatus(
        c.id,
        "awaiting_checker",
        `awaiting_checker:${new Date(awaitingCheckerRetryMs(deps.db, nowMs)).toISOString()}`,
      );
      continue;
    }
    if (!fc.pass) {
      deps.db.updateCandidateStatus(
        c.id,
        "rejected_factcheck",
        fc.failed.join(","),
      );
      continue;
    }
    deps.db.updateCandidateStatus(c.id, "queued_ready");
    promoted++;
  }
  if (promoted > 0) await drainSubmitQueue(deps).catch(() => 0);
  return promoted;
}

// ---------------------------------------------------------------------------
// Stuck-state watchdog — a candidate parked in awaiting_checker/drafting for
// >10 min gets ONE immediate re-check; still stuck on the next pass -> drop.
// ---------------------------------------------------------------------------

export const STUCK_CANDIDATE_MS = 10 * 60_000;

export async function watchdogStuckCandidates(
  deps: ResearchDeps,
  nowMs = Date.now(),
): Promise<{ requeued: number; promoted: number; dropped: number }> {
  const out = { requeued: 0, promoted: 0, dropped: 0 };
  for (const c of deps.db.listStuckCandidates(STUCK_CANDIDATE_MS, 20, nowMs)) {
    let meta: {
      writerProvider?: string;
      dateUtc?: string | null;
      watchdogRequeues?: number;
      sourceExcerpt?: string;
    } = {};
    try {
      meta = JSON.parse(c.rationale ?? "{}");
    } catch {
      /* keep empty meta */
    }
    if ((meta.watchdogRequeues ?? 0) >= 1) {
      deps.db.updateCandidateStatus(c.id, "stale", "watchdog_stuck_timeout");
      console.log(`[watchdog] dropped stuck candidate #${c.id} after 1 requeue`);
      out.dropped++;
      continue;
    }
    meta.watchdogRequeues = 1;
    deps.db.setCandidateRationale(c.id, JSON.stringify(meta));
    console.log(`[watchdog] requeuing stuck candidate #${c.id}`);
    out.requeued++;
    const market = deps.db.getMarket(c.marketAddress);
    if (!market) {
      deps.db.updateCandidateStatus(c.id, "stale", "watchdog_no_market");
      continue;
    }
    // Re-check NOW — ignore a far-future awaiting_checker sleep timestamp
    // whenever a checker is reachable.
    const fc = await runFactChecks(
      {
        db: deps.db,
        router: deps.router,
        precisionMode: isPrecisionMode(deps.db.qualificationCounts()),
        writerProvider: meta.writerProvider,
      },
      market,
      {
        claim: c.claim ?? undefined,
        dateUtc: meta.dateUtc ?? undefined,
        direction: c.direction ?? undefined,
        sourceUrl: c.sourceUrl,
        sourceType: c.sourceType,
        sourceLanguage: c.sourceLanguage ?? undefined,
        note: c.note,
        sourceExcerpt: meta.sourceExcerpt ?? null,
      },
    );
    if (fc.pass) {
      deps.db.updateCandidateStatus(c.id, "queued_ready");
      out.promoted++;
    } else if (fc.checkerUnavailable) {
      // Stays in awaiting_checker with watchdogRequeues=1 — dropped on the
      // next pass if still stuck.
    } else {
      deps.db.updateCandidateStatus(
        c.id,
        "rejected_factcheck",
        fc.failed.join(","),
      );
    }
  }
  if (out.promoted > 0) await drainSubmitQueue(deps).catch(() => 0);
  return out;
}

// Per-process in-flight guard — runResearchCycle fires an immediate drain
// on every queued_ready AND the 3-minute scheduler timer fires too; only
// one drain may run at a time so submits never race or double-send.
let drainRunning = false;
let drainPending: { deps: ResearchDeps; opts: { utcMinute?: number } } | null =
  null;

export async function drainSubmitQueue(
  deps: ResearchDeps,
  opts: { utcMinute?: number } = {},
): Promise<number> {
  if (!deps.delphi || deps.cfg.dryRun) return 0;
  if (drainRunning) {
    // Event-driven re-drain: a candidate that went queued_ready while a
    // drain is in flight is pushed the instant this drain finishes —
    // never held for the next scheduler tick.
    drainPending = { deps, opts };
    return 0;
  }
  drainRunning = true;
  try {
    let sent = 0;
    for (;;) {
      sent += await drainSubmitQueueInner(deps, opts);
      if (!drainPending) return sent;
      const next = drainPending;
      drainPending = null;
      deps = next.deps;
      opts = next.opts;
    }
  } finally {
    drainRunning = false;
  }
}

async function drainSubmitQueueInner(
  deps: ResearchDeps,
  opts: { utcMinute?: number } = {},
): Promise<number> {
  const delphi = deps.delphi!;
  const minute = opts.utcMinute ?? new Date().getUTCMinutes();

  let sent = 0;
  for (const c of deps.db.getQueuedReserveCandidates(8)) {
    if (!autoSubmitAllowed(deps.db) || requiresHumanApproval(deps.db)) break;
    const limits = await delphi.getLimits().catch(() => null);
    if (limits) await checkStanding(deps, limits.data);
    const left = limits?.data.submitsLeftThisHour ?? 0;
    if (left <= 0) break;

    const market = deps.db.getMarket(c.marketAddress);
    // 4+1 slot allocation: Slots 1–4 fire immediately for any passing
    // candidate; Slot 5 holds for Tier-1 Alpha fast lanes until
    // RESERVE_RELEASE_MINUTE_UTC (:48), then releases to the highest-
    // priority queued candidate so zero slots are wasted.
    const tier1Alpha = isTier1AlphaCandidate(c, market, {
      nowMs: Date.now(),
      marketSubmissionsCount: deps.db.totalSubmissionsOnMarket(
        c.marketAddress,
      ),
    });
    const reserveHold =
      !tier1Alpha && minute < RESERVE_RELEASE_MINUTE_UTC ? 1 : 0;
    if (left <= reserveHold) continue;
    if (!market || !market.evidenceOpen || !c.note || !c.direction) {
      deps.db.updateCandidateStatus(c.id, "stale");
      continue;
    }
    // Safety re-check: banned/empty/dead markets never reach the judge.
    const deadReason = deadMarketBlockReason(market);
    if (deadReason) {
      deps.db.updateCandidateStatus(c.id, "blocked", deadReason);
      continue;
    }
    // Qualify-mode candidates only dispatch while the safety net is active
    // and under its daily cap — normal candidates are never gated by it.
    if (c.qualifyMode) {
      const qEval = evaluateQualifyMode(
        deps.db.qualificationCounts(),
        Date.now(),
      );
      if (!qEval.active) {
        deps.db.updateCandidateStatus(c.id, "blocked", "qualify_mode_inactive");
        continue;
      }
      if (deps.db.qualifySubmitsToday() >= QUALIFY_DAILY_CAP) {
        deps.db.updateCandidateStatus(c.id, "blocked", "qualify_daily_cap");
        continue;
      }
    }
    if (failsExtremeOddsConfirmingCheck(market, c.direction)) {
      deps.db.updateCandidateStatus(
        c.id,
        "blocked",
        "notExtremeOddsConfirming",
      );
      continue;
    }
    const locked =
      deps.db.getChosenDirection(c.marketAddress) ??
      (deps.db.totalSubmissionsOnMarket(c.marketAddress) === 0
        ? (deps.db.getState(
            `estimated_direction_${c.marketAddress}`,
          ) as Direction | null)
        : null);
    if (locked && c.direction !== locked) {
      deps.db.updateCandidateStatus(c.id, "stale");
      continue;
    }

    // Rebuild from FRESH data right before submitting (entry-state + limits
    // re-check, fresh official fetch + CSV, direction-flip guard, new note).
    // A candidate minted <3 minutes ago just passed the full suite — the
    // rebuild would only add latency, so fresh candidates skip it (the
    // zero-cost safety checks above already re-ran).
    const candAgeMs = c.createdAt
      ? Math.max(0, Date.now() - Date.parse(c.createdAt))
      : Infinity;
    const rebuild = candAgeMs < FRESH_CANDIDATE_SKIP_REBUILD_MS
      ? { ok: true as const, official: [] }
      : await rebuildFreshBeforeSubmit(
      market,
      {
        direction: c.direction,
        note: c.note,
        claim: c.claim,
        sourceUrl: c.sourceUrl,
        sourceType: c.sourceType,
        filePath: c.attachmentPath,
        qualifyMode: c.qualifyMode,
        createdAt: c.createdAt,
        checkerProvider: c.checkerProvider,
        skipOfficialRefetch:
          c.queueFlag === "sniper" && c.sourceType === "github_api",
      },
        deps,
      );
    if (!rebuild.ok) {
      deps.db.updateCandidateStatus(
        c.id,
        rebuild.directionFlipped ? "direction_flipped" : "stale_presubmit",
        rebuild.reason,
      );
      continue;
    }
    let note = rebuild.note ?? c.note;
    const filePath = rebuild.filePath ?? c.attachmentPath;

    const links = c.sourceUrl ? [c.sourceUrl] : [];
    const files =
      filePath && SUBMIT_MAX_ITEMS - links.length - 1 >= 1
        ? [
            {
              name: filePath.split("/").pop() ?? "evidence.csv",
              blob: new Blob([readFileSync(filePath)], { type: "text/csv" }),
              essential: true,
            },
          ]
        : [];
    // Truncation-strike lock: raw-JSON API links are stripped (never swapped
    // for an unverified URL) and oversized CSVs compact to header + leading
    // rows so the judge's truncating reader always sees the verified figures.
    const sanitized = await sanitizeSubmitLinksAndFiles({ links, files, note });
    const finalFiles = sanitized.files;
    // Same-market 6h cooldown right before the wire — two queued candidates
    // can NEVER submit 8 minutes apart without a material delta.
    if (market && failsSameMarketCooldown(deps.db, market, {
      claim: c.claim ?? undefined,
      direction: c.direction ?? undefined,
      sourceUrl: c.sourceUrl,
      sourceType: c.sourceType,
      note,
      materialDelta: c.rationale?.includes('"materialDelta":true')
        ? true
        : undefined,
    })) {
      deps.db.updateCandidateStatus(c.id, "blocked", "sameMarketCooldown");
      continue;
    }
    // Note-integrity lock — fetch-error admissions / site-chrome leaks can
    // NEVER be submitted as evidence, even from a rebuilt/queued note.
    const drainIntegrity = failsNoteIntegrityCheck(note);
    if (drainIntegrity) {
      deps.db.updateCandidateStatus(c.id, "blocked", `noteIntegrity:${drainIntegrity}`);
      continue;
    }
    // Belt-and-suspenders: a pre-written draft that never got its verified
    // values filled can NEVER reach the submit API under any circumstance.
    if (containsUnfilledPlaceholder(note)) {
      deps.db.updateCandidateStatus(c.id, "blocked", "unfilled_placeholder");
      continue;
    }
    // Guaranteed stable Idempotency-Key on every submit & retry.
    const idemKey =
      c.idempotencyKey ??
      candidateIdempotencyKey(c.id, c.marketAddress, note);
    try {
      const res = await delphi.submitEvidence({
        note,
        links: sanitized.links,
        files: finalFiles,
        marketAddress: c.marketAddress,
        idempotencyKey: idemKey,
        evidenceCutoffAt: market.evidenceCutoffAt,
      });
      const rowId = deps.db.recordSubmission({
        delphiId: res.submission?.id,
        candidateId: c.id,
        marketAddress: c.marketAddress,
        direction: c.direction,
        note,
        status: res.submission?.status ?? "queued",
        predictedOverall: c.scores.overall,
        rawJson: res.submission ? JSON.stringify(res.submission) : undefined,
        sourceType: c.sourceType ?? undefined,
        sourceLanguage: c.sourceLanguage ?? undefined,
        directionVsOdds:
          market && c.direction
            ? isContrarian(market, c.direction)
              ? "contrarian"
              : "confirming"
            : undefined,
        qualifyMode: c.qualifyMode === true,
        marketCategory: market.category,
      });
      deps.db.setState("last_submitted_at", new Date().toISOString());
      deps.db.setChosenDirection(c.marketAddress, c.direction);
      deps.db.updateCandidateStatus(c.id, "submitted");
      let meta: { fastPath?: FastPathKind; discoveredAtMs?: number } = {};
      try {
        meta = JSON.parse(c.rationale ?? "{}");
      } catch {
        /* unparseable rationale — defaults below */
      }
      const changeAt0 = Number(
        deps.db.getState(`watcher_change_ms_${c.marketAddress}`) ?? 0,
      );
      const discoveredAtMs =
        meta.discoveredAtMs ??
        (changeAt0 > 0 ? changeAt0 : Date.parse(c.createdAt));
      const fastPath: FastPathKind = meta.fastPath ?? "standard";
      const discoveryToSubmitMs = Math.max(0, Date.now() - discoveredAtMs);
      const elapsedMs = Math.max(0, Date.now() - Date.parse(c.createdAt));
      console.log(
        `[submit] candidate=${c.id} market=${c.marketAddress} fastPath=${fastPath} discoveryToSubmitMs=${discoveryToSubmitMs} elapsedMs=${elapsedMs}`,
      );
      deps.telegram?.queueNonUrgent(
        `⚡ <b>Submitted #${rowId}</b> (${(c.direction ?? "").toUpperCase()}) · ` +
          `<code>${fastPath}</code> · <b>${(discoveryToSubmitMs / 1000).toFixed(1)}s</b>\n` +
          `${escapeHtml(market.question.slice(0, 90))}`,
      );
      deps.db.setState("last_submit_latency_ms", String(elapsedMs));
      // Change→submit latency: if this market's submit traces back to a
      // watched-source trigger, record the delta + rolling average.
      const changeAt = changeAt0;
      if (changeAt > 0) {
        const delta = Math.max(0, Date.now() - changeAt);
        const n = Number(deps.db.getState("avg_change_to_submit_n") ?? 0);
        const avg = Number(deps.db.getState("avg_change_to_submit_ms") ?? 0);
        deps.db.setState(
          "avg_change_to_submit_ms",
          String(Math.round((avg * n + delta) / (n + 1))),
        );
        deps.db.setState("avg_change_to_submit_n", String(n + 1));
        deps.db.setState("last_change_to_submit_ms", String(delta));
        deps.db.setState(`watcher_change_ms_${c.marketAddress}`, "");
      }
      sent++;
      // Exit qualify mode the instant the buffer target is reached.
      await syncQualifyMode(deps.db, deps.telegram).catch(() => undefined);
      await deps.discord
        ?.postSubmissionCard(pendingCard(market, c.direction, c.scores), {
          submissionRowId: rowId,
          urgent: false,
        })
        .catch(() => null);
    } catch (e) {
      deps.db.updateCandidateStatus(
        c.id,
        "submit_failed",
        e instanceof Error ? e.message : String(e),
      );
    }
  }
  return sent;
}

// ---------------------------------------------------------------------------
// Release Race fast path — a watched-source trigger on a release market is
// decoded into a deterministic event (exact tag pushed / release published /
// official feed listing), stamped with the API's OWN timestamp, gated through
// the FULL precision suite, and drained via the sniper queue — all inside a
// single pass, no LLM writer, sub-second end to end.
// ---------------------------------------------------------------------------

export interface ReleaseRaceTrigger {
  url: string;
  text: string;
  detectedAtMs: number;
}

/**
 * Returns true when the trigger was CONSUMED by the fast path (event
 * handled — submitted, gated out, or recorded as a no-op) and the caller
 * must not enqueue a normal research cycle. Returns false only when no
 * deterministic release event matched — leading signals (merged
 * release-prep PRs, page churn) still take the normal path.
 */
export async function handleReleaseRaceTrigger(
  deps: ResearchDeps,
  market: CompetitionMarket,
  trigger: ReleaseRaceTrigger,
  guard: HostGuard,
  factCheckDeps: Partial<import("./factChecks.js").FactCheckDeps> = {},
): Promise<boolean> {
  const t0 = Date.now();
  const event = await detectReleaseEventFromPayload({
    market,
    url: trigger.url,
    rawText: trigger.text,
    guard,
    nowMs: trigger.detectedAtMs,
  }).catch(() => null);
  if (!event) return false;
  const seenKey = `release_event_seen_${market.address}_${event.kind}_${event.tagName}`;
  if (deps.db.getState(seenKey)) return true;
  const win = evaluateReleaseTimestamp(
    event.eventTimestampUtc,
    market,
    trigger.detectedAtMs,
  );
  if (!win.valid) {
    deps.db.setState(seenKey, win.afterListed ? "outside_window" : "pre_listing");
    return true;
  }
  // Late-skip via pot drop — unless the event IS a distinct new fact
  // (release_published after an earlier tag_only beats the pot heuristic).
  const baselineUsd = Number(
    deps.db.getState(`release_pot_baseline_${market.address}`) ?? NaN,
  );
  // Pot as it stood just before the event — a drain hours EARLIER than the
  // release never falsely skips a fresh winning event.
  const potBeforeEventUsd =
    deps.db.potBeforeIso(market.address, event.eventTimestampUtc) ??
    (Number.isFinite(baselineUsd) ? baselineUsd : null);
  // A release_published is a genuinely new fact only when we already saw
  // the tag_only for the same tag — otherwise it's just late.
  const hasDistinctNewFact =
    event.kind === "release_published" &&
    Boolean(
      deps.db.getState(
        `release_event_seen_${market.address}_tag_only_${event.tagName}`,
      ),
    );
  if (
    shouldSkipLateReleaseEvent({
      potTotalUsd: Number(market.pots.judgement) / 1e6,
      potRemainingUsd: Number(market.potsRemaining.judgement) / 1e6,
      potBeforeEventUsd,
      hasDistinctNewFact,
    })
  ) {
    deps.db.setState(seenKey, "pot_dropped");
    return true;
  }
  const note = buildReleaseRaceNote(market, event);
  if (
    !note ||
    containsUnfilledPlaceholder(note) ||
    !checkNeutralWording(note).safe
  ) {
    deps.db.setState(seenKey, "note_failed");
    return true;
  }
  const factRes = await runFactChecks(
    {
      db: deps.db,
      router: deps.router,
      mode: "sniper",
      writerProvider: "deterministic",
      precisionMode: isPrecisionMode(deps.db.qualificationCounts()),
      knownMarketNotes: deps.db.ownSubmissionTexts(market.address),
      ...factCheckDeps,
    },
    market,
    {
      claim: note.split(/\.\s/)[0]!.slice(0, 240),
      dateUtc: event.eventTimestampUtc,
      direction: "yes",
      sourceUrl: event.sourceUrl,
      sourceType:
        event.kind === "non_github_release" ? "official_page" : "github_api",
      note,
      // A sniper event is a material delta by definition — the 6h same-market
      // cooldown must not block e.g. release_published minutes after tag_only.
      materialDelta: true,
    },
  );
  const candidateId = deps.db.insertCandidate({
    marketAddress: market.address,
    claim: note.split(/\.\s/)[0]!.slice(0, 240),
    direction: factRes.direction,
    sourceUrl: event.sourceUrl,
    sourceType:
      event.kind === "non_github_release" ? "official_page" : "github_api",
    note,
    scores: {
      novelty: 0,
      relevance: 0,
      sourceStrength: 0,
      overall: 0,
      direction: factRes.direction,
      contradictsStrongOdds: factRes.contrarian,
      safetyPassed: true,
      // A sniper event (tag pushed / release published / new listing) is a
      // material delta by definition — it may legitimately submit minutes
      // after a prior note on the same market.
      rationale: JSON.stringify({
        materialDelta: true,
        fastPath: "structured",
        discoveredAtMs: trigger.detectedAtMs,
      }),
    },
    queuePriority: 100_000,
    queueFlag: "sniper",
    checkerProvider: factRes.checkerProvider,
  });
  deps.db.setCandidateIdempotencyKey(
    candidateId,
    candidateIdempotencyKey(candidateId, market.address, note),
  );
  if (factRes.checkerUnavailable) {
    const nowMs = Date.now();
    const retryAtMs = awaitingCheckerRetryMs(deps.db, nowMs);
    const cutoffMs = Date.parse(market.evidenceCutoffAt);
    const marginMs =
      retryAtMs - nowMs <= CHECKER_TRANSIENT_BACKOFF_MS
        ? 2 * 60_000
        : 15 * 60_000;
    if (retryAtMs + marginMs < cutoffMs) {
      deps.db.updateCandidateStatus(
        candidateId,
        "awaiting_checker",
        `awaiting_checker:${new Date(retryAtMs).toISOString()}`,
      );
    } else {
      deps.db.updateCandidateStatus(
        candidateId,
        "skipped_checker_unavailable",
        "checker_past_cutoff",
      );
    }
    deps.db.setState(seenKey, "checker_unavailable");
    return true;
  }
  if (!factRes.pass) {
    deps.db.updateCandidateStatus(
      candidateId,
      "rejected_factcheck",
      factRes.failed.join(","),
    );
    deps.db.setState(seenKey, "factcheck_failed");
    return true;
  }
  if (!autoSubmitAllowed(deps.db) || requiresHumanApproval(deps.db)) {
    deps.db.updateCandidateStatus(candidateId, "blocked", "paused");
    deps.db.setState(seenKey, "paused");
    return true;
  }
  deps.db.updateCandidateStatus(candidateId, "queued_ready");
  deps.db.setState(seenKey, "submitted");
  await drainSubmitQueue(deps).catch(() => 0);
  deps.db.setState("last_release_race_latency_ms", String(Date.now() - t0));
  return true;
}
