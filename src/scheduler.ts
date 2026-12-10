import type { Submission } from "@gensyn-ai/gensyn-delphi-sdk";
import {
  DEEPSEEK_HARD_CAP_USD,
  LEADERBOARD_INTERVAL_MS,
  POLL_MARKETS_INTERVAL_MS,
  QUALIFY_MIN_JUDGED,
  QUALIFY_MIN_MARKETS,
} from "./config/scoring.js";
import type { Config } from "./config/env.js";
import type { DelphiDb, SubmissionRecord } from "./db/sqlite.js";
import type { CompetitionMarket, MarketRanking } from "./types.js";
import { parseSettledOutcome } from "./types.js";
import type { DelphiEvidenceClient } from "./delphi/client.js";
import { fetchAndStoreMarkets, MarketsHttpError } from "./delphi/markets.js";
import { fetchLeaderboard } from "./delphi/leaderboard.js";
import {
  autoSubmitAllowed,
  checkStanding,
  drainAwaitingChecker,
  drainSubmitQueue,
  handleReleaseRaceTrigger,
  runResearchCycle,
  updateStrikeCount,
  watchdogStuckCandidates,
  type ResearchDeps,
} from "./pipeline/researcher.js";
import {
  discoverWatchedSourcesForMarket,
  pollOfficialRssFeeds,
  pollWatchedSources,
} from "./pipeline/sourceWatcher.js";
import { isReleaseMarket } from "./pipeline/factChecks.js";
import { extractThreshold } from "./sources/apiHelpers.js";
import {
  defaultHostGuard,
  guardedFetch,
  type BlockedHostDetail,
  type HostGuard,
  type RecoveredHost,
} from "./sources/hostGuard.js";
import {
  preparePrewrittenDraftsForMarket,
  prepareReleaseRaceDraftsForMarket,
} from "./pipeline/prewrittenNotes.js";
import { FeatureGuard } from "./utils/featureGuard.js";
import { rebuildSnipeCalendar } from "./pipeline/releaseCalendar.js";
import { syncQualifyMode } from "./pipeline/qualifyMode.js";
import {
  buildAlertEmbed,
  buildDailyReportEmbed,
  buildSubmissionEmbed,
  DiscordNotifier,
} from "./notify/discord.js";
import {
  formatDailySummaryHtml,
  formatNewWaveHtml,
  formatQualifiedHtml,
  formatVerdictHtml,
  TelegramNotifier,
} from "./notify/telegram.js";
import { logFeedback } from "./feedback/logger.js";
import { expireApprovals, rePingHeldApprovals, watDay } from "./pipeline/approval.js";
import { cleanupOldArtifacts } from "./utils/artifactCleanup.js";
import {
  buildDiscordVerdictEmbed,
  formatVerdictV2,
  uiV2Enabled,
  upsertDiscordDashboard,
  upsertTelegramDashboard,
} from "./notify/uiV2.js";

export interface SchedulerDeps extends ResearchDeps {
  cfg: Config;
  db: DelphiDb;
  delphi: DelphiEvidenceClient;
  discord: DiscordNotifier;
  telegram: TelegramNotifier;
}

const SUBMISSION_POLL_MS = 2 * 60 * 1000;
/** markets.json 429/5xx backoff — poll at 30s for 2 minutes, then resume 5s. */
export const MARKETS_BACKOFF_INTERVAL_MS = 30 * 1000;
export const MARKETS_BACKOFF_DURATION_MS = 2 * 60 * 1000;

export function isMarketsBackoffStatus(status: number): boolean {
  return status === 429 || (status >= 500 && status <= 599);
}

export function nextMarketsPollIntervalMs(
  nowMs: number,
  backoffUntilMs: number,
): number {
  return nowMs < backoffUntilMs
    ? MARKETS_BACKOFF_INTERVAL_MS
    : POLL_MARKETS_INTERVAL_MS;
}

/** In-memory hot watchlist — O(1) market lookup for sourceWatch/rssWatch
 *  instead of scanning latestRanked every trigger. */
export interface HotMarketEntry {
  market: CompetitionMarket;
  ranking: MarketRanking;
  resolutionCriteria: string;
  threshold: number | null;
  odds: { yes: number; no: number };
}

export function buildHotWatchlist(
  ranked: { market: CompetitionMarket; ranking: MarketRanking }[],
): Map<string, HotMarketEntry> {
  const map = new Map<string, HotMarketEntry>();
  for (const r of ranked) {
    map.set(r.market.address, {
      market: r.market,
      ranking: r.ranking,
      resolutionCriteria: r.market.resolutionCriteria ?? "",
      threshold: extractThreshold(r.market),
      odds: r.market.odds,
    });
  }
  return map;
}

const HOUSEKEEP_MS = 5 * 60 * 1000;
const ARTIFACT_MAX_AGE_MS = 48 * 60 * 60 * 1000; // delete artifacts older than 48h
const CALENDAR_REBUILD_INTERVAL_MS = 3 * 60 * 60 * 1000; // 3h snipe-calendar rebuild
const SOURCE_WATCH_INTERVAL_MS = 5 * 1000; // 5s watcher tick — release-race 5s GitHub cadence actually lands every 5s
export const RSS_WATCH_INTERVAL_MS = 15 * 1000; // 15s official RSS/Atom watcher (ETag 304s keep it free)
export const SEARCH_SWEEP_INTERVAL_MS = 2 * 60 * 1000; // 2m periodic refresh
const MASTER_TICK_MS = 5 * 1000; // ONE master tick for every scheduled task
export const MAX_WORKER_CONCURRENCY = 4; // normal sweeps
/** A priority-200 new-market blitz launches its ENTIRE wave in parallel —
 *  never queued behind the 4 normal workers. */
export const BLITZ_MAX_CONCURRENCY = 8;
const BLOCKED_HOST_ALERT_MS = 6 * 3600e3; // max 1 alert per blocked host per 6h
const HOST_RECOVERY_ALERT_COOLDOWN_MS = 6 * 3600e3; // max 1 recovery ping per host per 6h
const HOST_SUMMARY_INTERVAL_MS = 3 * 3600e3; // one host status summary per 3h
/** Recoveries accumulated between 3h host summaries (singleton scheduler). */
const recentHostRecoveries: RecoveredHost[] = [];

export function isPaused(db: DelphiDb): boolean {
  return db.getState("paused") === "1";
}

// ---------------------------------------------------------------------------
// Self-reporting alerts — the miner flags its own failure modes to Telegram:
// (1) one gate killing >60% of the last hour's candidates (2h cooldown per
// gate), (2) zero submissions in 3h while candidates keep being produced
// (3h cooldown). Both dedupe via bot_state timestamps.
// ---------------------------------------------------------------------------

export async function runSelfReportingAlerts(
  deps: Pick<SchedulerDeps, "db" | "telegram">,
  nowMs = Date.now(),
): Promise<{ gateAlerts: string[]; dryAlert: boolean }> {
  const gateAlerts: string[] = [];
  let dryAlert = false;

  // 1. Single-gate kill dominance in the last hour.
  const since1h = new Date(nowMs - 3600e3).toISOString();
  const total1h = deps.db.candidatesSince(since1h);
  if (total1h >= 5) {
    for (const g of deps.db.gateKillBreakdown(since1h)) {
      if (g.kills / total1h <= 0.6) continue;
      const key = `self_report_gate_${g.gate}`;
      const alerted = deps.db.getState(key);
      if (alerted && nowMs - Date.parse(alerted) <= 2 * 3600e3) continue;
      deps.db.setState(key, new Date(nowMs).toISOString());
      gateAlerts.push(g.gate);
      await deps.telegram
        .sendUrgent(
          `⚠️ <b>Gate ${g.gate}</b> killed ${g.kills}/${total1h} ` +
            `candidates in the last hour — check the block reasons.`,
        )
        .catch(() => false);
    }
  }

  // 2. Dry spell: no submissions in 3h while candidates still arrive.
  const since3h = new Date(nowMs - 3 * 3600e3).toISOString();
  if (
    deps.db.submissionsSince(since3h) === 0 &&
    deps.db.candidatesSince(since3h) >= 5 &&
    !isPaused(deps.db) &&
    deps.db.getState("auto_submit_paused") !== "1"
  ) {
    const alerted = deps.db.getState("self_report_dry_3h");
    if (!alerted || nowMs - Date.parse(alerted) > 3 * 3600e3) {
      deps.db.setState("self_report_dry_3h", new Date(nowMs).toISOString());
      dryAlert = true;
      await deps.telegram
        .sendUrgent(
          `🧯 <b>Dry spell</b> — 0 submissions in the last 3h but ` +
            `${deps.db.candidatesSince(since3h)} candidates were produced. ` +
            `Check gates/checker status.`,
        )
        .catch(() => false);
    }
  }

  return { gateAlerts, dryAlert };
}

// ---------------------------------------------------------------------------
// Host-blocked alerting — individual >1h alerts (deduped 6h), recovery alerts,
// and one 3h summary with cause + covering official feed per blocked host.
// ---------------------------------------------------------------------------

/** A live alternate watched source covering a blocked host's market. */
function coveringFeedForHost(db: DelphiDb, host: string): string | null {
  for (const r of db.listActiveWatchedSources()) {
    let h = "";
    try {
      h = new URL(r.url).host;
    } catch {
      continue;
    }
    if (h !== host) continue;
    const alt = db
      .listWatchedSourcesForMarket(r.market_address)
      .find(
        (s) => s.id !== r.id && !defaultHostGuard.isHostCooling(s.url),
      );
    if (alt) return alt.url;
  }
  return null;
}

/** Pure formatter — one concise Telegram message for the 3h host summary. */
export function buildHostSummaryMessage(opts: {
  blocked: BlockedHostDetail[];
  recovered: RecoveredHost[];
  coveringByHost?: Record<string, string | null>;
  performance?: {
    paid: number;
    total: number;
    totalEarnedUsd: number;
    byCategory: { category: string; paid: number; total: number; earnedUsd: number }[];
  };
}): string {
  const lines = ["📡 <b>Host status — 3h summary</b>"];
  for (const b of opts.blocked) {
    const cover = opts.coveringByHost?.[b.host];
    lines.push(
      `🚫 ${b.host} — ${b.cause ?? "unknown"}` +
        (cover ? ` · covered by ${cover}` : " · no alternate covering"),
    );
  }
  for (const r of opts.recovered) {
    lines.push(
      `✅ ${r.host} recovered — polling every ${Math.round(r.intervalMs / 1000)}s`,
    );
  }
  if (opts.performance) {
    const p = opts.performance;
    const pct = p.total > 0 ? Math.round((p.paid / p.total) * 100) : 0;
    lines.push(
      `📊 Conversion: ${p.paid}/${p.total} paid (${pct}%) · $${p.totalEarnedUsd.toFixed(2)}`,
    );
    if (p.byCategory.length) {
      lines.push(
        p.byCategory
          .map(
            (c) =>
              `${c.category}: ${c.paid}/${c.total} ($${c.earnedUsd.toFixed(2)})`,
          )
          .join(", "),
      );
    }
  }
  return lines.join("\n");
}

/**
 * Immediate bad-verdict alert — submission ID, market question, attached
 * URL, and the raw verdict/code/reason so a strike is never missed.
 */
export function formatBadVerdictAlert(opts: {
  submissionId: number;
  delphiId?: string | null;
  question: string;
  sourceUrl?: string | null;
  status: string;
  verdict?: string | null;
  reason?: string | null;
  manipulationCategory?: string | null;
  zeroPayReason?: string | null;
}): string {
  return [
    `🚨 <b>Bad verdict — submission #${opts.submissionId}</b>` +
      (opts.delphiId ? ` (${opts.delphiId})` : ""),
    `Market: ${opts.question}`,
    `Source: ${opts.sourceUrl ?? "(none)"}`,
    `Status: ${opts.status} · verdict=${opts.verdict ?? "?"} · reason=${opts.reason ?? "?"}` +
      (opts.manipulationCategory
        ? ` · manipulation=${opts.manipulationCategory}`
        : "") +
      (opts.zeroPayReason ? ` · zeroPay=${opts.zeroPayReason}` : ""),
  ].join("\n");
}

/** Called each housekeep tick: recovery pings, deduped >1h per-host alerts,
 *  and the 3h blocked/recovered summary. Exported for unit tests. */
export async function runHostAlerting(
  deps: Pick<SchedulerDeps, "db" | "telegram">,
  guard: HostGuard = defaultHostGuard,
): Promise<void> {
  const now = Date.now();

  // Recovery alerts — a previously blocked host just served a clean response.
  // Deduped to ONE ping per host per 6h — an oscillating broken-page/healthy-
  // API host must never spam repeated "Host recovered" alerts (the 3h
  // summary still lists every recovery event).
  for (const r of guard.drainRecoveredHosts()) {
    recentHostRecoveries.push(r);
    const key = `host_recovery_alert_${r.host}`;
    const last = Date.parse(deps.db.getState(key) ?? "") || 0;
    if (now - last < HOST_RECOVERY_ALERT_COOLDOWN_MS) continue;
    deps.db.setState(key, new Date(now).toISOString());
    await deps.telegram
      .sendUrgent(
        `✅ Host recovered: ${r.host} (now polling every ${Math.round(r.intervalMs / 1000)}s)`,
      )
      .catch(() => false);
  }

  const blocked = guard.getBlockedDetails();

  // Individual "blocked >1h" alerts — at most 1 per host per 6h.
  for (const b of blocked) {
    if (now - b.blockedSinceMs <= 3_600_000) continue;
    const key = `host_block_alert_${b.host}`;
    const last = deps.db.getState(key);
    if (last && now - Date.parse(last) < BLOCKED_HOST_ALERT_MS) continue;
    deps.db.setState(key, new Date(now).toISOString());
    const cover = coveringFeedForHost(deps.db, b.host);
    await deps.telegram
      .sendUrgent(
        `🚫 Host blocked >1h: ${b.host} (${b.cause ?? "unknown"}) — ` +
          (cover
            ? `covered by ${cover}`
            : "watcher is failing over to alternates"),
      )
      .catch(() => false);
  }

  // 3h summary — blocked hosts w/ cause + covering feed, plus recoveries
  // and the paid/total conversion + $ by category performance section.
  const lastSum =
    Date.parse(deps.db.getState("last_host_summary_at") ?? "") || 0;
  if (now - lastSum >= HOST_SUMMARY_INTERVAL_MS) {
    deps.db.setState("last_host_summary_at", new Date(now).toISOString());
    const recovered = recentHostRecoveries.splice(0);
    const catRows = deps.db.categoryEarningsSummary();
    const performance =
      catRows.length > 0
        ? {
            paid: catRows.reduce((a, c) => a + c.paid, 0),
            total: catRows.reduce((a, c) => a + c.total, 0),
            totalEarnedUsd: catRows.reduce((a, c) => a + c.earnedUsd, 0),
            byCategory: catRows,
          }
        : undefined;
    if (blocked.length > 0 || recovered.length > 0 || performance) {
      const coveringByHost: Record<string, string | null> = {};
      for (const b of blocked) {
        coveringByHost[b.host] = coveringFeedForHost(deps.db, b.host);
      }
      await deps.telegram
        .sendUrgent(
          buildHostSummaryMessage({
            blocked,
            recovered,
            coveringByHost,
            performance,
          }),
        )
        .catch(() => false);
    }
  }
}

// ---------------------------------------------------------------------------
// Active-submission poller -> terminal verdict lifecycle
// ---------------------------------------------------------------------------

const TERMINAL_STATUSES = new Set(["judged", "rejected", "unmatched"]);

export async function pollActiveSubmissions(deps: SchedulerDeps): Promise<void> {
  const active = deps.db.listActiveSubmissions().filter((s) => s.delphiId);
  for (const sub of active) {
    const res = await deps.delphi.getSubmission(sub.delphiId!).catch(() => null);
    if (!res) continue;
    const s = res.data;

    // Auto-retry failed submissions that permit it (once each).
    if (s.status === "failed") {
      if (s.canRetry === true) {
        const key = `retried_${s.id}`;
        if (deps.db.getState(key) !== "1") {
          deps.db.setState(key, "1");
          await deps.delphi.retrySubmission(s.id).catch(() => null);
        }
      } else {
        // Permanently failed — stop polling it.
        deps.db.updateSubmissionByDelphiId(s.id, {
          status: "failed",
          rawJson: JSON.stringify(s),
        });
      }
      continue;
    }

    if (!TERMINAL_STATUSES.has(s.status)) continue;
    await handleTerminalSubmission(deps, sub, s);
  }
}

async function handleTerminalSubmission(
  deps: SchedulerDeps,
  sub: SubmissionRecord,
  s: Submission,
): Promise<void> {
  const m = s.markets?.[0];
  const verdict = m?.verdict ?? (s.status === "rejected" ? "rejected" : null);
  const bountyUsd = m?.bounty ? Number(m.bounty.amount) / 1e6 : 0;
  const settleUpTo = m?.settlementUpTo ?? null;
  const zeroPayReason = m?.zeroPayReason ?? null;
  const judged = s.status === "judged" || verdict !== null;

  deps.db.updateSubmissionByDelphiId(s.id, {
    status: s.status,
    verdict: verdict ?? s.status,
    bountyAmount: m?.bounty?.amount ?? "0",
    zeroPayReason: zeroPayReason ?? undefined,
    settlementUpTo: settleUpTo ?? undefined,
    judged,
    rawJson: JSON.stringify(s),
  });

  // 3-strike auto-stop: this verdict may have just counted as a strike —
  // at >=3 in 24h auto-submit pauses and ONE urgent alert fires.
  await updateStrikeCount(deps);

  // Verdict just landed — refresh the pinned Telegram dashboard NOW so it
  // never sits stale at an old judged count until the next housekeep.
  await upsertTelegramDashboard(deps.db, deps.telegram).catch(() => {});

  const market = deps.db.getMarket(sub.marketAddress);
  const question = market?.question ?? sub.marketAddress;
  const marketUrl = market?.delphiUrl ?? "";
  const cand0 = sub.candidateId
    ? deps.db.getCandidateById(sub.candidateId)
    : null;
  // Immediate bad-verdict alert — a rejection/manipulation/no_information
  // strike fires NOW with the raw verdict/code/reason, never batched.
  if (
    s.status === "rejected" ||
    verdict === "manipulation" ||
    verdict === "rejected" ||
    verdict === "no_information"
  ) {
    await deps.telegram
      .sendUrgent(
        formatBadVerdictAlert({
          submissionId: sub.id,
          delphiId: sub.delphiId ?? s.id,
          question,
          sourceUrl: cand0?.sourceUrl ?? null,
          status: s.status,
          verdict: verdict ?? s.status,
          reason: m?.reason ?? null,
          manipulationCategory:
            (m as { manipulationCategory?: string } | undefined)
              ?.manipulationCategory ?? null,
          zeroPayReason,
        }),
      )
      .catch(() => false);
  }
  // Learn-loop log: every judged verdict with its category + source profile.
  console.log(
    `[verdict] market=${sub.marketAddress} cat=${market?.category ?? "?"} ` +
      `src=${sub.sourceType ?? "?"} lang=${sub.sourceLanguage ?? "?"} ` +
      `verdict=${verdict ?? s.status} reward=$${bountyUsd.toFixed(2)}`,
  );
  const cand = sub.candidateId ? deps.db.getCandidateById(sub.candidateId) : null;
  const score = cand
    ? {
        overall: cand.scores.overall,
        novelty: cand.scores.novelty,
        relevance: cand.scores.relevance,
        sourceStrength: cand.scores.sourceStrength,
      }
    : sub.predictedOverall
      ? {
          overall: sub.predictedOverall,
          novelty: 0,
          relevance: 0,
          sourceStrength: 0,
        }
      : undefined;

  const strike =
    s.status === "rejected" ||
    verdict === "rejected" ||
    verdict === "manipulation" ||
    (m?.reason ?? "").toLowerCase().includes("manipulat");

  const card = buildSubmissionEmbed({
    question,
    marketUrl,
    direction: sub.direction ?? undefined,
    score,
    verdict: verdict ?? s.status,
    earnedUsd: bountyUsd,
    settlementUpToUsd: settleUpTo ? Number(settleUpTo) / 1e6 : undefined,
    judgeReason: m?.reason ?? null,
    sourceType: sub.sourceType ?? null,
    sourceLanguage: sub.sourceLanguage ?? null,
    state: strike
      ? { kind: "rejected", verdict: verdict ?? s.status }
      : { kind: "accepted", bountyUsd, zeroPayReason },
  });

  // PATCH the existing card in place; if throttled earlier, post the final card now.
  if (sub.discordMessageId) {
    await deps.discord
      .updateSubmissionCard(sub.discordMessageId, card)
      .catch(() => false);
  } else {
    await deps.discord
      .postSubmissionCard(card, { submissionRowId: sub.id, urgent: strike || bountyUsd > 0 })
      .catch(() => null);
  }

  // Rich verdict notification for EVERY judged submission.
  if (uiV2Enabled()) {
    const v2 = formatVerdictV2({
      question,
      direction: sub.direction ?? "yes",
      bountyUsd,
      settleUpToUsd: settleUpTo ? Number(settleUpTo) / 1e6 : undefined,
      zeroPayReason,
      judgeReason: m?.reason ?? null,
      verdict: verdict ?? s.status,
      strike,
    });
    if (v2.silent) {
      await deps.telegram.sendSilent(v2.html).catch(() => false);
    } else {
      await deps.telegram.sendUrgent(v2.html).catch(() => false);
    }
    await deps.discord
      .postAlert(
        buildDiscordVerdictEmbed({
          question,
          direction: sub.direction ?? "yes",
          bountyUsd,
          zeroPayReason,
          judgeReason: m?.reason ?? null,
          strike,
        }),
      )
      .catch(() => false);
  } else {
  const verdictMsg = formatVerdictHtml({
    question,
    marketUrl,
    direction: sub.direction ?? "yes",
    verdict: verdict ?? s.status,
    bountyUsd,
    settleUpToUsd: settleUpTo ? Number(settleUpTo) / 1e6 : undefined,
    zeroPayReason,
    judgeReason: m?.reason ?? null,
    strike,
  });
  if (strike) {
    const detail = `verdict=${verdict ?? s.status} reason=${m?.reason ?? "?"} market=${sub.marketAddress}`;
    await deps.discord
      .postAlert(buildAlertEmbed("Submission strike/rejection", detail))
      .catch(() => false);
    await deps.telegram.sendUrgent(verdictMsg).catch(() => false);
  } else {
    deps.telegram.queueNonUrgent(verdictMsg);
  }
  }

  if (judged && !strike) {
    // Record the judged outcome for Learn-loop stats ONLY. $0 verdicts must
    // NEVER pause auto-submit or re-arm approval mode — only a real Delphi
    // restriction/strike may pause (standing_tier, handled elsewhere).
    deps.db.recordJudgedOutcome(bountyUsd);

    // One-time qualification celebration.
    if (
      deps.db.judgedCount() >= QUALIFY_MIN_JUDGED &&
      deps.db.distinctJudgedMarkets() >= QUALIFY_MIN_MARKETS &&
      deps.db.getState("qualified_alerted") !== "1"
    ) {
      deps.db.setState("qualified_alerted", "1");
      const msg = formatQualifiedHtml({
        judged: deps.db.judgedCount(),
        markets: deps.db.distinctJudgedMarkets(),
      });
      await deps.telegram.sendUrgent(msg).catch(() => false);
      await deps.discord
        .postAlert(
          buildAlertEmbed(
            "Qualified for the competition",
            `${deps.db.judgedCount()} judged across ${deps.db.distinctJudgedMarkets()} markets.`,
          ),
        )
        .catch(() => false);
    }
  }

  // A terminal verdict can flip qualify mode on (still behind) or off
  // (buffer reached) — re-sync + alert on transition only.
  await syncQualifyMode(deps.db, deps.telegram).catch(() => undefined);
}

/**
 * Rank pings go to Telegram only when we EARNED or CLIMBED —
 * rank drops and flat $0 snapshots never ping.
 */
/**
 * Full-market rotation for the periodic sweep — every eligible open market
 * gets researched within 2–3 sweeps: never-researched markets first
 * (score DESC), then least-recently-researched (oldest first, score DESC).
 */
/** A sweep with no passing evidence backs the market off for 25 minutes. */
export const NO_NEW_EVIDENCE_COOLDOWN_MS = 25 * 60 * 1000;

/** Brand-new untouched $20+ judgement-pot market — zero-second blitz lane. */
export function isBrandNewFullPotMarket(m: CompetitionMarket): boolean {
  return (
    m.status === "open" &&
    m.evidenceOpen === true &&
    Number(m.pots.judgement) >= 20_000_000 &&
    Number(m.potsRemaining.judgement) >= Number(m.pots.judgement)
  );
}

export type WorkTriggerKind =
  | "periodic"
  | "new_market_blitz"
  | "new_market_2h"
  | "pot_shock"
  | "rss_trigger"
  | "source_change"
  | "settlement_sniper";

export interface QueueableWorkItem {
  market: CompetitionMarket;
  ranking?: MarketRanking;
  priority: number;
  reason: string;
  triggerKind?: WorkTriggerKind;
  rssItem?: {
    title: string;
    url: string;
    pubDate?: string;
    summary?: string;
  };
  potShockContext?: string;
}

/**
 * Priority-queue upsert — a market already queued at a LOWER priority gets
 * upgraded in place (priority/reason/trigger merged, queue re-sorted) so a
 * breaking 150/160/200 trigger never waits behind a routine 10/50 entry.
 * Returns what happened — "enqueued" | "upgraded" | "kept" (dup at >= prio).
 */
export function upsertWorkItem(
  queue: QueueableWorkItem[],
  item: QueueableWorkItem,
): "enqueued" | "upgraded" | "kept" {
  const existing = queue.find(
    (w) => w.market.address === item.market.address,
  );
  if (existing) {
    if (item.priority <= existing.priority) return "kept";
    existing.priority = item.priority;
    existing.reason = item.reason;
    existing.triggerKind = item.triggerKind ?? existing.triggerKind;
    existing.rssItem = item.rssItem ?? existing.rssItem;
    existing.potShockContext =
      item.potShockContext ?? existing.potShockContext;
    queue.sort((a, b) => b.priority - a.priority);
    return "upgraded";
  }
  queue.push(item);
  queue.sort((a, b) => b.priority - a.priority);
  return "enqueued";
}

export function isOnNoNewCooldown(
  db: { lastNoNewAt?(address: string): string | null },
  address: string,
  nowMs = Date.now(),
): boolean {
  const t = db.lastNoNewAt?.(address) ?? null;
  if (!t) return false;
  const ms = Date.parse(t);
  return Number.isFinite(ms) && nowMs - ms < NO_NEW_EVIDENCE_COOLDOWN_MS;
}

export function selectNextSweepBatch<
  T extends {
    market: Pick<CompetitionMarket, "address">;
    ranking: Pick<MarketRanking, "score"> & { isUrgentCutoff?: boolean };
  },
>(
  ranked: T[],
  db: Pick<DelphiDb, "lastResearchedAt" | "totalSubmissionsOnMarket"> & {
    lastNoNewAt?(address: string): string | null;
  },
  batchSize = 20,
  nowMs = Date.now(),
): T[] {
  return [...ranked]
    .filter((r) => !isOnNoNewCooldown(db, r.market.address, nowMs))
    .sort((a, b) => {
      // Final-6h pre-cutoff snipers FIRST — a market about to close outranks
      // every other kind of opportunity.
      const aUrgent = a.ranking.isUrgentCutoff === true ? 0 : 1;
      const bUrgent = b.ranking.isUrgentCutoff === true ? 0 : 1;
      if (aUrgent !== bUrgent) return aUrgent - bUrgent;
      // Empty markets next: any market we haven't submitted to yet always
      // leads the sweep (blitz all untouched markets).
      const aEmpty =
        db.totalSubmissionsOnMarket(a.market.address) === 0 ? 0 : 1;
      const bEmpty =
        db.totalSubmissionsOnMarket(b.market.address) === 0 ? 0 : 1;
      if (aEmpty !== bEmpty) return aEmpty - bEmpty;
      const aT = db.lastResearchedAt(a.market.address);
      const bT = db.lastResearchedAt(b.market.address);
      if (aT === null && bT !== null) return -1;
      if (aT !== null && bT === null) return 1;
      if (aT !== null && bT !== null && aT !== bT) {
        return aT < bT ? -1 : 1; // ISO timestamps sort chronologically
      }
      return b.ranking.score - a.ranking.score;
    })
    .slice(0, batchSize);
}

export function shouldPingRankChange(r: {
  rankDelta: number | null;
  settlementDeltaUsd: number | null;
}): boolean {
  return (
    (r.rankDelta !== null && r.rankDelta > 0) ||
    (r.settlementDeltaUsd !== null && r.settlementDeltaUsd > 0)
  );
}

/**
 * Report newly settled markets — but ONLY markets we actually submitted to
 * (otherwise the feed spams "our direction none" on every market that
 * resolves competition-wide). Parses settled.outcome properly; never
 * stringifies the markets.json settled object.
 */
export async function processNewlySettledMarkets(
  deps: SchedulerDeps,
  newlySettledMarkets: CompetitionMarket[],
): Promise<void> {
  const snap = deps.db.latestLeaderboardSnapshot();
  const settlePaidUsd = snap?.ourSettlementBounties
    ? Number(snap.ourSettlementBounties) / 1e6
    : null;
  for (const m of newlySettledMarkets) {
    const ours = deps.db.getChosenDirection(m.address);
    const ourSubs = deps.db.submissionsForMarket(m.address);
    if (ourSubs.length === 0) continue; // not our market — skip silently
    const outcome = parseSettledOutcome(m.settled) ?? m.status;
    const ourPaidUsd = ourSubs.reduce(
      (sum, s) => sum + Number(s.bountyAmount ?? 0) / 1e6,
      0,
    );
    const match =
      ours && outcome !== "settled" && outcome !== "closed"
        ? ours === outcome
          ? "WIN"
          : "LOSS"
        : "?";
    const line =
      `Market settled "${String(outcome).toUpperCase()}" — our direction ${ours ? ours.toUpperCase() : "none"} (${match}). ` +
      `Our judgement bounty: $${ourPaidUsd.toFixed(2)}. ` +
      `settlementBountiesPaid now ${settlePaidUsd !== null ? `$${settlePaidUsd.toFixed(2)}` : "n/a"}`;
    logFeedback({
      category: "other",
      title: `Settled market ${m.address}`,
      details: line,
    });
    deps.telegram.queueNonUrgent(
      `🏁 Settled ${match}: ${m.question.slice(0, 80)}\n${line}`,
    );
  }
}

// ---------------------------------------------------------------------------
// Per-provider usage line (Gemini Lite/Grounding, Serper, Tavily, DeepSeek $).
// ---------------------------------------------------------------------------

export function providerUsageLine(db: DelphiDb): string {
  const snap = db.providerQuotaSnapshot();
  const order = [
    "gemini_lite",
    "gemini_grounding",
    "serper",
    "tavily",
  ] as const;
  const parts = order
    .filter((k) => snap[k].usedToday > 0)
    .map(
      (k) =>
        `${k.replace("gemini_", "G.").replace("_", " ")} ${snap[k].usedToday}/${snap[k].effectiveDailyCap}`,
    );
  const dayStart = new Date();
  dayStart.setUTCHours(0, 0, 0, 0);
  const sx = db.searxngStatsSince(dayStart.toISOString());
  if (sx.total > 0) {
    parts.push(`searxng ${sx.ok}/${sx.total} (${sx.successRatePct}%)`);
  }
  parts.push(`deepseek $${db.deepseekSpendUsd().toFixed(2)}`);
  return parts.join(" · ");
}

// ---------------------------------------------------------------------------
// Daily report (8 AM & 8 PM WAT)
// ---------------------------------------------------------------------------

/** Learn-loop leaderboard: top earning source types from judged verdicts. */
function learnLoopLine(db: DelphiDb): string | undefined {
  const stats = db.learnLoopStats().filter((s) => s.judged > 0);
  if (!stats.length) return undefined;
  const top = stats
    .slice(0, 3)
    .map((s) => `${s.sourceType} $${s.totalEarnedUsd.toFixed(2)}`)
    .join(", ");
  return `🧠 top sources: ${top}`;
}

async function dailyReport(deps: SchedulerDeps): Promise<void> {
  const snap = deps.db.latestLeaderboardSnapshot();
  const stats = deps.db.dailyStats();
  const cal = deps.db.calibrationStats();
  const top1 = snap?.top[0];
  const top3 = snap?.top[2];
  const ourUsd = snap?.ourConfirmedValue ? Number(snap.ourConfirmedValue) / 1e6 : 0;
  const judgementUsd = snap?.ourJudgementBounties
    ? Number(snap.ourJudgementBounties) / 1e6
    : stats.judgementEarnedUsd;
  const settlementUsd = snap?.ourSettlementBounties
    ? Number(snap.ourSettlementBounties) / 1e6
    : 0;
  const best = stats.bestToday
    ? {
        question:
          deps.db.getMarket(stats.bestToday.marketAddress)?.question ??
          stats.bestToday.marketAddress,
        earnedUsd: stats.bestToday.bountyUsd,
      }
    : undefined;

  const embed = buildDailyReportEmbed({
    rank: snap?.ourRank ?? null,
    rankDelta: null,
    ourUsd,
    top1: top1
      ? { label: top1.label ?? top1.wallet.slice(0, 8), usd: Number(top1.confirmedValue) / 1e6 }
      : undefined,
    top3: top3
      ? { label: top3.label ?? top3.wallet.slice(0, 8), usd: Number(top3.confirmedValue) / 1e6 }
      : undefined,
    judgedCount: deps.db.judgedCount(),
    judgedMarkets: deps.db.distinctJudgedMarkets(),
    qualifyMinJudged: QUALIFY_MIN_JUDGED,
    qualifyMinMarkets: QUALIFY_MIN_MARKETS,
    earnedTodayUsd: stats.earnedTodayUsd,
    earnedTotalUsd: stats.earnedTotalUsd,
    judgementEarnedUsd: judgementUsd,
    settlementEarnedUsd: settlementUsd,
    bestSubmission: best,
    tavilyUsed: deps.db.providerQuotaSnapshot().tavily.usedToday,
    tavilyCap: deps.db.providerQuotaSnapshot().tavily.effectiveDailyCap,
    deepseekSpendUsd: deps.db.deepseekSpendUsd(),
    deepseekCapUsd: DEEPSEEK_HARD_CAP_USD,
    calibration: cal
      ? { avgScore: cal.avgPredictedOverall, paidRate: cal.paidRate }
      : undefined,
    providerUsage:
      providerUsageLine(deps.db) +
      (learnLoopLine(deps.db) ? ` · ${learnLoopLine(deps.db)}` : ""),
  });
  await deps.discord.postAlert(embed).catch(() => false);
  await deps.telegram
    .sendUrgent(
      formatDailySummaryHtml({
        rank: snap?.ourRank ?? null,
        ourUsd,
        earnedTodayUsd: stats.earnedTodayUsd,
        judgedCount: deps.db.judgedCount(),
        qualifyMinJudged: QUALIFY_MIN_JUDGED,
        marketsQualified: deps.db.distinctJudgedMarkets(),
        qualifyMinMarkets: QUALIFY_MIN_MARKETS,
        tavilyUsed: deps.db.providerQuotaSnapshot().tavily.usedToday,
        tavilyCap: deps.db.providerQuotaSnapshot().tavily.effectiveDailyCap,
        deepseekUsd: deps.db.deepseekSpendUsd(),
        deepseekCap: DEEPSEEK_HARD_CAP_USD,
        providerUsage: providerUsageLine(deps.db),
        topLine: learnLoopLine(deps.db),
      }),
    )
    .catch(() => false);
  deps.db.setState("last_daily_report", new Date().toISOString());
}

/** True at 08:00 or 20:00 WAT (UTC+1) when we haven't reported in that hour. */
function shouldReportNow(db: DelphiDb): boolean {
  const watHour = new Date(Date.now() + 3600e3).getUTCHours();
  if (watHour !== 8 && watHour !== 20) return false;
  const last = db.getState("last_daily_report");
  if (!last) return true;
  const lastDate = new Date(last);
  const now = new Date();
  return (
    lastDate.getUTCDate() !== now.getUTCDate() ||
    new Date(lastDate.getTime() + 3600e3).getUTCHours() !== watHour
  );
}

// ---------------------------------------------------------------------------
// Scheduler
// ---------------------------------------------------------------------------


// ---------------------------------------------------------------------------
// Module-level singleton guard — exactly ONE scheduler may ever run.
// ---------------------------------------------------------------------------

let activeSchedulers = 0;

/** For tests + telemetry: how many schedulers are live right now. */
export function getActiveSchedulerCount(): number {
  return activeSchedulers;
}

export function startScheduler(deps: SchedulerDeps): () => void {
  if (activeSchedulers > 0) {
    throw new Error(
      "DUPLICATE_SCHEDULER: another scheduler instance is already running",
    );
  }
  activeSchedulers++;

  const featureGuard = new FeatureGuard({
    db: deps.db,
    telegram: deps.telegram,
  });
  // Learned per-host poll speeds survive restarts via the host_pacing table.
  defaultHostGuard.attachDb(deps.db);
  // Release-race GitHub auth (5000/hr + ETag) — never logged.
  defaultHostGuard.setGithubToken(deps.cfg.githubToken);
  const guardedHttp =
    deps.cfg.hostLimiterEnabled !== false
      ? guardedFetch(defaultHostGuard)
      : undefined;

  const reportTaskError = (name: string, e: unknown) => {
    const msg = e instanceof Error ? e.message : String(e);
    deps.db.setState("last_scheduler_error", `${name}: ${msg.slice(0, 180)}`);
    logFeedback({
      category: "other",
      title: `Scheduler task "${name}" failed`,
      details: msg,
    });
  };

  // Stall-alarm anchor: this boot marks the freshest "alive" timestamp.
  deps.db.setState("startup_at", new Date().toISOString());
  // Repair last_submitted_at on boot — the state key can go stale vs the
  // submissions table (e.g. after older versions skipped recording it).
  {
    const latestSub = deps.db.latestSubmissionAt();
    const storedSub = deps.db.getState("last_submitted_at");
    if (
      latestSub &&
      (!storedSub || Date.parse(latestSub) > Date.parse(storedSub))
    ) {
      deps.db.setState("last_submitted_at", latestSub);
    }
  }

  let latestRanked: Awaited<
    ReturnType<typeof fetchAndStoreMarkets>
  >["rankedOpenMarkets"] = [];
  let latestLimits: {
    submitsLeftThisHour: number;
    submitsPerHour: number;
    submissionsPerMarket?: number;
  } | null = null;
  let marketsEtag: string | null = null;
  let marketsBackoffUntilMs = 0;
  let markets304Count = 0;
  let hotWatchlist = new Map<string, HotMarketEntry>();

  // ---------------------------------------------------------------------
  // Worker pool — priority 100 (new market / burst source change) >
  // 50 (normal watched source change) > 10 (periodic search refresh).
  // Max MAX_WORKER_CONCURRENCY concurrent market workers; a slow market
  // never blocks others, and a market never runs concurrently with itself.
  // ---------------------------------------------------------------------

  const workQueue: QueueableWorkItem[] = [];
  const queuedAddrs = new Set<string>();
  const inFlightMarkets = new Set<string>();

  const isTop20Ev = (addr: string): boolean => {
    const top20 = new Set(
      latestRanked.map((x) => x.market.address).slice(0, 20),
    );
    return top20.has(addr);
  };
  const enqueue = (
    r: { market: CompetitionMarket; ranking?: MarketRanking },
    priority: number,
    reason: string,
    extra: Pick<
      QueueableWorkItem,
      "triggerKind" | "rssItem" | "potShockContext"
    > = {},
  ): void => {
    const addr = r.market.address;
    if (inFlightMarkets.has(addr)) return;
    // A higher-priority trigger upgrades the queued item in place —
    // a market already waiting at 10/50 must jump to 150/160/200 when a
    // breaking event fires instead of silently staying behind.
    if (queuedAddrs.has(addr)) {
      const action = upsertWorkItem(workQueue, {
        market: r.market,
        ranking: r.ranking,
        priority,
        reason,
        ...extra,
      });
      if (action === "upgraded") void pumpWorkers();
      return;
    }
    // Periodic sweeps respect the 25-min no-new-evidence cooldown; live
    // source_change / new_market_30m triggers always bypass it.
    if (reason === "periodic" && isOnNoNewCooldown(deps.db, addr)) return;
    queuedAddrs.add(addr);
    upsertWorkItem(workQueue, {
      market: r.market,
      ranking: r.ranking,
      priority,
      reason,
      ...extra,
    });
    void pumpWorkers();
  };

  const pumpWorkers = (): void => {
    while (workQueue.length > 0) {
      const head = workQueue[0]!;
      // Dedicated blitz preemption slot: a priority-200 head item starts
      // IMMEDIATELY even when all normal sweep workers are occupied.
      const limit =
        head.priority >= 200
          ? BLITZ_MAX_CONCURRENCY
          : MAX_WORKER_CONCURRENCY;
      if (inFlightMarkets.size >= limit) break;
      const item = workQueue.shift()!;
      queuedAddrs.delete(item.market.address);
      if (inFlightMarkets.has(item.market.address)) continue;
      inFlightMarkets.add(item.market.address);
      void (async () => {
        try {
          if (!isPaused(deps.db)) {
            await runResearchCycle(
              [
                {
                  market: item.market,
                  ranking: item.ranking ?? {
                    eligible: true,
                    score: 0,
                    priorityTier: 3,
                    isNewMarket: item.priority >= 100,
                    isUrgentCutoff: false,
                    hoursToCutoff: 0,
                    judgementRemainingUsd: 0,
                  },
                },
              ],
              deps,
              {
                sniper: item.priority >= 100,
                allowPaidSearch:
                  item.priority >= 100 ||
                  item.ranking?.isUrgentCutoff === true ||
                  isTop20Ev(item.market.address),
                concurrency: 1,
                qualifyMode:
                  deps.db.getState("qualify_mode_active") === "1",
                limits: latestLimits ?? undefined,
                newMarketBlitz: item.triggerKind === "new_market_blitz",
                useSerperNews:
                  item.triggerKind === "new_market_blitz" ||
                  item.triggerKind === "new_market_2h" ||
                  item.triggerKind === "settlement_sniper" ||
                  item.triggerKind === "rss_trigger" ||
                  item.triggerKind === "pot_shock",
                potShockContext: item.potShockContext,
                rssTrigger: item.rssItem,
                tier1QueueFlag:
                  item.triggerKind === "new_market_blitz" ||
                  item.triggerKind === "new_market_2h"
                    ? "sniper"
                    : item.triggerKind === "rss_trigger"
                      ? "rss"
                      : item.triggerKind === "pot_shock"
                        ? "pot_shock"
                        : item.triggerKind === "settlement_sniper"
                          ? "settlement_sniper"
                          : undefined,
              },
            );
          }
        } catch (e) {
          reportTaskError(`worker:${item.reason}`, e);
        } finally {
          inFlightMarkets.delete(item.market.address);
          pumpWorkers();
        }
      })();
    }
  };

  // ---------------------------------------------------------------------
  // Timed tasks — every one dispatched from the single master tick.
  // ---------------------------------------------------------------------

  /** marketsPoll (30s) — ETag-conditional markets.json; sniper on new
   *  rows. /v1/limits refreshes at most every 2 min (or on a new-market
   *  burst) — the 30s tick must not spam Delphi. */
  let lastLimitsAt = 0;
  const pollMarkets = async () => {
    const refreshLimits = async () => {
      const limits = await deps.delphi.getLimits().catch(() => null);
      if (limits) {
        latestLimits = limits.data;
        lastLimitsAt = Date.now();
        await checkStanding(deps, limits.data);
      }
    };
    if (Date.now() - lastLimitsAt >= 120_000) await refreshLimits();
    let res: Awaited<ReturnType<typeof fetchAndStoreMarkets>>;
    try {
      res = await fetchAndStoreMarkets(deps.db, deps.cfg, {
        submissionsPerMarket: latestLimits?.submissionsPerMarket,
        etag: marketsEtag ?? undefined,
      });
    } catch (e) {
      if (e instanceof MarketsHttpError && isMarketsBackoffStatus(e.status)) {
        marketsBackoffUntilMs = Date.now() + MARKETS_BACKOFF_DURATION_MS;
        console.log(
          `[markets-poll] HTTP ${e.status} — backing off to 30s polls for ${MARKETS_BACKOFF_DURATION_MS / 1000}s`,
        );
        return;
      }
      throw e;
    }
    marketsBackoffUntilMs = 0;
    if (res.etag) marketsEtag = res.etag;
    if (res.notModified) {
      markets304Count++;
      deps.db.setState("markets_poll_304_count", String(markets304Count));
      if (markets304Count === 1 || markets304Count % 12 === 0) {
        console.log(
          `[markets-poll] 304 not-modified (total=${markets304Count})`,
        );
      }
      return; // keep last rankedOpenMarkets — zero work.
    }
    latestRanked = res.rankedOpenMarkets;
    hotWatchlist = buildHotWatchlist(latestRanked);
    if (deps.cfg.sourceWatcherEnabled !== false) {
      await featureGuard.runGuarded(
        "sourceWatcher",
        "src/pipeline/sourceWatcher.ts",
        "SOURCE_WATCHER_ENABLED",
        async () => {
          for (const r of latestRanked) {
            if (
              deps.db.listWatchedSourcesForMarket(r.market.address)
                .length === 0
            ) {
              discoverWatchedSourcesForMarket(r.market, deps.db);
            }
          }
        },
      );
    }
    if (res.newMarkets.length) {
      await refreshLimits(); // fresh standing + slots for the sniper burst
      deps.telegram.queueNonUrgent(
        formatNewWaveHtml({
          count: res.newMarkets.length,
          topQuestions: res.newMarkets.slice(0, 5).map((m) => m.question),
        }),
      );
      if (deps.cfg.aggressiveSniperEnabled !== false) {
        await featureGuard.runGuarded(
          "sourceWatcher",
          "src/pipeline/sourceWatcher.ts",
          "SOURCE_WATCHER_ENABLED",
          async () => {
            if (deps.cfg.sourceWatcherEnabled !== false) {
              for (const m of res.newMarkets) {
                discoverWatchedSourcesForMarket(m, deps.db);
                if (deps.cfg.prewrittenNotesEnabled !== false) {
                  prepareReleaseRaceDraftsForMarket(m, deps.db);
                }
              }
            }
          },
        );
        const rankedBy = new Map(
          res.rankedOpenMarkets.map((r) => [r.market.address, r] as const),
        );
        for (const m of res.newMarkets) {
          if (m.status !== "open" || !m.evidenceOpen) continue;
          // Zero-second blitz — a brand-new open market NEVER waits out
          // the 25-min no-new-evidence cooldown and jumps every queue.
          deps.db.clearMarketNoNewEvidence(m.address);
          const r = rankedBy.get(m.address);
          enqueue(r ?? { market: m }, 200, "new_market_blitz", {
            triggerKind: "new_market_blitz",
          });
        }
      }
    }
    if (deps.cfg.aggressiveSniperEnabled !== false) {
      // Fresh-market catch-up: ANY open market listed within the last
      // 2 hours with zero of our submissions gets a sniper-flagged
      // research pass — a <15m drop jumps at priority 200 as a full
      // new_market_blitz, 15m–2h runs at priority 100 with the same
      // Serper-news + sniper fast lane.
      for (const r of res.rankedOpenMarkets) {
        const listedMs = Date.parse(r.market.listedAt ?? "");
        if (
          Number.isFinite(listedMs) &&
          Date.now() - listedMs <= 120 * 60_000 &&
          deps.db.totalSubmissionsOnMarket(r.market.address) === 0
        ) {
          if (Date.now() - listedMs <= 15 * 60_000) {
            enqueue(r, 200, "new_market_blitz", {
              triggerKind: "new_market_blitz",
            });
          } else {
            enqueue(r, 100, "new_market_2h", {
              triggerKind: "new_market_2h",
            });
          }
        }
      }
      // Live pot-drop / odds-shock radar — a competitor's submission or a
      // >=5-point odds swing fires an immediate follow-up pass (5-min dedup).
      for (const shock of res.shockedMarkets) {
        const key = `pot_shock_last_ms_${shock.market.address}`;
        const lastMs = Number(deps.db.getState(key) ?? "0");
        if (lastMs > 0 && Date.now() - lastMs < 5 * 60_000) continue;
        deps.db.setState(key, String(Date.now()));
        deps.db.clearMarketNoNewEvidence(shock.market.address);
        const r = hotWatchlist.get(shock.market.address);
        enqueue(r ?? { market: shock.market }, 160, "pot_shock", {
          triggerKind: "pot_shock",
          potShockContext: shock.reason,
        });
      }
      // Final-3h settlement-pot sniper — a contested market with an intact
      // settlement pot jumps the queue even when judgement is drained
      // (10-min per-market pacing so 30s polls don't burn Serper every tick).
      for (const r of res.rankedOpenMarkets) {
        if (r.ranking.isSettlementSniper) {
          const skey = `settlement_sniper_last_ms_${r.market.address}`;
          const lastMs = Number(deps.db.getState(skey) ?? "0");
          if (lastMs > 0 && Date.now() - lastMs < 10 * 60_000) continue;
          deps.db.setState(skey, String(Date.now()));
          enqueue(r, 140, "settlement_sniper", {
            triggerKind: "settlement_sniper",
          });
        }
      }
    }
    if (res.newlySettledMarkets.length) {
      await processNewlySettledMarkets(deps, res.newlySettledMarkets);
    }
  };

  /** sourceWatch (10s) — watched-source polling (12s burst / 60s normal);
   *  watched_sources cover the release-calendar official pages already. */
  const sourceWatch = async () => {
    await featureGuard.runGuarded(
      "sourceWatcher",
      "src/pipeline/sourceWatcher.ts",
      "SOURCE_WATCHER_ENABLED",
      async () => {
        const triggers = await pollWatchedSources(
          deps.db,
          latestRanked.map((r) => r.market),
          {
            cfg: deps.cfg,
            guard: deps.cfg.hostLimiterEnabled !== false ? defaultHostGuard : undefined,
          },
        );
        for (const t of triggers) {
          const r = hotWatchlist.get(t.marketAddress);
          if (r) {
            deps.db.setState(
              `watcher_change_ms_${t.marketAddress}`,
              String(t.detectedAtMs),
            );
            // Release-race fast path — deterministic tag/release event →
            // pre-written note → full precision gates → sniper drain in
            // milliseconds. Falls back to the normal worker enqueue only
            // when no deterministic event matched (e.g. a merged
            // release-prep PR leading signal).
            if (isReleaseMarket(r.market)) {
              const handled = await handleReleaseRaceTrigger(
                deps,
                r.market,
                t,
                defaultHostGuard,
              ).catch(() => false);
              if (handled) continue;
              // Pure page churn (no real tag/release event) on a cooled-down
              // market must not re-hammer research outside the burst window.
              if (!t.inBurst && isOnNoNewCooldown(deps.db, t.marketAddress)) {
                continue;
              }
            }
            enqueue(r, t.inBurst ? 100 : 50, "source_change");
          }
        }
      },
    );
  };

  /** rssWatch (60s) — live official RSS/Atom feeds; a fresh <item> is a
   *  breaking primary event worth an immediate priority-150 pass. */
  const rssWatch = async () => {
    await featureGuard.runGuarded(
      "sourceWatcher",
      "src/pipeline/sourceWatcher.ts",
      "SOURCE_WATCHER_ENABLED",
      async () => {
        if (deps.cfg.sourceWatcherEnabled === false) return;
        const { triggers } = await pollOfficialRssFeeds(
          deps.db,
          latestRanked.map((r) => r.market),
        );
        for (const t of triggers) {
          deps.db.clearMarketNoNewEvidence(t.marketAddress);
          const r = hotWatchlist.get(t.marketAddress);
          if (r) {
            enqueue(r, 150, "rss_trigger", {
              triggerKind: "rss_trigger",
              rssItem: {
                title: t.title,
                url: t.url,
                pubDate: t.pubDate,
                summary: t.summary,
              },
            });
          }
        }
      },
    );
  };

  /** searchSweep (8m) — full-market rotation back into the pool at priority 10. */
  const searchSweep = async () => {
    await syncQualifyMode(deps.db, deps.telegram).catch(() => undefined);
    for (const r of selectNextSweepBatch(latestRanked, deps.db, 20)) {
      if (r.ranking?.isSettlementSniper) {
        enqueue(r, 140, "settlement_sniper", {
          triggerKind: "settlement_sniper",
        });
      } else {
        enqueue(r, 10, "periodic");
      }
    }
  };

  /** pollSubmissions (2m) — verdict polling + the submit-queue drain. */
  const pollSubs = async () => {
    await pollActiveSubmissions(deps);
    await drainSubmitQueue(deps);
  };

  /** leaderboard (60m). */
  const leaderboard = async () => {
    const r = await fetchLeaderboard(deps.db, deps.cfg);
    if (shouldPingRankChange(r) && r.ourEntry) {
      deps.telegram.queueNonUrgent(
        `🏆 Rank #${r.ourEntry.rank} (${r.rankDelta !== null && r.rankDelta > 0 ? "▲" : "•"}${r.rankDelta !== null && r.rankDelta !== 0 ? Math.abs(r.rankDelta) : ""}) · $${(Number(r.ourEntry.confirmedValue) / 1e6).toFixed(2)}`,
      );
    }
  };

  /** calendarRebuild (3h) — snipe calendar + watcher discovery + drafts. */
  const rebuildCalendar = async () => {
    try {
      await rebuildSnipeCalendar(
        { db: deps.db, cfg: deps.cfg, delphi: deps.delphi, fetchFn: guardedHttp },
        { verifyOfficialPage: true, allowPreEvent: true },
      );
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      console.error(`[calendar] rebuild failed: ${msg}`);
      await deps.telegram
        .sendUrgent(`⚠️ Snipe calendar rebuild failed: ${msg}`)
        .catch(() => false);
    }
    await featureGuard.runGuarded(
      "sourceWatcher",
      "src/pipeline/sourceWatcher.ts",
      "SOURCE_WATCHER_ENABLED",
      async () => {
        if (deps.cfg.sourceWatcherEnabled === false) return;
        for (const r of latestRanked) {
          discoverWatchedSourcesForMarket(r.market, deps.db);
        }
      },
    );
    if (deps.cfg.prewrittenNotesEnabled !== false) {
      await featureGuard.runGuarded(
        "prewrittenNotes",
        "src/pipeline/prewrittenNotes.ts",
        "PREWRITTEN_NOTES_ENABLED",
        async () => {
          for (const r of latestRanked) {
            const rel = deps.db.nextReleaseForMarket(r.market.address);
            if (rel) {
              preparePrewrittenDraftsForMarket(r.market, rel, deps.db);
            }
            prepareReleaseRaceDraftsForMarket(r.market, deps.db);
          }
        },
      );
    }
  };

  /** housekeep (5m) — qualify sync, approvals, dashboards, reports, caps,
   *  artifact cleanup, blocked-host >1h alerts, watcher telemetry. */
  const housekeep = async () => {
    await syncQualifyMode(deps.db, deps.telegram).catch(() => undefined);
    expireApprovals(deps);

    if (uiV2Enabled()) {
      await upsertDiscordDashboard(deps.db, deps.discord).catch(() => {});
    }
    // Pinned Telegram status — edits send zero notification pings.
    await upsertTelegramDashboard(deps.db, deps.telegram).catch(() => {});

    // 8:00 AM WAT daily re-ping of held approvals (once per WAT day).
    const nowWat = new Date();
    const watNow = watDay(nowWat);
    const watHour = Number(
      new Intl.DateTimeFormat("en-GB", {
        timeZone: "Africa/Lagos",
        hour: "2-digit",
        hour12: false,
      }).format(nowWat),
    );
    if (watHour >= 8 && deps.db.getState("last_held_reping_wat") !== watNow) {
      deps.db.setState("last_held_reping_wat", watNow);
      const n = await rePingHeldApprovals(deps);
      if (n > 0) {
        await deps.telegram
          ?.sendUrgent(`📨 Re-pinged ${n} held approval(s) — buttons are live.`)
          .catch(() => false);
      }
    }

    if (shouldReportNow(deps.db)) await dailyReport(deps);

    // API budget alerts: once/day per provider at >=80% of its daily cap.
    if (deps.router) {
      const dayKey = new Date().toISOString().slice(0, 10);
      for (const a of deps.router.dailyCapAlerts()) {
        const flag = `cap_alert_${a.name}_${dayKey}`;
        if (deps.db.getState(flag)) continue;
        deps.db.setState(flag, "1");
        await deps.telegram
          .sendUrgent(
            `⚠️ <b>API budget</b> — ${a.name} at ${Math.round(a.usedPct * 100)}% ` +
              `of its daily cap.`,
          )
          .catch(() => false);
      }
    }

    // Gemini reset passed -> re-check deferred notes, then dispatch.
    await drainAwaitingChecker(deps).catch(() => 0);

    cleanupOldArtifacts(deps.cfg.artifactsDir, {
      maxAgeMs: ARTIFACT_MAX_AGE_MS,
      protectedPaths: deps.db.protectedArtifactPaths(),
    });

    // Host alerting — recovery pings, deduped >1h blocks, 3h summary.
    if (deps.cfg.hostLimiterEnabled !== false) {
      await runHostAlerting(deps).catch(() => undefined);
    }

    // Watcher telemetry snapshot for the admin panel + prunes.
    const since24 = new Date(Date.now() - 24 * 3600e3).toISOString();
    deps.db.setState(
      "watcher_stats_json",
      JSON.stringify({
        ...deps.db.watchedSourcesStats(since24),
        ...defaultHostGuard.getStats(),
        blockedDetails: defaultHostGuard.getBlockedDetails(),
        hostPacing: deps.db
          .listHostPacing()
          .map((r) => ({
            host: r.host,
            intervalMs: r.interval_ms,
            burstTolerant: r.burst_tolerant === 1,
            lastCause: r.last_cause,
          })),
        disabledFeatures: featureGuard.disabledFeatures(),
      }),
    );
    deps.db.pruneWatchedSources(
      new Set(latestRanked.map((r) => r.market.address)),
    );
    deps.db.prunePrewrittenDrafts(new Date().toISOString());

    // Stuck-state watchdog: requeue >10-min awaiting_checker/drafting rows
    // once, drop them to `stale` on the second pass.
    await watchdogStuckCandidates(deps).catch(() => ({
      requeued: 0,
      promoted: 0,
      dropped: 0,
    }));

    // Self-reporting: >60% single-gate kill in 1h / 0 submits in 3h with
    // candidates — deduped Telegram alerts.
    await runSelfReportingAlerts(deps).catch(() => ({
      gateAlerts: [] as string[],
      dryAlert: false,
    }));

    await deps.telegram.flushBatch();
  };

  // ---------------------------------------------------------------------
  // ONE master tick — 5s cadence dispatching every timed task by its own
  // interval, with per-task in-flight flags so a slow task never overlaps
  // itself or blocks the others.
  // ---------------------------------------------------------------------

  const lastRun = new Map<string, number>();
  const inFlightTasks = new Set<string>();
  const runTask = (name: string, fn: () => Promise<void>): void => {
    if (inFlightTasks.has(name)) return;
    inFlightTasks.add(name);
    lastRun.set(name, Date.now());
    void (async () => {
      try {
        await fn();
      } catch (e) {
        reportTaskError(name, e);
      } finally {
        inFlightTasks.delete(name);
      }
    })();
  };
  const due = (name: string, intervalMs: number): boolean => {
    if (inFlightTasks.has(name)) return false;
    return Date.now() - (lastRun.get(name) ?? 0) >= intervalMs;
  };

  const tick = (): void => {
    if (isPaused(deps.db)) return;
    if (due("marketsPoll", nextMarketsPollIntervalMs(Date.now(), marketsBackoffUntilMs))) {
      runTask("marketsPoll", pollMarkets);
    }
    if (due("sourceWatch", SOURCE_WATCH_INTERVAL_MS)) {
      runTask("sourceWatch", sourceWatch);
    }
    if (due("rssWatch", RSS_WATCH_INTERVAL_MS)) {
      runTask("rssWatch", rssWatch);
    }
    if (due("searchSweep", SEARCH_SWEEP_INTERVAL_MS)) {
      runTask("searchSweep", searchSweep);
    }
    if (due("pollSubs", SUBMISSION_POLL_MS)) {
      runTask("pollSubs", pollSubs);
    }
    if (due("housekeep", HOUSEKEEP_MS)) {
      runTask("housekeep", housekeep);
    }
    if (due("leaderboard", LEADERBOARD_INTERVAL_MS)) {
      runTask("leaderboard", leaderboard);
    }
    if (due("calendarRebuild", CALENDAR_REBUILD_INTERVAL_MS)) {
      runTask("calendarRebuild", rebuildCalendar);
    }
  };

  // Kick off immediately — markets FIRST so latestRanked is populated,
  // THEN the calendar rebuild (watched-source discovery + pre-written
  // drafts see the ranked set right away instead of waiting 3h).
  void (async () => {
    await pollMarkets().catch((e) => reportTaskError("marketsPoll", e));
    await upsertTelegramDashboard(deps.db, deps.telegram).catch(() => {});
    await rebuildCalendar().catch((e) => reportTaskError("calendarRebuild", e));
    lastRun.set("leaderboard", Date.now() - LEADERBOARD_INTERVAL_MS); // due now
    tick();
  })();

  const timer = setInterval(tick, MASTER_TICK_MS); // the ONLY timer handle.

  let stopped = false;
  return () => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    activeSchedulers = Math.max(0, activeSchedulers - 1);
  };
}
