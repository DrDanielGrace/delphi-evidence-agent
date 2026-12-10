/**
 * UI v2 — Telegram/Discord redesign behind UI_REDESIGN_ENABLED.
 * Everything here is inert unless the flag is on; live VPS stays on v1.
 */
import type { DelphiDb } from "../db/sqlite.js";
import type { TelegramNotifier } from "./telegram.js";
import { formatHumanWat, formatHumanWatSmart, formatHumanWatTime } from "../utils/wat.js";
import { COMPETITION_DEADLINE_MS } from "../config/scoring.js";

export { formatHumanWat, formatHumanWatSmart, formatHumanWatTime };

export const uiV2Enabled = (): boolean =>
  /^(1|true|yes|on)$/i.test(process.env.UI_REDESIGN_ENABLED ?? "");

export const DASHBOARD_URL = "https://hackathon.creativegrace.tech/delphi";

const escHtml = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

// ---------------------------------------------------------------------------
// Pinned tabbed dashboard — ONE message edited in place, 4 inline tabs.
// ---------------------------------------------------------------------------

export type DashTab = "overview" | "queue" | "verdicts" | "pause";

export function dashKeyboard(paused: boolean): { text: string; callback_data: string }[][] {
  return [
    [
      { text: "📊 Overview", callback_data: "dash:overview" },
      { text: "🎯 Queue", callback_data: "dash:queue" },
      { text: "🧾 Verdicts", callback_data: "dash:verdicts" },
      { text: paused ? "▶ Resume" : "⏸ Pause", callback_data: "dash:toggle_pause" },
    ],
  ];
}

const bar = (frac: number, width = 10) => {
  const f = Math.max(0, Math.min(1, frac));
  return "▰".repeat(Math.round(f * width)) + "▱".repeat(width - Math.round(f * width));
};

export function renderDashboardHtml(
  db: DelphiDb,
  tab: DashTab,
  opts: { submitsThisHour?: number } = {},
): string {
  const snap = db.latestLeaderboardSnapshot();
  const stats = db.dailyStats();
  const judged = db.judgedCount();
  const markets = db.distinctJudgedMarkets();
  const paused = db.getState("paused") === "1" || db.getState("auto_submit_paused") === "1";
  const now = new Date();

  const head =
    `<b>CG Research · Delphi Arena</b>\n` +
    `${bar(judged / 10)} <b>${judged}/10</b> judged · markets ${markets}/3` +
    (judged >= 10 && markets >= 3 ? " <b>✅ Qualified</b>" : "") +
    `\n${snap?.ourRank ? `#${snap.ourRank}` : "rank —"} · ` +
    `$${(Number(snap?.ourJudgementBounties ?? 0) / 1e6).toFixed(2)} J · ` +
    `$${(Number(snap?.ourSettlementBounties ?? 0) / 1e6).toFixed(2)} S\n`;

  let body = "";
  if (tab === "overview") {
    const dayStart = new Date();
    dayStart.setUTCHours(0, 0, 0, 0);
    const u = db.usageCountsSince(dayStart.toISOString());
    const ds = db.deepseekSpendUsd();
    const cov = db.coverageStats();
    const mn = db.openMarketsWithNotes();
    const submitsThisHour = opts.submitsThisHour ?? db.submitsThisHourUtc();
    const top = (snap?.top ?? []).slice(0, 3);
    body =
      `submits this hour: ${submitsThisHour}/5 · ${paused ? "⏸ paused" : "▶ live"}\n` +
      `deadline ${formatHumanWat(new Date(COMPETITION_DEADLINE_MS))} ` +
      `(${Math.max(0, Math.round((COMPETITION_DEADLINE_MS - Date.now()) / 3600e3))}h left)\n\n` +
      `<b>Top 3</b>\n` +
      (top.length
        ? top
            .map(
              (t) =>
                `#${t.rank} ${escHtml(t.label ?? t.wallet.slice(0, 8))} — $${(Number(t.confirmedValue) / 1e6).toFixed(2)}`,
            )
            .join("\n")
        : "no leaderboard snapshot yet") +
      `\n\n<b>Spend</b>\n` +
      `SubQ ${u.subq ?? 0} · DeepSeek ${bar(ds / 2, 8)} $${ds.toFixed(2)}/2.00\n` +
      `G.Lite ${u.gemini_lite ?? 0} · SearXNG ${u.searxng ?? 0} · serper ${u.serper ?? 0}\n` +
      `Coverage ${cov.researchedMarkets}/${cov.openMarkets} open markets\n` +
      `Markets with notes ${mn.withNotes}/${mn.openMarkets}`;
  } else if (tab === "queue") {
    const approvals = db.getActiveApprovals();
    const queued = db.getQueuedReserveCandidates(5);
    body =
      `<b>🎯 Submit queue</b>\n` +
      (approvals.length
        ? approvals
            .map(
              (a) =>
                `🟡 #${a.id} ${escHtml((db.getMarket(a.marketAddress)?.question ?? a.marketAddress).slice(0, 55))} — DS ${a.dsScore?.overall ?? "?"}`,
            )
            .join("\n")
        : "approvals empty") +
      `\n` +
      (queued.length
        ? queued
            .map(
              (c) =>
                `✅ ${escHtml((db.getMarket(c.marketAddress)?.question ?? c.marketAddress).slice(0, 55))} — ${c.scores?.overall?.toFixed(1) ?? "?"}·${Math.round(c.queuePriority)}`,
            )
            .join("\n")
        : "queue empty");
  } else if (tab === "verdicts") {
    const verdicts = db.listJudgedSubmissions(6);
    body =
      `<b>🧾 Latest verdicts</b>\n` +
      (verdicts.length
        ? verdicts
            .map((s) => {
              const bounty = Number(s.bountyAmount ?? "0") / 1e6;
              const icon =
                s.verdict === "rejected" || s.verdict === "manipulation"
                  ? "🚫"
                  : bounty > 0
                    ? "💰"
                    : "⚪";
              return `${icon} $${bounty.toFixed(2)} · ${escHtml((db.getMarket(s.marketAddress)?.question ?? s.marketAddress).slice(0, 45))} · ${s.judgedAt ? formatHumanWatSmart(s.judgedAt, now) : ""}`;
            })
            .join("\n")
        : "no judged submissions yet");
  } else {
    body = paused
      ? `⏸ <b>Miner paused.</b> Tap ▶ Resume to continue.`
      : `▶ <b>Miner live.</b> Tap ⏸ Pause to hold all submits.`;
  }
  return `${head}\n${body}\n\n<i>Updated ${formatHumanWatTime(now)}</i>`;
}

/** Handle `dash:*` inline-tab taps — edits the SAME pinned message. */
export async function handleDashCallback(
  db: DelphiDb,
  telegram: TelegramNotifier,
  data: string,
): Promise<boolean> {
  const m = /^dash:(overview|queue|verdicts|toggle_pause)$/.exec(data);
  if (!m || !uiV2Enabled()) return false;
  if (m[1] === "toggle_pause") {
    const paused = db.getState("paused") === "1";
    db.setState("paused", paused ? "0" : "1");
    if (paused) {
      db.setState("auto_submit_paused", "0");
      db.setState("consecutive_zero_pay", "0");
    }
  }
  const tab: DashTab = m[1] === "toggle_pause" ? "pause" : (m[1] as DashTab);
  const paused =
    db.getState("paused") === "1" || db.getState("auto_submit_paused") === "1";
  const msgId = db.getState("tg_dashboard_msg_id");
  if (msgId) {
    await telegram
      .editMessageText(msgId, renderDashboardHtml(db, tab), dashKeyboard(paused))
      .catch(() => false);
  } else {
    await upsertTelegramDashboard(db, telegram, tab);
  }
  return true;
}

/** Send+pin the dashboard once, then editMessageText every 5 min. Adopts an
 *  already-pinned status message (e.g. VPS #46) via getChat instead of
 *  pinning a duplicate when `tg_dashboard_msg_id` was never saved. */
export async function upsertTelegramDashboard(
  db: DelphiDb,
  telegram: TelegramNotifier,
  tab: DashTab = "overview",
): Promise<void> {
  if (!uiV2Enabled()) return;
  const paused = db.getState("paused") === "1" || db.getState("auto_submit_paused") === "1";
  const html = renderDashboardHtml(db, tab);
  const kb = dashKeyboard(paused);
  let existing = db.getState("tg_dashboard_msg_id");
  if (!existing) {
    const pinned = await telegram.getPinnedMessageId?.().catch(() => null);
    if (pinned) {
      db.setState("tg_dashboard_msg_id", pinned);
      existing = pinned;
    }
  }
  if (existing) {
    const ok = await telegram.editMessageText(existing, html, kb).catch(() => false);
    if (ok) return;
  }
  const id = await telegram.sendWithKeyboard(html, kb).catch(() => null);
  if (id) {
    db.setState("tg_dashboard_msg_id", id);
    await telegram.pinChatMessage(id).catch(() => false);
    // Telegram = alerts only — no Mini App dashboard menu button.
    await telegram.clearChatMenuButton().catch(() => false);
  }
}

// ---------------------------------------------------------------------------
// Short approval card — <=45-char title, expandable note, post-tap edit.
// ---------------------------------------------------------------------------

const FLAGS: Record<string, string> = {
  ch: "🇨🇭", de: "🇩🇪", fr: "🇫🇷", uk: "🇬🇧", us: "🇺🇸", jp: "🇯🇵",
  br: "🇧🇷", ca: "🇨🇦", mx: "🇲🇽", ua: "🇺🇦", ee: "🇪🇪", kr: "🇰🇷",
  il: "🇮🇱", es: "🇪🇸", it: "🇮🇹", pl: "🇵🇱", nl: "🇳🇱", cn: "🇨🇳",
  eu: "🇪🇺",
};

export function countryFlagFor(url: string | null): string {
  if (!url) return "";
  try {
    const tld = new URL(url).hostname.split(".").pop() ?? "";
    return FLAGS[tld] ?? (/europa\.eu$/.test(url) ? FLAGS.eu! : "");
  } catch {
    return "";
  }
}

export function formatApprovalCardV2(e: {
  approvalId: number;
  question: string;
  direction: string;
  oddsYes: number | null;
  ourProbYes: number | null;
  keyFact: string;
  sourceUrl: string | null;
  sourceLanguage?: string | null;
  quality: number;
  moveNats?: number | null;
  potUsd?: number | null;
  note?: string | null;
  expanded?: boolean;
}): string {
  const title = escHtml(e.question.slice(0, 45));
  const move =
    e.oddsYes !== null && e.ourProbYes !== null
      ? `${e.direction.toUpperCase()} · ${Math.round(e.oddsYes * 100)}% → ${Math.round(e.ourProbYes * 100)}%`
      : e.direction.toUpperCase();
  const host = (() => {
    try {
      return e.sourceUrl ? new URL(e.sourceUrl).hostname : "?";
    } catch {
      return "?";
    }
  })();
  const flag = countryFlagFor(e.sourceUrl);
  const srcLine = `${flag ? flag + " " : ""}${host}${e.sourceLanguage ? ` · ${e.sourceLanguage.toUpperCase()}` : ""}`;
  const meta =
    `Quality ${e.quality.toFixed(1)}` +
    (e.moveNats !== null && e.moveNats !== undefined
      ? ` · Move ${e.moveNats >= 0.08 ? "High" : e.moveNats >= 0.02 ? "Med" : "Low"}`
      : "") +
    (e.potUsd !== null && e.potUsd !== undefined ? ` · Pot $${e.potUsd.toFixed(2)}` : "");
  const block =
    e.expanded && e.note
      ? `\n<blockquote expandable>${escHtml(e.note)}</blockquote>`
      : "";
  return `🟡 <b>${title}</b>\n${move}\n${escHtml(e.keyFact.slice(0, 140))}\n${srcLine}\n${meta}${block}`;
}

/** Buttons for a live approval card; `expand:<id>` toggles the note. */
export function approvalCardKeyboard(approvalId: number, expanded = false): {
  text: string;
  callback_data: string;
}[][] {
  const row = [
    { text: "✅ Send", callback_data: `approve:${approvalId}` },
    { text: "⏭ Skip", callback_data: `skip:${approvalId}` },
  ];
  row.push(
    expanded
      ? { text: "📄 Hide note", callback_data: `collapse:${approvalId}` }
      : { text: "📄 Full note", callback_data: `expand:${approvalId}` },
  );
  return [row];
}

/** Post-tap in-place edit — removes all buttons. */
export function formatApprovalResolvedHtml(
  action: "approve" | "skip",
  question: string,
  at = new Date(),
): string {
  const label = action === "approve" ? "✅ Sent" : "⏭ Skipped";
  return `${label} ${formatHumanWatTime(at)}\n${escHtml(question.slice(0, 60))}`;
}

// ---------------------------------------------------------------------------
// Verdicts — paid (sound ON), $0 (SILENT), void/strike (sound ON).
// ---------------------------------------------------------------------------

export function formatVerdictV2(e: {
  question: string;
  direction: string;
  bountyUsd: number;
  settleUpToUsd?: number;
  zeroPayReason?: string | null;
  judgeReason?: string | null;
  verdict?: string;
  strike?: boolean;
}): { html: string; silent: boolean } {
  let head: string;
  let silent = false;
  if (e.strike) {
    head = `🚫 <b>REJECTED/STRIKE</b> (${escHtml(e.verdict ?? "?")})`;
  } else if (e.bountyUsd > 0) {
    head =
      `💰 <b>PAID $${e.bountyUsd.toFixed(2)}</b>` +
      (e.settleUpToUsd && e.settleUpToUsd > 0
        ? ` · settle up to $${e.settleUpToUsd.toFixed(2)}`
        : "");
  } else {
    const label =
      e.zeroPayReason ??
      (e.verdict && e.verdict !== "accepted" ? e.verdict : "below_minimum");
    head = `⚪ <b>$0</b> (<code>${escHtml(label)}</code>)`;
    silent = true; // $0 verdicts never buzz the phone
  }
  const reason = e.judgeReason ? `\n<i>${escHtml(e.judgeReason.slice(0, 220))}</i>` : "";
  return {
    html: `${head}\n${escHtml(e.direction.toUpperCase())} · ${escHtml(e.question.slice(0, 90))}${reason}`,
    silent,
  };
}

// ---------------------------------------------------------------------------
// Discord v2 — one live dashboard embed + color-coded verdict embeds.
// ---------------------------------------------------------------------------

export function buildDiscordDashboardEmbed(db: DelphiDb): {
  title: string;
  color: number;
  description: string;
  fields: { name: string; value: string; inline?: boolean }[];
} {
  const snap = db.latestLeaderboardSnapshot();
  const judged = db.judgedCount();
  const paused = db.getState("paused") === "1";
  return {
    title: "CG Research · Delphi Arena",
    color: paused ? 0xef4444 : 0x10b981,
    description:
      `${bar(judged / 10)} **${judged}/10** judged · markets ${db.distinctJudgedMarkets()}/3` +
      `\n${snap?.ourRank ? `Rank **#${snap.ourRank}**` : "Rank —"} · ` +
      `$${(Number(snap?.ourJudgementBounties ?? 0) / 1e6).toFixed(2)} J · ` +
      `$${(Number(snap?.ourSettlementBounties ?? 0) / 1e6).toFixed(2)} S`,
    fields: [
      {
        name: "Deadline",
        value: `${formatHumanWat(new Date(COMPETITION_DEADLINE_MS))}`,
        inline: true,
      },
      { name: "Status", value: paused ? "⏸ paused" : "▶ live", inline: true },
    ],
  };
}

/** Post-once + PATCH-in-place Discord live dashboard (mirrors the pinned TG one). */
export async function upsertDiscordDashboard(
  db: DelphiDb,
  discord: {
    postSubmissionCard: (
      e: ReturnType<typeof buildDiscordDashboardEmbed>,
      opts?: { urgent?: boolean },
    ) => Promise<string | null>;
    updateSubmissionCard: (
      id: string,
      e: ReturnType<typeof buildDiscordDashboardEmbed>,
    ) => Promise<boolean>;
  },
): Promise<void> {
  if (!uiV2Enabled()) return;
  const embed = buildDiscordDashboardEmbed(db);
  const existing = db.getState("discord_dashboard_msg_id");
  if (existing) {
    const ok = await discord
      .updateSubmissionCard(existing, embed)
      .catch(() => false);
    if (ok) return;
  }
  const id = await discord
    .postSubmissionCard(embed, { urgent: true })
    .catch(() => null);
  if (id) db.setState("discord_dashboard_msg_id", id);
}

export function buildDiscordVerdictEmbed(e: {
  question: string;
  direction: string;
  bountyUsd: number;
  zeroPayReason?: string | null;
  judgeReason?: string | null;
  verdict?: string;
  strike?: boolean;
}): { title: string; color: number; description: string } {
  if (e.strike) {
    return {
      title: "🚫 Rejected / strike",
      color: 0xef4444,
      description: `**${e.direction.toUpperCase()}** · ${e.question.slice(0, 120)}\n${(e.judgeReason ?? "").slice(0, 200)}`,
    };
  }
  if (e.bountyUsd > 0) {
    return {
      title: `💰 Paid $${e.bountyUsd.toFixed(2)}`,
      color: 0x10b981,
      description: `**${e.direction.toUpperCase()}** · ${e.question.slice(0, 120)}`,
    };
  }
  const label =
    e.zeroPayReason ??
    (e.verdict && e.verdict !== "accepted" ? e.verdict : "below_minimum");
  const title =
    e.verdict && e.verdict !== "accepted"
      ? `⚪ $0 — ${e.verdict}`
      : "⚪ $0 — accepted";
  return {
    title,
    color: 0x8b93a7,
    description:
      `**${e.direction.toUpperCase()}** · ${e.question.slice(0, 120)}\n` +
      `\`${label}\``,
  };
}
