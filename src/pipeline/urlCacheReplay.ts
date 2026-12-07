import type { CompetitionMarket, Direction, ScoreCandidate } from "../types.js";
import type { DelphiDb } from "../db/sqlite.js";
import type { ProviderRouter } from "../llm/providerRouter.js";
import type { GeminiClient } from "../llm/gemini.js";
import type { DeepSeekClient } from "../llm/deepseek.js";
import {
  buildExtractAndNoveltyPrompt,
  buildNoteWriterPrompt,
} from "../config/prompts.js";
import {
  runFactChecks,
  publishedAfterMarketOpened,
  failsProjectionCheck,
  failsStatPeriodCheck,
  failsNonEventCheck,
  failsRacedPublicFeedCheck,
  sameDirectionOnly,
} from "./factChecks.js";
import { deadMarketBlockReason } from "./researcher.js";
import {
  checkNeutralWording,
  isNearDuplicateText,
  trimNoteToSentence,
} from "../utils/sanitize.js";
import {
  isOfficialPrimaryDomain,
  type SearchResult,
} from "../sources/search.js";
import { candidateIdempotencyKey } from "../utils/idempotency.js";
import { isRiverGaugeMarket } from "../config/scoring.js";

// ---------------------------------------------------------------------------
// 24h url_cache recovery replay — re-run extraction over pages already
// fetched in the last 24h so a crashed/paused cycle's paid-free work is not
// wasted. Zero paid search (cache only), zero paid DeepSeek reads (the
// background reader chain excludes it); the note writer tries DeepSeek
// first and falls back to the free chain at the $2.00 cap.
// ---------------------------------------------------------------------------

export interface ReplayDeps {
  db: DelphiDb;
  router?: ProviderRouter;
  gemini?: GeminiClient;
  deepseek?: DeepSeekClient;
}

export interface UrlCacheRow {
  url: string;
  text: string;
  fetchedAt: string;
}

export interface SearchCacheRow {
  query: string;
  source: string;
  results: unknown[];
  fetchedAt: string;
}

export interface ReplaySummary {
  marketsChecked: number;
  cachedPagesUsed: number;
  candidatesExtracted: number;
  queuedReady: number;
  blockedReasons: Record<string, number>;
}

interface ExtractResponse {
  candidates?: {
    claim?: string;
    dateUtc?: string;
    direction?: Direction;
    sourceUrl?: string;
    sourceTitle?: string;
    publisher?: string;
    originalQuote?: string;
    englishQuote?: string;
    isLocalLanguage?: boolean;
    passesPreFilter?: boolean;
    sourceType?: string;
    sourceLanguage?: string;
  }[];
}

interface NoteResponse {
  note?: string;
  summaryOneLine?: string;
}

/** Words that never discriminate one market's queries from another's. */
const ENTITY_STOPWORDS = new Set([
  "will", "does", "what", "when", "which", "where", "who", "whom", "whose",
  "why", "how", "the", "this", "that", "these", "those", "with", "from",
  "have", "has", "had", "been", "being", "are", "was", "were", "and", "or",
  "but", "for", "nor", "not", "yes", "than", "then", "them", "they", "their",
  "there", "here", "into", "onto", "over", "under", "above", "below",
  "between", "before", "after", "during", "about", "against", "market",
  "markets", "resolve", "resolves", "resolved", "resolution", "criteria",
  "evidence", "cutoff", "date", "utc", "gmt", "official", "officially",
  "announced", "announce", "announcement", "report", "reported", "release",
  "released", "publish", "published", "data", "source", "sources", "reach",
  "exceed", "least", "most", "more", "less", "high", "higher", "low", "lower",
  "january", "february", "march", "april", "may", "june", "july", "august",
  "september", "october", "november", "december",
]);

/** Significant lowercase tokens in the market question + criteria. */
export function marketEntityTokens(market: CompetitionMarket): string[] {
  const text = `${market.question} ${market.resolutionCriteria ?? ""}`.toLowerCase();
  const toks = text.match(/[a-z][a-z0-9-]{3,}/g) ?? [];
  return [...new Set(toks)].filter((t) => !ENTITY_STOPWORDS.has(t));
}

/** Hosts listed in the market's dataSources (exact or loose parse). */
function dataSourceHosts(market: CompetitionMarket): string[] {
  const out: string[] = [];
  for (const ds of market.dataSources ?? []) {
    try {
      out.push(new URL(ds).hostname.replace(/^www\./, "").toLowerCase());
    } catch {
      const bare = ds.replace(/^https?:\/\//, "").split("/")[0];
      if (bare) out.push(bare.toLowerCase());
    }
  }
  return out;
}

/**
 * A cached search query "belongs" to this market when it contains a listed
 * data-source host, one rare (>=10-char) entity token, or >=2 entity tokens.
 */
export function queryMatchesMarket(
  query: string,
  market: CompetitionMarket,
): boolean {
  const q = query.toLowerCase();
  for (const d of dataSourceHosts(market)) {
    if (d && q.includes(d)) return true;
  }
  const hits = marketEntityTokens(market).filter((t) => q.includes(t));
  if (hits.some((h) => h.length >= 10)) return true;
  return hits.length >= 2;
}

/**
 * Cached page texts relevant to this market: dataSource URLs already in
 * url_cache plus URLs surfaced by market-matched cached search queries.
 */
export function cachedPagesForMarket(
  market: CompetitionMarket,
  urlRows: UrlCacheRow[],
  searchRows: SearchCacheRow[],
): Map<string, string> {
  const byUrl = new Map(urlRows.map((r) => [r.url, r.text]));
  const pages = new Map<string, string>();
  for (const ds of market.dataSources ?? []) {
    const text = byUrl.get(ds);
    if (text) pages.set(ds, text);
  }
  for (const row of searchRows) {
    if (row.source !== "web") continue;
    if (!queryMatchesMarket(row.query, market)) continue;
    for (const r of row.results as SearchResult[]) {
      const u = (r as { url?: string } | null)?.url;
      if (!u) continue;
      const text = byUrl.get(u);
      if (text) pages.set(u, text);
    }
  }
  return pages;
}

async function readerJson<T>(
  deps: ReplayDeps,
  prompt: string,
  label: string,
): Promise<T | null> {
  if (deps.router) {
    try {
      const r = await deps.router.generateReaderJson<T>(prompt, {
        label,
        mode: "background",
      });
      return r.data;
    } catch {
      return null;
    }
  }
  if (!deps.gemini) return null;
  try {
    return await deps.gemini.generateJson<T>(prompt, label);
  } catch {
    return null;
  }
}

async function writerJson<T>(
  deps: ReplayDeps,
  prompt: string,
  label: string,
): Promise<T | null> {
  if (deps.router) {
    try {
      const r = await deps.router.writeNoteJson<T>(prompt, label);
      return r.data;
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
    return r.data;
  } catch {
    return null;
  }
}

const MAX_CANDIDATES_PER_MARKET = 2;
const MAX_PAGES_PER_MARKET = 6;

/**
 * Replay the last `windowMs` (default 24h) of url_cache/search_cache through
 * the fixed extract -> note -> strict 6-gate pipeline for every open
 * pre-cutoff non-river market we have not already submitted on. Passers are
 * inserted as queued_ready with stable Idempotency-Keys (unless dryRun).
 */
export async function replayUrlCache(
  deps: ReplayDeps,
  opts: { dryRun?: boolean; windowMs?: number; nowMs?: number } = {},
): Promise<ReplaySummary> {
  const nowMs = opts.nowMs ?? Date.now();
  const sinceIso = new Date(nowMs - (opts.windowMs ?? 24 * 3600e3)).toISOString();
  const urlRows = deps.db.recentUrlCache(sinceIso);
  const searchRows = deps.db.recentSearchCache(sinceIso);
  const submitted = new Set(deps.db.submittedMarketAddresses());
  const summary: ReplaySummary = {
    marketsChecked: 0,
    cachedPagesUsed: 0,
    candidatesExtracted: 0,
    queuedReady: 0,
    blockedReasons: {},
  };
  const bump = (k: string) => {
    summary.blockedReasons[k] = (summary.blockedReasons[k] ?? 0) + 1;
  };

  const markets = deps.db
    .listOpenMarkets()
    .filter(
      (m) =>
        !submitted.has(m.address) &&
        !isRiverGaugeMarket(m) &&
        !deadMarketBlockReason(m, nowMs),
    );

  for (const market of markets) {
    const pages = cachedPagesForMarket(market, urlRows, searchRows);
    if (!pages.size) continue;
    summary.marketsChecked++;
    const used = [...pages.entries()].slice(0, MAX_PAGES_PER_MARKET);
    summary.cachedPagesUsed += used.length;
    const primaryContent = used
      .map(([u, t]) => `[PAGE ${u}]\n${t}`)
      .join("\n\n---\n\n");
    const dsSnips = (market.dataSources ?? [])
      .map((u) => {
        const text = pages.get(u);
        return text ? `[${u}]\n${text.slice(0, 1500)}` : `- ${u}`;
      })
      .join("\n\n");
    const headlineRows = searchRows.filter(
      (r) =>
        r.source === "gnews" &&
        r.query.startsWith("headlines:") &&
        queryMatchesMarket(r.query.slice("headlines:".length), market),
    );
    const headlineList = [
      ...new Set(headlineRows.flatMap((r) => r.results as string[])),
    ];
    const ownTexts = [
      ...deps.db.getCandidateNotesForMarket(market.address),
      ...deps.db.ownSubmissionTexts(market.address),
      ...deps.db.queuedCandidateNotes(market.address),
    ];
    const own = ownTexts.join("\n---\n");

    const res = await readerJson<ExtractResponse>(
      deps,
      buildExtractAndNoveltyPrompt(
        market,
        primaryContent,
        dsSnips,
        headlineList.join("\n"),
        own,
      ),
      "replay-extract",
    );
    const cands = (res?.candidates ?? []).filter(
      (c) => c.passesPreFilter !== false && (c.claim ?? "").trim().length > 0,
    );
    summary.candidatesExtracted += cands.length;

    for (const c of cands.slice(0, MAX_CANDIDATES_PER_MARKET)) {
      // Same deterministic gates as the live pipeline — strict mode,
      // zero forcing.
      const detFailed: string[] = [];
      if (!publishedAfterMarketOpened(market, c)) {
        detFailed.push("publishedAfterMarketOpened");
      }
      if (!isOfficialPrimaryDomain(c.sourceUrl, market)) {
        detFailed.push("isOfficialPrimarySource");
      }
      if (failsProjectionCheck(market, c)) {
        detFailed.push("notProjectionOrOwnMath");
      }
      if (failsStatPeriodCheck(market, c)) {
        detFailed.push("matchesTargetStatPeriod");
      }
      if (failsNonEventCheck(c)) detFailed.push("notNonEvent");
      if (failsRacedPublicFeedCheck(c)) detFailed.push("notStalePublicFeed");
      if (!sameDirectionOnly(deps.db, market, c.direction ?? "yes")) {
        detFailed.push("sameDirectionOnly");
      }
      if (!detFailed.length) {
        const dup = ownTexts.some((n) =>
          isNearDuplicateText(`${c.claim ?? ""} ${c.englishQuote ?? ""}`, n),
        );
        if (dup) detFailed.push("own_submission_duplicate");
      }
      if (detFailed.length) {
        detFailed.forEach(bump);
        continue;
      }

      const noteRes = await writerJson<NoteResponse>(
        deps,
        buildNoteWriterPrompt(
          market,
          {
            claim: c.claim ?? "",
            dateUtc: c.dateUtc ?? "",
            direction: c.direction ?? "yes",
            sourceUrl: c.sourceUrl ?? "",
            sourceTitle: c.sourceTitle ?? "",
            publisher: c.publisher ?? "",
            originalQuote: c.originalQuote ?? "",
            englishQuote: c.englishQuote ?? "",
            isLocalLanguage: c.isLocalLanguage === true,
            appearsInDataSources: false,
            appearsInMainstreamNews: false,
            passesPreFilter: true,
            preFilterReason: "url_cache replay",
            mathSummary: "",
          },
          "",
        ),
        "replay-note",
      );
      if (!noteRes?.note) {
        bump("note_writer_failed");
        continue;
      }
      const noteText = trimNoteToSentence(noteRes.note, 1500);
      const neutral = checkNeutralWording(noteText);
      if (!neutral.safe) {
        neutral.issues.forEach(bump);
        continue;
      }

      const fc = await runFactChecks(
        {
          db: deps.db,
          router: deps.router,
          mainstreamHeadlines: async () => headlineList,
          mode: "background",
          knownMarketNotes: ownTexts,
        },
        market,
        {
          claim: c.claim,
          dateUtc: c.dateUtc,
          direction: c.direction,
          sourceUrl: c.sourceUrl,
          sourceType: c.sourceType,
          note: noteText,
        },
      );
      if (!fc.pass) {
        fc.failed.forEach(bump);
        continue;
      }

      if (!opts.dryRun) {
        const scores: ScoreCandidate = {
          novelty: 0,
          relevance: 0,
          sourceStrength: 0,
          overall: 0,
          direction: fc.direction,
          contradictsStrongOdds: fc.contrarian,
          safetyPassed: true,
        };
        const id = deps.db.insertCandidate({
          marketAddress: market.address,
          claim: c.claim,
          direction: fc.direction,
          sourceUrl: c.sourceUrl,
          sourceTitle: c.sourceTitle,
          sourceType: c.sourceType,
          sourceLanguage: c.sourceLanguage,
          note: noteText,
          status: "queued_ready",
          scores,
        });
        deps.db.setCandidateIdempotencyKey(
          id,
          candidateIdempotencyKey(id, market.address, noteText),
        );
      }
      summary.queuedReady++;
    }
  }
  return summary;
}
