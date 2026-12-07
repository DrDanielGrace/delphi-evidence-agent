import type { Submission } from "@gensyn-ai/gensyn-delphi-sdk";
import {
  COMPETITION_DEADLINE_MS,
  DEEPSEEK_HARD_CAP_USD,
  DRY_SPELL_ALERT_MS,
  LEADERBOARD_INTERVAL_MS,
  POLL_MARKETS_INTERVAL_MS,
  QUALIFY_MIN_JUDGED,
  QUALIFY_MIN_MARKETS,
  RESEARCH_COOLDOWN_MS,
  RESEARCH_CYCLE_INTERVAL_MS,
} from "./config/scoring.js";
import type { Config } from "./config/env.js";
import type { DelphiDb, SubmissionRecord } from "./db/sqlite.js";
import type { CompetitionMarket } from "./types.js";
import { parseSettledOutcome } from "./types.js";
import type { DelphiEvidenceClient } from "./delphi/client.js";
import { fetchAndStoreMarkets } from "./delphi/markets.js";
import { correlateLeaderSpy, fetchLeaderboard } from "./delphi/leaderboard.js";
import {
  autoSubmitAllowed,
  drainSubmitQueue,
  runResearchCycle,
  type ResearchDeps,
} from "./pipeline/researcher.js";
import {
  checkNeutralWording,
  isNearDuplicateText,
} from "./utils/sanitize.js";
import { isOfficialPrimaryDomain } from "./sources/search.js";
import {
  pollReleaseCalendar,
  rebuildSnipeCalendar,
} from "./pipeline/releaseCalendar.js";
import { syncQualifyMode } from "./pipeline/qualifyMode.js";
import {
  buildAlertEmbed,
  buildDailyReportEmbed,
  buildSubmissionEmbed,
  DiscordNotifier,
} from "./notify/discord.js";
import {
  formatAlertHtml,
  formatDailySummaryHtml,
  formatNewWaveHtml,
  formatQualifiedHtml,
  formatVerdictHtml,
  TelegramNotifier,
} from "./notify/telegram.js";
import { logFeedback } from "./feedback/logger.js";
import { expireApprovals, rePingHeldApprovals, requestApproval, watDay } from "./pipeline/approval.js";
import { cleanupOldArtifacts } from "./utils/artifactCleanup.js";
import {
  buildDiscordVerdictEmbed,
  formatVerdictV2,
  uiV2Enabled,
  upsertDiscordDashboard,
} from "./notify/uiV2.js";

export interface SchedulerDeps extends ResearchDeps {
  cfg: Config;
  db: DelphiDb;
  delphi: DelphiEvidenceClient;
  discord: DiscordNotifier;
  telegram: TelegramNotifier;
}

const NEW_MARKET_REFRESH_MS = 30 * 60_000;
const SECOND_SHOT_REFRESH_MS = 45 * 60_000;

/**
 * Which ranked markets are due for research this sweep.
 * Cooldown bypass rules (a stale `potDropping` flag is permanently true for
 * ~45 markets and must NOT bypass the 90m cooldown — that bug starved the
 * other 57 open markets):
 *   • never researched (lastResearchedAt === null)  -> always due, sorted first
 *   • normal                                        -> every RESEARCH_COOLDOWN_MS (90m)
 *   • new listing                                   -> every 30m
 *   • second-shot cutoff window                     -> every 45m
 *   • NEW pot drop since the last research pass     -> immediately
 */
/** Anti-re-search: a full sweep finding nothing new backs off 6 hours. */
export const NO_NEW_COOLDOWN_MS = 6 * 60 * 60 * 1000;

export function filterDueMarkets<
  T extends {
    market: { address: string };
    ranking: { isNewMarket?: boolean; potDropping?: boolean; secondShot?: boolean };
  },
>(ranked: T[], db: DelphiDb, nowMs: number): T[] {
  const due = ranked.filter((r) => {
    const last = db.lastResearchedAt(r.market.address);
    if (!last) return true;
    // No-new-evidence cooldown: skip until 6h after the empty sweep OR the
    // market's next release window, whichever comes first. This gate is
    // absolute — potDropSince and secondShot do NOT bypass it.
    const noNewAt = db.lastNoNewEvidenceAt(r.market.address);
    if (noNewAt) {
      const noNewMs = Date.parse(noNewAt);
      const nextRelease = db.nextReleaseForMarket(r.market.address);
      const releaseDueMs = nextRelease
        ? (nextRelease.windowStartUtc
            ? Date.parse(nextRelease.windowStartUtc)
            : Date.parse(nextRelease.scheduledUtc) -
              nextRelease.windowBeforeMin * 60_000)
        : Infinity;
      // Only an UPCOMING release window may shorten the cooldown — a
      // window already past at mark-time must not make the market
      // instantly re-due every sweep.
      const nextAllowedMs =
        releaseDueMs > noNewMs
          ? Math.min(noNewMs + NO_NEW_COOLDOWN_MS, releaseDueMs)
          : noNewMs + NO_NEW_COOLDOWN_MS;
      if (nowMs < nextAllowedMs) return false;
      // Cooldown elapsed OR the release window opened — due regardless of
      // the normal refresh rules below.
      return true;
    }
    const sinceLast = nowMs - Date.parse(last);
    if (sinceLast >= RESEARCH_COOLDOWN_MS) return true;
    if (r.ranking.isNewMarket && sinceLast >= NEW_MARKET_REFRESH_MS) return true;
    if (r.ranking.secondShot && sinceLast >= SECOND_SHOT_REFRESH_MS) return true;
    if (db.potDropSince(r.market.address, last) >= 0.5) return true;
    return false;
  });
  // Never-researched markets first — sweep the whole open board before
  // re-checking hot ones.
  due.sort(
    (a, b) =>
      (db.lastResearchedAt(a.market.address) ? 1 : 0) -
      (db.lastResearchedAt(b.market.address) ? 1 : 0),
  );
  return due;
}

const SUBMISSION_POLL_MS = 2 * 60 * 1000;
const SUBMIT_DISPATCH_MS = 3 * 60 * 1000; // dispatcher drains queued_ready every 3 min
const HOUSEKEEP_MS = 5 * 60 * 1000;
const QUAL_PACE_ALERT_MS = 6 * 60 * 60 * 1000; // 6h qualification-pace check
const STALL_ALARM_MS = 2 * 60 * 60 * 1000; // 2h stall alarm + near-miss auto-send
const NEAR_MISS_WINDOW_MS = 6 * 60 * 60 * 1000; // near-misses from last 6h
const HEARTBEAT_MS = 2 * 60 * 60 * 1000; // 2h Telegram ping
const NO_SUBMISSION_ALERT_MS = 6 * 60 * 60 * 1000; // 6h silence alert
const ARTIFACT_MAX_AGE_MS = 48 * 60 * 60 * 1000; // delete artifacts older than 48h
const CALENDAR_REBUILD_INTERVAL_MS = 3 * 60 * 60 * 1000; // 3h snipe-calendar rebuild

export function isPaused(db: DelphiDb): boolean {
  return db.getState("paused") === "1";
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

  const market = deps.db.getMarket(sub.marketAddress);
  const question = market?.question ?? sub.marketAddress;
  const marketUrl = market?.delphiUrl ?? "";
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

// ---------------------------------------------------------------------------
// Dry-spell watchdog (never auto-lowers the bar)
// ---------------------------------------------------------------------------

export async function drySpellCheck(
  deps: SchedulerDeps,
  nowMs = Date.now(),
): Promise<void> {
  if (isPaused(deps.db)) return;
  const lastAt = deps.db.getState("last_qualifying_at");
  const lastQualifying = lastAt ? Date.parse(lastAt) : nowMs; // initialized at startup
  if (nowMs - lastQualifying < DRY_SPELL_ALERT_MS) return;
  const lastAlert = deps.db.getState("last_dry_spell_alert");
  if (lastAlert && nowMs - Date.parse(lastAlert) < DRY_SPELL_ALERT_MS) return;

  const hours = (nowMs - lastQualifying) / 3600e3;
  const msg =
    `No qualifying candidate (gate-pass) in ${hours.toFixed(1)}h. ` +
    `Gate stays firm — check API keys/budgets, not the bar.`;
  await deps.discord.postAlert(buildAlertEmbed("Dry spell", msg)).catch(() => false);
  await deps.telegram
    .sendUrgent(formatAlertHtml({ title: "Dry spell", detail: msg }))
    .catch(() => false);
  deps.db.setState("last_dry_spell_alert", new Date(nowMs).toISOString());
}

// ---------------------------------------------------------------------------
// Qualification Guard — pace check vs the competition deadline
// ---------------------------------------------------------------------------

/**
 * 6h pace check: need QUALIFY_MIN_JUDGED judged submissions across
 * QUALIFY_MIN_MARKETS markets before COMPETITION_DEADLINE_MS. When behind
 * pace (or <48h left and still short), Telegram Daniel the top-3 held
 * picks — their Approve/Skip buttons are already live on their cards.
 */
export async function qualificationPaceCheck(
  deps: SchedulerDeps,
  nowMs = Date.now(),
): Promise<void> {
  const judged = deps.db.judgedCount();
  const markets = deps.db.distinctJudgedMarkets();
  if (judged >= QUALIFY_MIN_JUDGED && markets >= QUALIFY_MIN_MARKETS) return;
  const msLeft = COMPETITION_DEADLINE_MS - nowMs;
  if (msLeft <= 0) return;

  const firstSub = deps.db.firstSubmissionAt();
  const startMs = firstSub ? Date.parse(firstSub) : nowMs;
  const total = Math.max(1, COMPETITION_DEADLINE_MS - startMs);
  const elapsedFraction = Math.max(0, Math.min(1, (nowMs - startMs) / total));
  const targetJudged = Math.ceil(QUALIFY_MIN_JUDGED * elapsedFraction);
  const behind =
    judged < targetJudged ||
    (msLeft < 48 * 3600e3 && judged < QUALIFY_MIN_JUDGED);
  if (!behind) return;

  const lastAlert = deps.db.getState("last_qual_pace_alert");
  if (lastAlert && nowMs - Date.parse(lastAlert) < QUAL_PACE_ALERT_MS) return;
  deps.db.setState("last_qual_pace_alert", new Date(nowMs).toISOString());

  const picks = deps.db.getActiveApprovals().slice(0, 3);
  const lines = picks.map(
    (p) =>
      `#${p.id} ${p.direction ?? "?"} · ${(p.summary ?? p.note ?? "").slice(0, 110)}`,
  );
  const hoursLeft = (msLeft / 3600e3).toFixed(0);
  const msg =
    `⏱️ <b>Qualification pace alert</b> — ${judged}/${QUALIFY_MIN_JUDGED} judged ` +
    `across ${markets}/${QUALIFY_MIN_MARKETS} markets, ~${hoursLeft}h to deadline ` +
    `(pace target: ${targetJudged}).` +
    (lines.length
      ? `\nHeld picks — Approve/Skip buttons are live on their cards:\n${lines.join("\n")}`
      : `\nNo held picks right now — research is running.`);
  await deps.telegram.sendUrgent(msg).catch(() => false);
  await deps.discord
    .postAlert(buildAlertEmbed("Qualification pace", msg.replace(/<[^>]+>/g, "")))
    .catch(() => false);
}

// ---------------------------------------------------------------------------
// 2-hour Stall Alarm — surfaces top near-misses + auto-sends the best
// fallback when the miner has gone quiet.
// ---------------------------------------------------------------------------

/**
 * Rank pings go to Telegram only when we EARNED or CLIMBED —
 * rank drops and flat $0 snapshots never ping.
 */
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

/**
 * Every 5-min housekeep (throttled to once per 2h): if the account is clean
 * and >= 2h passed since the last live submission (or startup), Telegram the
 * top-5 near-miss candidates with their exact blocking gate, and auto-send
 * the single best fallback near-miss (official primary, >= 7.5 on both
 * models, safe, neutral, not a self-duplicate) when entry-state + hourly
 * slot allow.
 */
export async function stallAlarmCheck(
  deps: SchedulerDeps,
  nowMs = Date.now(),
): Promise<void> {
  if (isPaused(deps.db)) return;
  if (!autoSubmitAllowed(deps.db)) return;

  const lastSub = deps.db.getState("last_submitted_at");
  const startup = deps.db.getState("startup_at");
  const anchor = Math.max(
    lastSub ? Date.parse(lastSub) : 0,
    startup ? Date.parse(startup) : 0,
  );
  if (!anchor || nowMs - anchor < STALL_ALARM_MS) return;
  const lastAlarm = deps.db.getState("last_stall_alarm_at");
  if (lastAlarm && nowMs - Date.parse(lastAlarm) < STALL_ALARM_MS) return;
  deps.db.setState("last_stall_alarm_at", new Date(nowMs).toISOString());

  const since = new Date(nowMs - NEAR_MISS_WINDOW_MS).toISOString();
  const misses = deps.db.recentNearMisses(since, 5);
  const hours = ((nowMs - anchor) / 3600e3).toFixed(1);

  // NO approval cards — the stall alarm is informational only: it reports
  // the top near-misses + their exact failed check so Daniel sees WHY the
  // miner went quiet. (Fact-check passers submit automatically.)
  const queuedLine = "";

  const lines = misses.map((c, i) => {
    const q = (c.marketQuestion ?? c.marketAddress).slice(0, 60);
    let src = "?";
    try {
      src = c.sourceUrl ? new URL(c.sourceUrl).hostname : "?";
    } catch {
      src = (c.sourceUrl ?? "?").slice(0, 40);
    }
    const scores =
      `DS ${c.overall?.toFixed(1) ?? "?"}` +
      (c.secondOpinionOverall !== null ? ` · SO ${c.secondOpinionOverall.toFixed(1)}` : "");
    return `${i + 1}. ${q}\n   ${src} · ${scores} · <code>${c.blockReason ?? c.status}</code>`;
  });
  const msg =
    `⏰ <b>Stall alarm</b> — no live submission in ${hours}h.\n` +
    (lines.length
      ? `Top ${lines.length} near-miss(es) in the last 6h:\n${lines.join("\n")}`
      : `No near-miss candidates in the last 6h — gates are rejecting everything early.`) +
    queuedLine;
  await deps.telegram.sendUrgent(msg).catch(() => false);
  await deps.discord
    .postAlert(buildAlertEmbed("Stall alarm", msg.replace(/<[^>]+>/g, "")))
    .catch(() => false);
}

// ---------------------------------------------------------------------------
// Per-provider usage line (Gemini Lite/Hard/Grounding, Groq, OpenRouter,
// Serper, Tavily, DeepSeek $).
// ---------------------------------------------------------------------------

export function providerUsageLine(db: DelphiDb): string {
  const snap = db.providerQuotaSnapshot();
  const order = [
    "gemini_lite",
    "gemini_hard",
    "gemini_grounding",
    "gemini_decisions",
    "groq",
    "openrouter",
    "serper",
    "tavily",
  ] as const;
  const parts = order
    .filter((k) => snap[k].usedToday > 0)
    .map(
      (k) =>
        `${k === "gemini_decisions" ? "Decisions" : k.replace("gemini_", "G.").replace("_", " ")} ${snap[k].usedToday}/${snap[k].effectiveDailyCap}`,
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

export function startScheduler(deps: SchedulerDeps): () => void {
  const timers: NodeJS.Timeout[] = [];
  const safe = (name: string, fn: () => Promise<void>) => {
    return async () => {
      if (isPaused(deps.db) && name !== "flush") return;
      await fn().catch((e) => {
        logFeedback({
          category: "other",
          title: `Scheduler task "${name}" failed`,
          details: e instanceof Error ? e.message : String(e),
        });
      });
    };
  };

  // Dry-spell baseline: startup time if never recorded.
  if (!deps.db.getState("last_qualifying_at")) {
    deps.db.setState("last_qualifying_at", new Date().toISOString());
  }
  // Stall-alarm anchor: this boot marks the freshest "alive" timestamp so a
  // restart never fires a stale 2h alarm.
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

  let latestRanked: Awaited<ReturnType<typeof fetchAndStoreMarkets>>["rankedOpenMarkets"] = [];
  let latestLimits: { submitsLeftThisHour: number; submitsPerHour: number } | null = null;

  /** Express research pass on sniper-targeted markets (new / release). */
  const expressSniper = async (addresses: string[]) => {
    const targets = latestRanked.filter((r) =>
      addresses.includes(r.market.address),
    );
    if (!targets.length) return;
    await runResearchCycle(targets, deps, {
      sniper: true,
      concurrency: 2,
    }).catch((e) =>
      logFeedback({
        category: "other",
        title: "Express sniper pass failed",
        details: e instanceof Error ? e.message : String(e),
      }),
    );
  };

  const pollMarkets = safe("pollMarkets", async () => {
    const limits = await deps.delphi.getLimits().catch(() => null);
    const res = await fetchAndStoreMarkets(deps.db, deps.cfg, {
      submissionsPerMarket: limits?.data.submissionsPerMarket,
    });
    if (res.newMarkets.length) {
      deps.telegram.queueNonUrgent(
        formatNewWaveHtml({
          count: res.newMarkets.length,
          topQuestions: res.newMarkets.slice(0, 5).map((m) => m.question),
        }),
      );
    }
    // Update the shared snapshot FIRST so sniper passes see brand-new rows.
    latestRanked = res.rankedOpenMarkets;
    latestLimits = limits?.data ?? null;
    // Release Sniper: the calendar itself is owned by rebuildCalendar (boot
    // + every 3h, official-page verified). Here we poll every row inside its
    // explicit window — a page hash change fires an express research pass.
    const triggered = await pollReleaseCalendar(deps.db);
    if (triggered.length) {
      deps.telegram.queueNonUrgent(
        `🎯 <b>Release sniper fired</b> — official page changed:\n` +
          triggered
            .slice(0, 5)
            .map((t) => `• ${t.description.slice(0, 80)}`)
            .join("\n"),
      );
      await expressSniper(triggered.map((t) => t.marketAddress));
    }
    // New-listing sniper: research first-seen / <60min listings express.
    if (res.newMarkets.length) {
      await expressSniper(res.newMarkets.map((m) => m.address));
    }
    // Log settled-market outcomes vs our locked direction + settlement payout delta.
    if (res.newlySettledMarkets.length) {
      await processNewlySettledMarkets(deps, res.newlySettledMarkets);
    }
  });

  /**
   * Self-updating snipe calendar: rebuilds every row from the live
   * open-market set (official-page schedule verification, strict cutoff
   * windows, already-submitted + pre-event modes). Logs the diff; failure
   * fires ONE urgent Telegram alert — success stays silent.
   */
  const rebuildCalendar = async () => {
    try {
      await rebuildSnipeCalendar(
        { db: deps.db, cfg: deps.cfg, delphi: deps.delphi },
        { verifyOfficialPage: true, allowPreEvent: true },
      );
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      console.error(`[calendar] rebuild failed: ${msg}`);
      await deps.telegram
        .sendUrgent(`⚠️ Snipe calendar rebuild failed: ${msg}`)
        .catch(() => false);
    }
  };

  /**
   * Continuous 3-minute sweep: parallel worker pool over the top-ranked
   * open markets not researched in the last RESEARCH_COOLDOWN_MS — UNLESS
   * newly listed, pot-dropping, or inside the second-shot cutoff window.
   */
  let researchRunning = false;
  const research = safe("research", async () => {
    if (!latestRanked.length || researchRunning) return;
    researchRunning = true;
    try {
      // Sync the qualification safety net right before the sweep — fresh
      // judged/pending counts decide whether yield-gate relaxations apply.
      await syncQualifyMode(deps.db, deps.telegram).catch(() => undefined);
      const due = filterDueMarkets(latestRanked, deps.db, Date.now());
      if (!due.length) return;
      const sweepStart = new Date().toISOString();
      const res = await runResearchCycle(due, deps, {
        concurrency: 3,
        qualifyMode: deps.db.getState("qualify_mode_active") === "1",
        limits: latestLimits
          ? {
              submitsLeftThisHour: latestLimits.submitsLeftThisHour,
              submitsPerHour: latestLimits.submitsPerHour,
            }
          : undefined,
      });
      const counts = deps.db.candidateStatusCounts(sweepStart);
      console.log(
        `[sweep] due=${due.length} scanned=${res.marketsConsidered} ` +
          `candidates=${res.candidatesExtracted} ready=${counts.ready} ` +
          `borderline=${counts.borderline} blocked=${counts.blocked}`,
      );
    } finally {
      researchRunning = false;
    }
  });

  /** 3-minute submit dispatcher — drains queued_ready into live submits. */
  const dispatch = safe("dispatch", async () => {
    await drainSubmitQueue(deps);
  });

  const pollSubs = safe("pollSubmissions", async () => {
    await pollActiveSubmissions(deps);
  });

  const leaderboard = safe("leaderboard", async () => {
    const r = await fetchLeaderboard(deps.db, deps.cfg);
    if (shouldPingRankChange(r) && r.ourEntry) {
      deps.telegram.queueNonUrgent(
        `🏆 Rank #${r.ourEntry.rank} (${r.rankDelta !== null && r.rankDelta > 0 ? "▲" : "•"}${r.rankDelta !== null && r.rankDelta !== 0 ? Math.abs(r.rankDelta) : ""}) · $${(Number(r.ourEntry.confirmedValue) / 1e6).toFixed(2)}`,
      );
    }
  });

  const housekeep = safe("housekeep", async () => {
    // Qualification safety net — re-evaluate every housekeep tick (5 min);
    // a transition fires ONE Telegram alert with exact counts.
    await syncQualifyMode(deps.db, deps.telegram).catch(() => undefined);
    await drySpellCheck(deps);
    expireApprovals(deps);

    // UI v2: refresh the pinned tabbed dashboard every housekeep tick
    // (Discord only — Telegram is alerts-only, no pinned/Mini-App dashboard).
    if (uiV2Enabled()) {
      await upsertDiscordDashboard(deps.db, deps.discord).catch(() => {});
    }

    // 8:00 AM WAT (07:00 UTC) daily re-ping: re-send Approve/Skip keyboards
    // for every held approval whose cutoff hasn't passed. Once per WAT day.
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
    await qualificationPaceCheck(deps);
    await stallAlarmCheck(deps);

    // Qualifier pace: <2 submits by end of day (21:00 UTC) -> top-3 blocked
    // candidates today + the exact failed check for each. Once per day.
    {
      const dayKey = new Date().toISOString().slice(0, 10);
      const submitsToday = deps.db.submitsTodayUtc();
      if (
        new Date().getUTCHours() >= 21 &&
        submitsToday < 2 &&
        deps.db.getState("last_qualifier_day_alert") !== dayKey
      ) {
        deps.db.setState("last_qualifier_day_alert", dayKey);
        const blocked = deps.db.blockedToday(3);
        const lines = blocked.map(
          (b) => `• ${b.claim} — <code>${b.blockReason ?? b.status}</code>`,
        );
        await deps.telegram
          .sendUrgent(
            `⏱️ <b>Qualifier pace</b> — ${submitsToday} submit(s) today ` +
              `(need judged evidence before Dec 11 17:00 UTC).\n` +
              `Top blocked candidates today:\n${lines.join("\n") || "(none)"}`,
          )
          .catch(() => false);
      }
    }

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

    // 2h heartbeat — lightweight proof-of-life ping.
    const lastHb = deps.db.getState("last_heartbeat_at");
    if (!lastHb || Date.now() - Date.parse(lastHb) >= HEARTBEAT_MS) {
      deps.db.setState("last_heartbeat_at", new Date().toISOString());
      const s = deps.db.dailyStats();
      await deps.telegram
        .sendUrgent(
          `💓 ${deps.cfg.agentDisplayName} alive — ${s.submissionsToday} submits today, ` +
            `paused=${isPaused(deps.db)} · ${providerUsageLine(deps.db)}`,
        )
        .catch(() => false);
    }

    // 6h no-submission alert when unpaused.
    const lastSub = deps.db.getState("last_submitted_at");
    if (!isPaused(deps.db) && lastSub && Date.now() - Date.parse(lastSub) >= NO_SUBMISSION_ALERT_MS) {
      const lastAlert = deps.db.getState("last_no_sub_alert");
      if (!lastAlert || Date.now() - Date.parse(lastAlert) >= NO_SUBMISSION_ALERT_MS) {
        deps.db.setState("last_no_sub_alert", new Date().toISOString());
        const msg =
          `No live submission in ${((Date.now() - Date.parse(lastSub)) / 3600e3).toFixed(1)}h. ` +
          `Check approval queue, rate limits, and provider budgets.`;
        await deps.telegram
          .sendUrgent(formatAlertHtml({ title: "No submissions", detail: msg }))
          .catch(() => false);
        await deps.discord
          .postAlert(buildAlertEmbed("No submissions", msg))
          .catch(() => false);
      }
    }

    // Artifact hygiene: delete files older than 48h except ones referenced by
    // pending approvals or queued reserve candidates.
    cleanupOldArtifacts(deps.cfg.artifactsDir, {
      maxAgeMs: ARTIFACT_MAX_AGE_MS,
      protectedPaths: deps.db.protectedArtifactPaths(),
    });

    await deps.telegram.flushBatch();
  });

  // Kick off immediately, then on intervals. The first research cycle runs
  // right after the initial market poll so the daemon doesn't idle ~30 min
  // on boot waiting for the interval timer.
  void (async () => {
    await rebuildCalendar();
    await pollMarkets();
    await research();
  })();
  void leaderboard();
  timers.push(setInterval(pollMarkets, POLL_MARKETS_INTERVAL_MS));
  timers.push(setInterval(rebuildCalendar, CALENDAR_REBUILD_INTERVAL_MS));
  timers.push(setInterval(research, RESEARCH_CYCLE_INTERVAL_MS));
  timers.push(setInterval(dispatch, SUBMIT_DISPATCH_MS));
  timers.push(setInterval(pollSubs, SUBMISSION_POLL_MS));
  timers.push(setInterval(leaderboard, LEADERBOARD_INTERVAL_MS));
  timers.push(setInterval(housekeep, HOUSEKEEP_MS));
  // Timers stay ref'd: under pm2 they are the only handles keeping the
  // daemon's event loop alive.

  return () => timers.forEach((t) => clearInterval(t));
}
