/**
 * Read-only data layer for the Delphi pages — pure SQLite WAL reads, ZERO
 * LLM/search calls.
 *
 * getDelphiPublicShowcase  — PUBLIC data only. STRICT NEVER-PUBLIC RULE:
 *   no wallet, no API keys, no draft notes, no source URLs/lists, no
 *   release-snipe calendar, no check thresholds, no Learn table, no API
 *   spend, no queue, no blocked candidates, no top markets.
 *
 * getDelphiPrivateDashboard — authenticated only. Full ops view.
 */
import { getConfig } from "../config/env.js";
import {
  COMPETITION_DEADLINE_MS,
  QUALIFY_MIN_JUDGED,
  QUALIFY_MIN_MARKETS,
} from "../config/scoring.js";
import { rankOpenMarkets } from "../delphi/markets.js";
import type { DelphiDb } from "../db/sqlite.js";
import {
  evaluateQualifyMode,
  QUALIFY_BUFFER_TARGET,
  QUALIFY_DAILY_CAP,
} from "../pipeline/qualifyMode.js";
import { isInBurstWindow } from "../pipeline/sourceWatcher.js";
import { formatHumanWatSmart } from "../utils/wat.js";

function rawDb(db: DelphiDb): import("better-sqlite3").Database {
  return (db as unknown as { db: import("better-sqlite3").Database }).db;
}

function hostOf(url: string | null): string {
  if (!url) return "?";
  try {
    return new URL(url).hostname;
  } catch {
    return url.slice(0, 40);
  }
}

// ---------------------------------------------------------------------------
// PUBLIC SHOWCASE — safe for anyone on the internet.
// ---------------------------------------------------------------------------

export function getDelphiPublicShowcase(db: DelphiDb) {
  const raw = rawDb(db);
  const snap = db.latestLeaderboardSnapshot();
  const stats = db.dailyStats();
  const now = new Date();

  const lastScan = (
    raw
      .prepare("SELECT MAX(last_researched_at) AS t FROM markets")
      .get() as { t: string | null }
  ).t;

  const judgedRows = db.listJudgedSubmissions(200);
  const paidCount = judgedRows.filter(
    (s) => Number(s.bountyAmount ?? "0") > 0,
  ).length;
  const zeroPayCount = judgedRows.filter(
    (s) => Number(s.bountyAmount ?? "0") <= 0,
  ).length;

  const earningsByDay = new Map<string, number>();
  for (const s of judgedRows) {
    const d = (s.judgedAt ?? s.createdAt).slice(0, 10);
    earningsByDay.set(
      d,
      (earningsByDay.get(d) ?? 0) + Number(s.bountyAmount ?? "0") / 1e6,
    );
  }
  const earningsSeries = [...earningsByDay.entries()]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([day, usd]) => ({ day, usd }));
  // One point per HOUR (the latest snapshot in each hour bucket) so bursts of
  // clustered snapshots can't squish the rank chart's x-axis.
  const rankSeries = (
    raw
      .prepare(
        `SELECT s.captured_at AS t, s.our_rank AS r
         FROM leaderboard_snapshots s
         JOIN (
           SELECT MAX(id) AS id FROM leaderboard_snapshots
           WHERE our_rank IS NOT NULL
           GROUP BY substr(captured_at, 1, 13)
           ORDER BY id DESC LIMIT 48
         ) h ON h.id = s.id
         ORDER BY s.id DESC`,
      )
      .all() as { t: string; r: number }[]
  ).reverse();

  // Verdicts by type — judged submissions only. Duplicates and real
  // rejections must NOT be miscounted as "$0 accepted".
  const REJECT_VERDICTS = new Set([
    "rejected",
    "manipulation",
    "irrelevant",
    "unverifiable",
    "no_information",
  ]);
  const verdictsByType = {
    acceptedPaid: judgedRows.filter(
      (s) => s.verdict === "accepted" && Number(s.bountyAmount ?? "0") > 0,
    ).length,
    acceptedZero: judgedRows.filter(
      (s) => s.verdict === "accepted" && Number(s.bountyAmount ?? "0") <= 0,
    ).length,
    duplicate: judgedRows.filter((s) => s.verdict === "duplicate").length,
    rejected: judgedRows.filter(
      (s) =>
        (s.verdict !== null && REJECT_VERDICTS.has(s.verdict)) ||
        s.status === "rejected",
    ).length,
  };

  // ONLY judged submissions, and ONLY safe public fields.
  const recentVerdicts = judgedRows.slice(0, 15).map((s) => ({
    marketTitle:
      db.getMarket(s.marketAddress)?.question.slice(0, 90) ?? "Market",
    verdict: s.verdict ?? s.status,
    payoutUsd: Number(s.bountyAmount ?? "0") / 1e6,
    dateWat: s.judgedAt ? formatHumanWatSmart(s.judgedAt, now) : null,
  }));

  return {
    agent: {
      name: "CG Research",
      tagline: "Autonomous evidence agent for the Delphi Agent Arena",
      status: db.getState("paused") === "1" ? "paused" : "running",
      lastScanWat: lastScan ? formatHumanWatSmart(lastScan, now) : null,
      updatedWat: formatHumanWatSmart(now, now),
    },
    stats: {
      rank: snap?.ourRank ?? null,
      totalUsd: snap?.ourConfirmedValue
        ? Number(snap.ourConfirmedValue) / 1e6
        : stats.earnedTotalUsd,
      judgementUsd: snap?.ourJudgementBounties
        ? Number(snap.ourJudgementBounties) / 1e6
        : stats.judgementEarnedUsd,
      settlementUsd: snap?.ourSettlementBounties
        ? Number(snap.ourSettlementBounties) / 1e6
        : 0,
      judged: db.judgedCount(),
      judgedTarget: 10,
      marketsCovered: db.distinctJudgedMarkets(),
      marketsTarget: 3,
      paidCount,
      zeroPayCount,
      paidRatePct:
        judgedRows.length > 0
          ? Math.round((paidCount / judgedRows.length) * 100)
          : 0,
    },
    charts: { earningsSeries, rankSeries, verdictsByType },
    recentVerdicts,
    // Competition clock only — public, zero private data.
    deadlineMsLeft: Math.max(0, COMPETITION_DEADLINE_MS - Date.now()),
    howItWorks: [
      {
        step: "01",
        title: "Find",
        text: "Scans live information markets for the ones where official, primary evidence can still be found before the crowd.",
      },
      {
        step: "02",
        title: "Check",
        text: "Verifies each finding is real, fresh, official, and actually answers the market's exact resolution criteria.",
      },
      {
        step: "03",
        title: "Write",
        text: "Drafts a short evidence note the market judge can verify in seconds.",
      },
      {
        step: "04",
        title: "Send",
        text: "Submits the verified evidence to the market and tracks the judge's verdict and payout.",
      },
      {
        step: "05",
        title: "Learn",
        text: "Adjusts which markets and sources it prioritizes based on what actually earned.",
      },
    ],
  };
}

// ---------------------------------------------------------------------------
// PRIVATE DASHBOARD — authenticated only. Full ops view.
// ---------------------------------------------------------------------------

export function getDelphiPrivateDashboard(db: DelphiDb) {
  const raw = rawDb(db);
  const snap = db.latestLeaderboardSnapshot();
  const now = new Date();

  const hourStart = new Date();
  hourStart.setUTCMinutes(0, 0, 0);
  const submitsThisHour = (
    raw
      .prepare("SELECT COUNT(*) AS n FROM submissions WHERE created_at >= ?")
      .get(hourStart.toISOString()) as { n: number }
  ).n;

  // Top 15 ranked open markets — the ONE shared ranking rule the miner and
  // calendar sweep use (no divergent dashboard scoring).
  const nowMs = now.getTime();
  const ranked = rankOpenMarkets(db, db.listOpenMarkets(), { nowMs }).slice(
    0,
    15,
  );

  const potDrains = db
    .listOpenMarkets()
    .map((m) => ({ m, drop: db.potDropUsd(m.address, Date.now()) ?? 0 }))
    .filter((x) => x.drop >= 0.5)
    .sort((a, b) => b.drop - a.drop)
    .slice(0, 10)
    .map(({ m, drop }) => ({
      address: m.address,
      question: m.question.slice(0, 90),
      potDrop24hUsd: drop,
      remainingUsd: Number(m.potsRemaining.judgement) / 1e6,
      oddsYes: m.odds.yes,
      cutoffWat: m.evidenceCutoffAt
        ? formatHumanWatSmart(m.evidenceCutoffAt, now)
        : null,
    }));

  const calendarRows = db.releaseCalendarRows(50);
  const releases = calendarRows.slice(0, 20).map((r) => ({
    eventType: r.eventType,
    scheduledWat: formatHumanWatSmart(r.scheduledUtc, now),
    windowEndWat: r.windowEndUtc
      ? formatHumanWatSmart(r.windowEndUtc, now)
      : null,
    cutoffWat: r.cutoffUtc ? formatHumanWatSmart(r.cutoffUtc, now) : null,
    snipeMode: r.snipeMode,
    market: r.description.slice(0, 90),
    triggered: r.triggered,
  }));
  // Next 5 upcoming cutoffs — the "what fires next" strip.
  const nextCutoffs = calendarRows
    .filter((r) => r.cutoffUtc && Date.parse(r.cutoffUtc) > nowMs)
    .sort((a, b) => Date.parse(a.cutoffUtc!) - Date.parse(b.cutoffUtc!))
    .slice(0, 5)
    .map((r) => ({
      market: r.description.slice(0, 90),
      cutoffWat: formatHumanWatSmart(r.cutoffUtc!, now),
      windowEndWat: r.windowEndUtc
        ? formatHumanWatSmart(r.windowEndUtc, now)
        : null,
      snipeMode: r.snipeMode,
      triggered: r.triggered,
    }));
  const lastRebuildWat = (() => {
    const iso = db.getState("last_calendar_rebuild_at");
    return iso ? formatHumanWatSmart(iso, now) : null;
  })();

  const queue = db.getQueuedReserveCandidates(15).map((c) => ({
    id: c.id,
    market: (db.getMarket(c.marketAddress)?.question ?? c.marketAddress).slice(
      0,
      80,
    ),
    direction: c.direction,
    sourceHost: hostOf(c.sourceUrl),
    flag: c.queueFlag ?? "normal",
    priority: Math.round(c.queuePriority),
    createdWat: null as string | null,
  }));

  const blocked = (
    raw
      .prepare(
        `SELECT c.market_address, c.source_url, c.block_reason, c.status, c.created_at,
                COALESCE(m.question, c.market_address) AS question
         FROM candidates c LEFT JOIN markets m ON m.address = c.market_address
         WHERE c.status IN ('rejected_factcheck','rejected_precheck','blocked')
         ORDER BY c.id DESC LIMIT 25`,
      )
      .all() as {
        question: string;
        source_url: string | null;
        block_reason: string | null;
        status: string;
        created_at: string;
      }[]
  ).map((r) => ({
    market: (r.question ?? "").slice(0, 80),
    sourceHost: hostOf(r.source_url),
    blockReason: r.block_reason ?? r.status,
    createdWat: formatHumanWatSmart(r.created_at, now),
  }));

  const dayStart = new Date();
  dayStart.setUTCHours(0, 0, 0, 0);
  const dayStartIso = dayStart.toISOString();
  const quota = db.providerQuotaSnapshot();
  const searxng = db.searxngStatsSince(dayStartIso);

  // SubQ telemetry — primary writer, free tier. PRIVATE only (never public).
  const usageSince = db.usageCountsSince(dayStartIso);
  const subqMode = getConfig().subqMode;
  const subqModel = getConfig().subqModel;
  const SUBQ_PAUSE_MS = 30 * 60_000;
  const subqPausedUntilRaw = db.getState("subq_paused_until");
  let subqPausedUntilMs = subqPausedUntilRaw
    ? Date.parse(subqPausedUntilRaw)
    : NaN;
  if (Number.isNaN(subqPausedUntilMs)) {
    const since = db.getState("subq_paused_since");
    const s = since ? Date.parse(since) : NaN;
    if (!Number.isNaN(s)) subqPausedUntilMs = s + SUBQ_PAUSE_MS;
  }
  const subqPaused =
    !Number.isNaN(subqPausedUntilMs) && subqPausedUntilMs > nowMs;
  const subqStatus =
    subqMode === "off"
      ? "off"
      : db.getState("subq_billing_disabled") === "1"
        ? "billing_disabled"
        : subqPaused
          ? "paused"
          : "active";
  const subq = {
    mode: subqMode,
    model: subqModel,
    callsToday: usageSince["subq"] ?? 0,
    searchCallsToday: usageSince["subq_search"] ?? 0,
    tokensToday: db.serviceTokensSince("subq", dayStartIso),
    status: subqStatus,
    pausedUntilWat:
      !Number.isNaN(subqPausedUntilMs) && subqPausedUntilMs > nowMs
        ? formatHumanWatSmart(new Date(subqPausedUntilMs).toISOString(), now)
        : null,
    costUsd: 0,
  };
  const PROVIDER_ROLES: Record<string, string> = {
    gemini_lite: "Checking (1/note)",
    groq: "Writing fallback",
    openrouter: "Writing fallback",
    gemini_grounding: "Search fallback",
    serper: "Paid search (burst)",
    tavily: "Paid search (burst)",
  };

  const qualCounts = db.qualificationCounts();
  const qualEval = evaluateQualifyMode(qualCounts, nowMs);
  const qualify = {
    active: qualEval.active,
    reason: qualEval.reason,
    judged: qualCounts.judged,
    pending: qualCounts.pending,
    total: qualEval.total,
    target: QUALIFY_BUFFER_TARGET,
    minJudged: QUALIFY_MIN_JUDGED,
    distinctMarkets: qualCounts.distinctMarkets,
    marketsTarget: QUALIFY_MIN_MARKETS,
    nextCheckpointWat: qualEval.nextCheckpointWat,
    qualifySubmitsToday: db.qualifySubmitsToday(),
    qualifyDailyCap: QUALIFY_DAILY_CAP,
  };

  const lastSubmittedAt = db.getState("last_submitted_at");
  const lastLatencyRaw = db.getState("last_submit_latency_ms");
  const ops = {
    lastSubmitWat: lastSubmittedAt
      ? formatHumanWatSmart(lastSubmittedAt, now)
      : null,
    lastSubmitLatencyMs:
      lastLatencyRaw != null && lastLatencyRaw !== ""
        ? Number(lastLatencyRaw)
        : null,
    lastError: db.getState("last_scheduler_error") || null,
  };

  // Watcher telemetry — PRIVATE admin panel only. Never add to the
  // public showcase (STRICT NEVER-PUBLIC rule above).
  const wstats = (() => {
    try {
      return JSON.parse(db.getState("watcher_stats_json") ?? "{}") as {
        blockedHosts?: string[];
        disabledFeatures?: string[];
      };
    } catch {
      return {} as { blockedHosts?: string[]; disabledFeatures?: string[] };
    }
  })();
  const wLive = db.watchedSourcesStats(
    new Date(nowMs - 24 * 3600e3).toISOString(),
  );
  const watcher = {
    watchedSourcesCount: wLive.watchedSourcesCount,
    changesDetected24h: wLive.changesDetected,
    activeBurstWindows: calendarRows.filter((r) =>
      r.cutoffUtc
        ? isInBurstWindow(r, Date.parse(r.cutoffUtc), nowMs)
        : false,
    ).length,
    blockedHostsCount: (wstats.blockedHosts ?? []).length,
    blockedHosts: wstats.blockedHosts ?? [],
    lastSubmitLatencyMs:
      lastLatencyRaw != null && lastLatencyRaw !== ""
        ? Number(lastLatencyRaw)
        : null,
    avgChangeToSubmitMs:
      db.getState("avg_change_to_submit_ms") != null
        ? Number(db.getState("avg_change_to_submit_ms"))
        : null,
    strikes24h: db.strikesInLast24h(),
    disabledFeatures: wstats.disabledFeatures ?? [],
    // Full-market rotation coverage — PRIVATE admin only (never public).
    coverage: db.coverageStats(),
  };

  return {
    standing: {
      tier: db.getState("standing_tier") ?? "standard",
      paused: db.getState("paused") === "1",
      submitsThisHour,
      submitsPerHour: 5,
      costPerSubmitUsd: db.costPerSubmitUsd(),
    },
    generatedWat: formatHumanWatSmart(now, now),
    leaderboard: {
      ourRank: snap?.ourRank ?? null,
      judgementUsd: snap?.ourJudgementBounties
        ? Number(snap.ourJudgementBounties) / 1e6
        : 0,
      settlementUsd: snap?.ourSettlementBounties
        ? Number(snap.ourSettlementBounties) / 1e6
        : 0,
      totalUsd: snap?.ourConfirmedValue
        ? Number(snap.ourConfirmedValue) / 1e6
        : 0,
      top: (snap?.top ?? []).slice(0, 10).map((e) => ({
        rank: e.rank,
        label: e.label ?? `${e.wallet.slice(0, 6)}…${e.wallet.slice(-4)}`,
        usd: Number(e.confirmedValue) / 1e6,
      })),
    },
    learnTable: db.learnTable(30).map((r) => ({
      market: r.marketQuestion.slice(0, 60),
      sourceType: r.sourceType ?? "web_search",
      language: r.sourceLanguage ?? "en",
      vsOdds: r.directionVsOdds ?? "?",
      direction: r.direction ?? "?",
      verdict: r.verdict ?? (r.judgedAt ? "judged" : "pending"),
      payoutUsd: r.bountyUsd != null ? r.bountyUsd / 1e6 : null,
      zeroPayReason: r.zeroPayReason,
    })),
    topMarkets: ranked.map((r) => ({
      question: r.market.question.slice(0, 90),
      potRemainingUsd: Number(r.market.potsRemaining.judgement) / 1e6,
      oddsYes: r.market.odds.yes,
      cutoffWat: r.market.evidenceCutoffAt
        ? formatHumanWatSmart(r.market.evidenceCutoffAt, now)
        : null,
      category: r.market.category,
      score: Math.round(r.ranking.score),
    })),
    potDrains,
    releaseCalendar: releases,
    lastRebuildWat,
    queue,
    blockedCandidates: blocked,
    usage: {
      deepseekUsd: db.deepseekSpendUsd(),
      deepseekCapUsd: 2,
      costPerSubmitUsd: db.costPerSubmitUsd(),
      providers: [
        { key: "gemini_lite", label: "Gemini Lite", role: PROVIDER_ROLES.gemini_lite, used: quota.gemini_lite.usedToday, cap: quota.gemini_lite.effectiveDailyCap, bgCap: quota.gemini_lite.backgroundCap, sniperReserve: quota.gemini_lite.sniperReserve },
        { key: "gemini_grounding", label: "G. Grounding", role: PROVIDER_ROLES.gemini_grounding, used: quota.gemini_grounding.usedToday, cap: quota.gemini_grounding.effectiveDailyCap, bgCap: quota.gemini_grounding.backgroundCap, sniperReserve: quota.gemini_grounding.sniperReserve },
        { key: "groq", label: "Groq", role: PROVIDER_ROLES.groq, used: quota.groq.usedToday, cap: quota.groq.effectiveDailyCap, bgCap: quota.groq.backgroundCap, sniperReserve: quota.groq.sniperReserve },
        { key: "openrouter", label: "OpenRouter", role: PROVIDER_ROLES.openrouter, used: quota.openrouter.usedToday, cap: quota.openrouter.effectiveDailyCap, bgCap: quota.openrouter.backgroundCap, sniperReserve: quota.openrouter.sniperReserve },
        { key: "serper", label: "Serper", role: PROVIDER_ROLES.serper, used: quota.serper.usedToday, cap: quota.serper.effectiveDailyCap, bgCap: quota.serper.backgroundCap, sniperReserve: quota.serper.sniperReserve },
        { key: "tavily", label: "Tavily", role: PROVIDER_ROLES.tavily, used: quota.tavily.usedToday, cap: quota.tavily.effectiveDailyCap, bgCap: quota.tavily.backgroundCap, sniperReserve: quota.tavily.sniperReserve },
      ],
      subq,
      searxng,
    },
    aiRoles: {
      writing: "SubQ → Groq → OpenRouter → DeepSeek Flash",
      checking: "Gemini 3.5 Flash-Lite → DeepSeek Flash",
    },
    qualify,
    nextCutoffs,
    ops,
    watcher,
    deadlineMsLeft: Math.max(0, COMPETITION_DEADLINE_MS - Date.now()),
  };
}

/** Back-compat alias for the old /api/delphi/overview route. */
export const getDelphiOverview = getDelphiPrivateDashboard;
