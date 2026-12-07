import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import type { Config } from "../config/env.js";
import type { DelphiDb } from "../db/sqlite.js";
import {
  buildExtractAndNoveltyPrompt,
  buildNoteWriterPrompt,
} from "../config/prompts.js";
import {
  DEFAULT_QUALITY_GATE,
  duplicateBudgetPolicy,
  evaluateYieldGuard,
  isPricedInByOdds,
  isRhinePegelonlineMarket,
  planMarketSlot,
  RESERVE_RELEASE_MINUTE_UTC,
  scoreOddsOpportunity,
} from "../config/scoring.js";
import type { DelphiEvidenceClient } from "../delphi/client.js";
import type { DeepSeekClient } from "../llm/deepseek.js";
import type { ProviderRouter, QuotaMode } from "../llm/providerRouter.js";
import { nextGeminiResetMs } from "../llm/providerRouter.js";
import { parseMarketRules } from "./rulesParser.js";
import {
  checkNeutralWording,
  isNearDuplicateText,
  sanitizeScrapedText,
  trimNoteToSentence,
} from "../utils/sanitize.js";
import {
  fetchOfficialEvidence,
  hasOfficialApiMatch,
  isFetcherErrorText,
  officialApiMatchName,
} from "../sources/officialApis.js";
import {
  detectNativeLanguage,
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
  failsRacedPublicFeedCheck,
  failsExternalNovelty,
  failsExactSubjectDeterministic,
  failsAbsenceAsProofCheck,
  failsReleaseMarketCheck,
  failsMinimumValueDeterministic,
  sameDirectionOnly,
  type FactCheckName,
} from "./factChecks.js";
import {
  evaluateQualifyMode,
  isPrecisionMode,
  QUALIFY_DAILY_CAP,
  syncQualifyMode,
} from "./qualifyMode.js";
import { applyJudgeReadability } from "../sources/judgeReadability.js";
import { candidateIdempotencyKey } from "../utils/idempotency.js";
import {
  buildDeterministicQueryPlan,
  fetchMainstreamNewsHeadlines,
  fetchSanitizedPage,
  isOfficialPrimaryDomain,
  isTrustedNewsDomain,
  marketOrganizerSlugs,
  searchWeb,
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
  if (Number(market.potsRemaining.judgement) <= 0) return "pot_empty";
  const cutoffMs = Date.parse(market.evidenceCutoffAt);
  if (Number.isFinite(cutoffMs) && nowMs >= cutoffMs) {
    return "past_evidence_cutoff";
  }
  return null;
}

export interface SubmitCandidateLike {
  direction: Direction | null;
  note?: string | null;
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
      return { ok: false, official, reason: "pot_empty" };
    }
    const limits = await deps.delphi.getLimits().catch(() => null);
    if (limits) await checkStanding(deps, limits.data);
    if (limits && limits.data.submitsLeftThisHour <= 0) {
      return { ok: false, official, reason: "no submits left this hour" };
    }
  }

  // Proven-$0 source guard: same source type/host already judged $0 on this
  // market — never burn a submit slot re-proving it. Qualify mode bypasses
  // ONLY this yield guard (dead-market/direction/cutoff gates above stay).
  if (
    !candidate.qualifyMode &&
    deps.db.hasZeroPaySameSource(
      market.address,
      candidate.sourceType,
      candidate.sourceUrl,
    )
  ) {
    return { ok: false, official, reason: "zero_pay_same_source" };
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
    (deps.db.getState(`estimated_direction_${market.address}`) as Direction | null);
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
        thresholdBump:
          deps.db.getState("yield_guard_tighten") === "1" ? 0.05 : 0,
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
  /** Independent second-opinion scores (provider + pass/fail). */
  secondOpinion?: ScoreCandidate;
  secondOpinionProvider?: string;
  secondOpinionPassed?: boolean;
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
const MIN_NON_RIVER_PER_CYCLE = 2;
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

export async function gatherPrimaryContent(
  market: CompetitionMarket,
  plan: QueryPlan,
  official: OfficialApiResult[],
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
  } = {},
): Promise<string> {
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
  for (const o of official) {
    parts.push(
      `[OFFICIAL API: ${o.fetcher}] ${o.title}\n${o.summary}\nsource: ${o.sourceUrl}` +
        (o.mathSummary ? `\ncalc: ${o.mathSummary}` : "") +
        (o.csvPath ? `\nattached CSV: ${o.csvPath}` : ""),
    );
  }

  // Local-primary recipe: official-domain queries first, with Serper hl/gl
  // for native-language results, plus the recipe's extraction hint.
  const lpQueries = (lp?.queries ?? []).slice(0, MAX_QUERIES_PER_MARKET);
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
        })),
      );
    } catch {
      /* one bad query shouldn't kill the cycle */
    }
  };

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
  await Promise.allSettled(
    planQueries.slice(0, planCap).map((q) => runQuery(q)),
  );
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
  // Top pages fetched in parallel through the 6h url_cache
  // (fetchSanitizedPage sanitizes + caches — repeat cycles cost zero fetches).
  const topPages = unique.slice(0, MAX_PAGES_PER_MARKET);
  const fetched = await Promise.allSettled(
    topPages.map((r) =>
      fetchSanitizedPage(r.url, deps.db, {
        artifactsDir: deps.cfg.artifactsDir,
      }),
    ),
  );
  fetched.forEach((f, i) => {
    const r = topPages[i];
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
      if (deps.db.isUrlRejected(r.url, hash)) return;
    }
    // JS-shell pages ("RPEX"-style stubs) carry no evidence — fall back to
    // the search snippet instead of feeding the model a 4-char page.
    if (text.length >= 120) {
      parts.push(`[PAGE ${r.url}]\n${text.slice(0, 8000)}`);
    } else if (r.snippet) {
      parts.push(`[SNIPPET ${r.url}]\n${sanitizeScrapedText(r.snippet)}`);
    }
  });
  return parts.join("\n\n---\n\n").slice(0, 30_000);
}

/**
 * Primary follow-through — a fresh secondary fact (post-listing, real
 * evidence) that fails the official-domain gate gets ONE targeted
 * `site:<officialHost>` search on the market's own official domain(s).
 * When an official primary URL overlaps the claim's key tokens, the
 * candidate upgrades to that primary source instead of dying on the
 * deterministic domain check.
 */
export async function followThroughToOfficialSource(
  market: CompetitionMarket,
  candidate: Pick<EvidenceCandidate, "claim" | "sourceUrl">,
  deps: ResearchDeps,
): Promise<{ url: string; verifiedPrimary: boolean } | null> {
  const hostOf = (u: string | null | undefined): string | null => {
    try {
      return u
        ? new URL(u).hostname.replace(/^www\./, "").toLowerCase()
        : null;
    } catch {
      return null;
    }
  };
  // Official host(s) for this market: listed data sources, the release-
  // calendar official URL, and the organizer domain the question names.
  const hosts = new Set<string>();
  for (const u of market.dataSources ?? []) {
    const h = hostOf(u);
    if (h) hosts.add(h);
  }
  const oh = hostOf(officialUrlFor(market));
  if (oh) hosts.add(oh);
  for (const slug of marketOrganizerSlugs(market)) hosts.add(`${slug}.com`);
  const candHost = hostOf(candidate.sourceUrl);
  const targets = [...hosts].filter(
    (h) =>
      h !== candHost && isOfficialPrimaryDomain(`https://${h}/`, market),
  );
  if (!targets.length) return null;

  // Top 4–6 meaningful claim tokens drive the single targeted query.
  const STOP = new Set([
    "that", "this", "with", "from", "will", "have", "been", "were",
    "than", "into", "their", "there", "about", "said", "says",
    "report", "reports", "reported", "announced", "according",
    "official", "published", "over", "under", "after", "before",
  ]);
  const words = (candidate.claim ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length > 3 && !STOP.has(w))
    .slice(0, 6);
  if (words.length < 2) return null;

  for (const host of targets.slice(0, 2)) {
    let hits: SearchResult[] = [];
    try {
      hits = await searchWeb(
        `site:${host} ${words.join(" ")}`,
        deps.db,
        deps.cfg,
        {
          router: deps.router,
          listedAt: market.listedAt,
          allowPaidSearch: false,
        },
      );
    } catch {
      continue;
    }
    for (const r of hits.slice(0, 3)) {
      if (hostOf(r.url) !== host || !isOfficialPrimaryDomain(r.url, market)) {
        continue;
      }
      let text = "";
      try {
        text = await fetchSanitizedPage(r.url, deps.db, {
          artifactsDir: deps.cfg.artifactsDir,
        });
      } catch {
        text = "";
      }
      const hay = `${r.snippet ?? ""} ${text}`.toLowerCase();
      const overlap = words.filter((w) => hay.includes(w)).length;
      if (overlap >= Math.max(2, Math.ceil(words.length / 2))) {
        return { url: r.url, verifiedPrimary: true };
      }
    }
  }
  return null;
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
  // Rolling-20-pair yield guard: a near-zero yield slows submits to 2/hr
  // and raises the checker confidence bar until the yield recovers.
  if (d.standing?.yield) {
    const yv = Number(d.standing.yield.value);
    const pairs = Number(d.standing.yield.judgedPairs);
    if (Number.isFinite(yv) && Number.isFinite(pairs)) {
      const prevYield = Number(deps.db.getState("rolling_yield_value") ?? "NaN");
      deps.db.setState("rolling_yield_prev",
        Number.isFinite(prevYield) ? String(prevYield) : "");
      deps.db.setState("rolling_yield_value", String(yv));
      deps.db.setState("rolling_yield_pairs", String(pairs));
      const guard = evaluateYieldGuard({
        judgedPairs: pairs,
        yieldValue: yv,
        prevYieldValue: Number.isFinite(prevYield) ? prevYield : null,
      });
      deps.db.setState("yield_guard_tighten", guard.tighten ? "1" : "0");
      // ONE deduped Telegram alert per 24h while the guard is tight.
      if (guard.alert) {
        const alerted = deps.db.getState("yield_guard_alerted_at");
        if (!alerted || Date.now() - Date.parse(alerted) > 24 * 3600e3) {
          deps.db.setState(
            "yield_guard_alerted_at",
            new Date().toISOString(),
          );
          await deps.telegram
            ?.sendUrgent(
              `⚠️ Rolling yield near zero (${yv.toFixed(4)} over ${pairs} pairs) ` +
                `— submits capped at 2/hr, confidence bar raised.`,
            )
            .catch(() => false);
        }
      }
    }
  }
  // 3-strike auto-stop — server strike window vs our own rejected rows.
  await updateStrikeCount(deps, d.standing?.strikes?.inWindow);
  return tier;
}

/**
 * 3-strike auto-stop: rejected/manipulation submissions in the trailing 24h
 * (local SQLite ∪ server inWindow count) pause auto-submit at >=3 — Delphi's
 * hard ban is 10, so three leaves headroom for a human review. Fires ONE
 * urgent alert per 24h.
 */
export async function updateStrikeCount(
  deps: Pick<ResearchDeps, "db" | "telegram">,
  serverInWindow?: number,
): Promise<number> {
  const strikes24h = Math.max(serverInWindow ?? 0, deps.db.strikesInLast24h());
  deps.db.setState("strikes_24h", String(strikes24h));
  if (strikes24h >= 3) {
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
          `🛑 Auto-submit stopped: ${strikes24h}/3 strikes in 24h ` +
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
    db.strikesInLast24h() < 3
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
/** Distinct markets where BOTH DeepSeek and the second opinion pass. */
function countDualGatePassers(samples: SampleNote[]): number {
  const addresses = new Set(
    samples
      .filter(
        (s) =>
          s.scores.overall >= 8 &&
          s.scores.novelty >= 7 &&
          s.scores.relevance >= 7 &&
          s.scores.sourceStrength >= 7 &&
          s.scores.safetyPassed === true &&
          s.secondOpinionPassed === true &&
          s.secondOpinion !== undefined &&
          s.secondOpinion.overall >= 8 &&
          s.secondOpinion.novelty >= 7 &&
          s.secondOpinion.relevance >= 7 &&
          s.secondOpinion.sourceStrength >= 7 &&
          s.secondOpinion.safetyPassed === true &&
          s.secondOpinion.direction === s.scores.direction,
      )
      .map((s) => s.marketAddress),
  );
  return addresses.size;
}

export interface ResearchCycleOpts {
  collectSamples?: number;
  sampleMinOverall?: number;
  /** Early-stop counts only DISTINCT markets passing DS + second opinion. */
  requireSecondOpinion?: boolean;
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
  // Diversity: preserve ranked order for the top slots, then append the
  // best non-river markets until at least MIN_NON_RIVER_PER_CYCLE are in
  // the batch (rivers otherwise dominate via priority/freshness boosts).
  const batch = available.slice(0, maxMarkets);
  const nonRiverInBatch = batch.filter(
    (r) => officialApiMatchName(r.market) !== "rivers",
  ).length;
  if (nonRiverInBatch < MIN_NON_RIVER_PER_CYCLE) {
    const needed = MIN_NON_RIVER_PER_CYCLE - nonRiverInBatch;
    const extras = available
      .slice(maxMarkets)
      .filter((r) => officialApiMatchName(r.market) !== "rivers")
      .slice(0, needed);
    batch.push(...extras);
  }

  const sampleLimitHit = () =>
    !!opts.collectSamples &&
    (opts.requireSecondOpinion
      ? countDualGatePassers(out.samples) >= opts.collectSamples
      : out.samples.filter(
          (s) => s.scores.overall >= (opts.sampleMinOverall ?? 0),
        ).length >= opts.collectSamples);

  // Release/new-listing sniper passes may dip into each provider's 50%
  // sniper reserve; background sweeps stop at the background cap.
  const quotaMode: QuotaMode = opts.sniper ? "sniper" : "background";

  const processOne = async (
    item: { market: CompetitionMarket; ranking: MarketRanking },
  ): Promise<void> => {
    const { market, ranking } = item;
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

      // 1. Official APIs — strongest, cheapest evidence first.
      let officialFetchedAt = Date.now();
      const official = await fetchOfficialEvidence(market, deps.cfg.artifactsDir, {
        db: deps.db,
        cfg: deps.cfg,
        router: deps.router,
        mode: quotaMode,
      });
      // Persist the recipe's expected-release estimate so sourceWatcher's
      // nearExpectedRelease 5s cadence is driven by live milestone/cadence data.
      const expectedUtc = official.find((o) => o.expectedReleaseUtc)
        ?.expectedReleaseUtc;
      if (expectedUtc) {
        deps.db.setState(
          `release_expected_utc_${market.address}`,
          expectedUtc,
        );
      }
      // Track source freshness — a newer timestamp feeds the +150 ranking
      // boost next cycle.
      for (const o of official) {
        const updated = o.sourceUpdatedAtUtc ?? o.retrievedAtUtc;
        if (updated) {
          const f = deps.db.touchSourceFreshness(market.address, o.fetcher, updated);
          if (f.isNewer && f.previous !== null) {
            foundNewEvidence = true;
            note(
              `[${market.address}] source freshened: ${o.fetcher} ${f.previous} -> ${updated}`,
            );
          }
        }
      }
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

      // 2. Query plan — DETERMINISTIC builder (0ms, 0 LLM calls). Key
      //    entity + doc/version IDs + site: scopes come straight from the
      //    market; the localPrimary recipe's native queries lead.
      const plan: QueryPlan = buildDeterministicQueryPlan(
        market,
        lp,
        native,
        potDropping,
      );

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

      // 4. Gather primary content — localPrimary official-domain queries
      //    run FIRST (SearXNG -> Serper hl/gl -> Tavily -> Grounding -> RSS),
      //    then the generic plan queries fill the rest. Markets whose key
      //    event lands after the evidence cutoff get the pre-event hint.
      const preEvent =
        deps.db.nextReleaseForMarket(market.address)?.snipeMode ===
          "pre_event" ||
        (Number.isFinite(Date.parse(market.closesAt)) &&
          Number.isFinite(Date.parse(market.evidenceCutoffAt)) &&
          Date.parse(market.closesAt) > Date.parse(market.evidenceCutoffAt));
      const urlHashes = new Map<string, string>();
      const updatedAtByUrl = new Map<string, string>();
      const primaryContent = await gatherPrimaryContent(
        market,
        plan,
        official,
        deps,
        lp,
        native,
        { mode: quotaMode, preEvent, urlHashes, updatedAtByUrl },
      );

      // 5. Extract + novelty pre-filter (reader chain). Never burn an LLM
      //    call on an empty/near-empty page bundle.
      let candidates: EvidenceCandidate[] = [];
      if (primaryContent.trim().length < 40) {
        note(
          `[${market.address}] extract skipped: no primary content (${primaryContent.trim().length} chars)`,
        );
      } else {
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
      // Official-API computation candidate: always first when a fetcher
      // produced data — it out-scores web-sourced candidates (the dry-run's
      // dual-gate 8+ samples all came from this path).
      if (official.length) {
        const best =
          official.find((o) => o.csvPath && !o.contextOnly) ??
          official.find((o) => !o.contextOnly);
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
        c.sourceLanguage ??=
          lp?.sourceLanguage ?? (c.isLocalLanguage ? plan.localLanguage : undefined) ??
          native?.lang ??
          "en";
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
        (official.some((o) => o.sourceUrl === c.sourceUrl) ? 1 : 0);
      candidates.sort((a, b) => {
        const d = oddsOpp(b) - oddsOpp(a);
        return d !== 0 ? d : pri(b) - pri(a);
      });
      out.candidatesExtracted += candidates.length;

      for (const candidate of candidates.slice(0, MAX_CANDIDATES_PER_MARKET)) {
        // Attach the best official-API CSV when the candidate's source matches.
        const matchedOfficial = official.find(
          (o) => o.csvPath && (candidate.sourceUrl === o.sourceUrl || candidate.mathSummary),
        );
        const csvPath = matchedOfficial?.csvPath ?? official.find((o) => o.csvPath)?.csvPath;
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
        if (!isOfficialPrimaryDomain(candidate.sourceUrl, market)) {
          const trusted = isTrustedNewsDomain(candidate.sourceUrl);
          // Non-primary, non-news source — ONE targeted site: search on
          // the market's own official host may upgrade it to primary.
          const ft =
            !trusted && detFailed.length === 0
              ? await followThroughToOfficialSource(market, candidate, deps)
              : null;
          if (ft?.verifiedPrimary) {
            candidate.sourceUrl = ft.url;
          } else if (!trusted) {
            detFailed.push("isOfficialPrimarySource");
          }
          // Trusted wire/national outlets pass deterministically here —
          // runFactChecks applies the extra >=0.90 checker bar instead.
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
        // Qualify mode skips ONLY this external yield gate — all
        // safety/accuracy checks above stay enforced.
        if (!opts.qualifyMode && failsRacedPublicFeedCheck(candidate)) {
          detFailed.push("notStalePublicFeed");
        }
        if (!sameDirectionOnly(deps.db, market, candidate.direction ?? "yes")) {
          detFailed.push("sameDirectionOnly");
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
          note(
            `[${market.address}] deterministic fact-check dropped: ${detFailed.join(", ")}`,
          );
          continue;
        }

        // Candidate survived all deterministic gates — it moves forward to
        // the note writer / 6-check fact-checks, so this cycle found
        // actionable (possibly new) evidence.
        foundNewEvidence = true;

        // Priced-in skip: a NON-decisive fact that merely confirms what the
        // odds already price in (>=0.82 same-direction / <=0.18 opposite)
        // earns $0 below_minimum — block it before the note writer.
        const isDecisive =
          Boolean(candidate.mathSummary) ||
          /final\s+(?:figure|result|ruling|tally|count|vote)|official(?:ly)?\s+(?:result|published|released|confirmed)|beschluss|published\s+the/i.test(
            candidate.claim ?? "",
          );
        if (
          isPricedInByOdds({
            currentOddsYes: market.odds.yes,
            direction: candidate.direction ?? "yes",
            evidenceStrength: 0.7,
            isDecisiveOutcome: isDecisive,
          })
        ) {
          console.log(`[gate-kill] ${market.address} priced_in_by_odds`);
          deps.db.insertCandidate({
            marketAddress: market.address,
            claim: candidate.claim,
            direction: candidate.direction,
            sourceUrl: candidate.sourceUrl,
            sourceTitle: candidate.sourceTitle,
            status: "rejected_factcheck",
            attachmentPath: csvPath,
            sourceType: candidate.sourceType,
            sourceLanguage: candidate.sourceLanguage,
            blockReason: "pricedInByOdds",
          });
          continue;
        }

        // 3-slot plan per market: slot 1 = early best fact, slot 2 needs a
        // new development, slot 3 reserved for decisive / <=12h-to-cutoff.
        // Opposite-direction notes are NEVER allowed (settlement netting).
        const lockedDir =
          deps.db.getChosenDirection(market.address) ??
          (deps.db.getState(`estimated_direction_${market.address}`) as Direction | null);
        const slotPlan = planMarketSlot({
          existingSubs: deps.db.totalSubmissionsOnMarket(market.address),
          hoursToCutoff: ranking.hoursToCutoff,
          isNewDevelopment: true,
          isDecisiveEvent: isDecisive,
          lockedDirection: lockedDir,
          candidateDirection: candidate.direction ?? "yes",
          directionFlippedConfirmed: deps.db.isDirectionFlipped(market.address),
        });
        if (!slotPlan.allowed) {
          console.log(
            `[gate-kill] ${market.address} slot_plan:${slotPlan.reason ?? "blocked"}`,
          );
          deps.db.insertCandidate({
            marketAddress: market.address,
            claim: candidate.claim,
            direction: candidate.direction,
            sourceUrl: candidate.sourceUrl,
            sourceTitle: candidate.sourceTitle,
            status: "rejected_factcheck",
            attachmentPath: csvPath,
            sourceType: candidate.sourceType,
            sourceLanguage: candidate.sourceLanguage,
            blockReason: `slotPlan_${slotPlan.reason ?? "blocked"}`,
          });
          continue;
        }

        // 6. Note writer (deepseek, thinking disabled).
        const noteRes = await writerJson<NoteResponse>(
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

        // 7. FACT CHECKS — six deterministic/factual binary gates replace
        //    all AI 1-10 scoring, second opinions, and 8.5/8.0 gates.
        //    ALL 6 must pass -> submit immediately (queued_ready; the 3-min
        //    dispatcher drains up to 5/hr). No approval cards.
        // Duplicate-refund budget + rolling-yield guard tighten the gates
        // as refunds burn down / yield collapses (novelty bar bump, strict
        // newer-than-odds-move requirement, threshold bump). Prefer the
        // authoritative server count (10 - duplicateRefundsLeft from
        // /v1/limits, persisted by checkStanding) when it's higher than the
        // locally-observed 24h verdict count.
        const dupUsed24h = Math.max(
          Number(deps.db.getState("dup_used_24h") ?? 0) || 0,
          deps.db.duplicatesInLast24h(),
        );
        const dupPolicy = duplicateBudgetPolicy(dupUsed24h);
        const yieldTighten = deps.db.getState("yield_guard_tighten") === "1";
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
            noveltyBarBump: dupPolicy.noveltyBarBump,
            requireNewerThan: dupPolicy.requireNewerThanOddsMove
              ? deps.db.latestOddsMoveAt(market.address)
              : null,
            thresholdBump: yieldTighten ? 0.05 : 0,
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
          },
        );
        const direction: Direction = factRes.direction;
        // Did this candidate pass ONLY because qualify mode relaxed an
        // external yield gate? Strict-pass candidates stay normal (no
        // qualify flag, no daily-cap consumption); relaxed-only passers
        // are tagged qualify_mode so they count against the 6/day cap.
        const relaxedOnly =
          opts.qualifyMode === true &&
          factRes.pass &&
          (failsRacedPublicFeedCheck(candidate) ||
            (await failsExternalNovelty(
              { mainstreamHeadlines: async () => headlines },
              market,
              { claim: candidate.claim, note: noteText },
            )));
        // Contrarian facts sort first in the submit queue (+100) — a
        // priority hint, never a gate. Odds-opportunity value adds up to
        // +500 so big-shift facts jump above priced-in confirmations.
        const queuePriority =
          ranking.score +
          (factRes.contrarian ? 100 : 0) +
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
          (opts.sniper || ranking.isNewMarket ? 1000 : 0) +
          ranking.judgementRemainingUsd;
        const scores: ScoreCandidate = {
          novelty: 0,
          relevance: 0,
          sourceStrength: 0,
          overall: 0,
          direction,
          contradictsStrongOdds: factRes.contrarian,
          safetyPassed: true,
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
            opts.sniper || ranking.isNewMarket
              ? "sniper"
              : ranking.secondShot
                ? "cutoff"
                : relaxedOnly
                  ? "qualify"
                  : undefined,
          qualifyMode: relaxedOnly,
          checkerProvider: factRes.checkerProvider,
        });
        // Stable Idempotency-Key — retries/drains can never double-post.
        deps.db.setCandidateIdempotencyKey(
          candidateId,
          candidateIdempotencyKey(candidateId, market.address, noteText),
        );

        if (factRes.checkerUnavailable) {
          // Both checkers (Gemini + DeepSeek) down — NEVER submit. Defer to
          // the next Gemini daily reset (00:00 Pacific) when the cutoff
          // still allows it with a 15-min margin; otherwise skip.
          const resetMs = nextGeminiResetMs();
          const cutoffMs = Date.parse(market.evidenceCutoffAt);
          if (resetMs + 15 * 60_000 < cutoffMs) {
            deps.db.updateCandidateStatus(
              candidateId,
              "awaiting_checker",
              `awaiting_checker:${new Date(resetMs).toISOString()}`,
            );
            deps.db.setCandidateRationale(
              candidateId,
              JSON.stringify({
                writerProvider: noteRes.provider,
                dateUtc: candidate.dateUtc ?? null,
              }),
            );
            note(
              `[${market.address}] awaiting checker until ${new Date(resetMs).toISOString()}`,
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
          note(
            `[${market.address}] fact-check blocked: ${factRes.failed.join(", ")}`,
          );
          continue;
        }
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
            `${factRes.contrarian ? ", contrarian +100" : ""}, priority ${queuePriority.toFixed(0)})`,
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
    let meta: { writerProvider?: string; dateUtc?: string | null } = {};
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
        note: c.note,
      },
    );
    if (fc.checkerUnavailable) continue; // still down — retry next cycle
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
        note: c.note,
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

export async function drainSubmitQueue(
  deps: ResearchDeps,
  opts: { utcMinute?: number } = {},
): Promise<number> {
  if (drainRunning) return 0;
  if (!deps.delphi || deps.cfg.dryRun) return 0;
  drainRunning = true;
  try {
    return await drainSubmitQueueInner(deps, opts);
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
    // Rolling-yield guard: near-zero judged yield caps drains at 2/hr.
    if (
      deps.db.getState("yield_guard_tighten") === "1" &&
      deps.db.submitsThisHourUtc() >= 2
    ) {
      break;
    }

    const market = deps.db.getMarket(c.marketAddress);
    // Snipers/new/urgent-cutoff candidates may dip into the 1-slot reserve
    // at any minute; normal candidates must leave it alone until :35 UTC.
    const urgent =
      c.queueFlag === "sniper" ||
      c.queueFlag === "cutoff" ||
      (market
        ? Date.parse(market.evidenceCutoffAt) - Date.now() <= 6 * 3600e3 ||
          (market.listedAt &&
            Date.now() - Date.parse(market.listedAt) <= 60 * 60e3)
        : false);
    const reserveHold =
      !urgent && minute < RESERVE_RELEASE_MINUTE_UTC ? 1 : 0;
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
    // Proven-$0 yield guard — qualify candidates may bypass it; every
    // safety gate (dead-market, direction lock, cutoff) above still holds.
    if (
      !c.qualifyMode &&
      deps.db.hasZeroPaySameSource(c.marketAddress, c.sourceType, c.sourceUrl)
    ) {
      deps.db.updateCandidateStatus(c.id, "blocked", "zero_pay_same_source");
      continue;
    }
    const locked =
      deps.db.getChosenDirection(c.marketAddress) ??
      (deps.db.getState(`estimated_direction_${c.marketAddress}`) as Direction | null);
    if (locked && c.direction !== locked) {
      deps.db.updateCandidateStatus(c.id, "stale");
      continue;
    }

    // Rebuild from FRESH data right before submitting (entry-state + limits
    // re-check, fresh official fetch + CSV, direction-flip guard, new note).
    const rebuild = await rebuildFreshBeforeSubmit(
      market,
      {
        direction: c.direction,
        note: c.note,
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
    // Judge readability gate — bot-walled/JS-only sources get a dated quote
    // + a Playwright screenshot attachment (never exceeding the 3-item cap).
    const readable = await applyJudgeReadability({
      url: links[0] ?? null,
      note,
      links,
      files,
      artifactsDir: deps.cfg.artifactsDir,
    });
    note = readable.note;
    const finalFiles = readable.files;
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
        links,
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
      const elapsedMs = Math.max(0, Date.now() - Date.parse(c.createdAt));
      console.log(
        `[submit] candidate=${c.id} market=${c.marketAddress} elapsedMs=${elapsedMs}`,
      );
      deps.db.setState("last_submit_latency_ms", String(elapsedMs));
      // Change→submit latency: if this market's submit traces back to a
      // watched-source trigger, record the delta + rolling average.
      const changeAt = Number(
        deps.db.getState(`watcher_change_ms_${c.marketAddress}`) ?? 0,
      );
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
    const resetMs = nextGeminiResetMs();
    const cutoffMs = Date.parse(market.evidenceCutoffAt);
    if (resetMs + 15 * 60_000 < cutoffMs) {
      deps.db.updateCandidateStatus(
        candidateId,
        "awaiting_checker",
        `awaiting_checker:${new Date(resetMs).toISOString()}`,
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
