import type { DelphiDb } from "../db/sqlite.js";
import { NOTIFICATION_BATCH_MS } from "../config/scoring.js";
import { renderBar, formatWat } from "./discord.js";

export function escHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

// ---------------------------------------------------------------------------
// Formatters
// ---------------------------------------------------------------------------

export function formatPaidHtml(e: {
  question: string;
  marketUrl: string;
  direction: string;
  bountyUsd: number;
  settleUpToUsd?: number;
}): string {
  const settle =
    e.settleUpToUsd && e.settleUpToUsd > 0
      ? ` · up to $${e.settleUpToUsd.toFixed(2)} settle`
      : "";
  return (
    `🟢 <b>PAID $${e.bountyUsd.toFixed(2)}</b>${settle}\n` +
    `${escHtml(e.direction.toUpperCase())} · <a href="${e.marketUrl}">${escHtml(e.question)}</a>`
  );
}

/** Verdict message for EVERY judged submission — paid, $0, or strike. */
export function formatVerdictHtml(e: {
  question: string;
  marketUrl: string;
  direction: string;
  verdict: string;
  bountyUsd: number;
  settleUpToUsd?: number;
  zeroPayReason?: string | null;
  judgeReason?: string | null;
  strike?: boolean;
}): string {
  let head: string;
  if (e.strike) {
    head = `🔴 <b>REJECTED/STRIKE</b> (${escHtml(e.verdict)})`;
  } else if (e.bountyUsd > 0) {
    const settle =
      e.settleUpToUsd && e.settleUpToUsd > 0
        ? ` · up to $${e.settleUpToUsd.toFixed(2)} settle`
        : "";
    head = `🟢 <b>PAID $${e.bountyUsd.toFixed(2)}</b>${settle}`;
  } else {
    head = `⚪ <b>$0 · accepted</b> (<code>${escHtml(e.zeroPayReason ?? "below_minimum")}</code>)`;
  }
  const reason = e.judgeReason
    ? `\n<i>${escHtml(e.judgeReason.slice(0, 300))}</i>`
    : "";
  return (
    `${head}\n` +
    `${escHtml(e.direction.toUpperCase())} · <a href="${e.marketUrl}">${escHtml(e.question)}</a>` +
    reason
  );
}

export function formatAlertHtml(e: {
  title: string;
  detail: string;
  marketUrl?: string;
}): string {
  return (
    `🔴 <b>${escHtml(e.title)}</b>\n${escHtml(e.detail)}` +
    (e.marketUrl ? `\n<a href="${e.marketUrl}">View market</a>` : "")
  );
}

export function formatNewWaveHtml(e: {
  count: number;
  topQuestions: string[];
}): string {
  const lines = e.topQuestions
    .slice(0, 5)
    .map((q) => `• ${escHtml(q)}`)
    .join("\n");
  return `🆕 <b>${e.count} new market${e.count === 1 ? "" : "s"}</b>\n${lines}`;
}

export function formatQualifiedHtml(e: { judged: number; markets: number }): string {
  return `✅ <b>Qualified!</b> ${e.judged} judged across ${e.markets} markets`;
}

export function formatBudgetWarnHtml(e: {
  service: string;
  used: string;
  cap: string;
}): string {
  return `⚠️ <b>Budget: ${escHtml(e.service)}</b> — ${escHtml(e.used)} of ${escHtml(e.cap)} used`;
}

export function formatRankChangeHtml(e: {
  oldRank: number | null;
  newRank: number;
  usd: number;
}): string {
  const arrow = e.oldRank !== null && e.newRank < e.oldRank ? "▲" : "▼";
  return `🏆 Rank now <b>#${e.newRank}</b> ${arrow} · $${e.usd.toFixed(2)}`;
}

/** Compact 8 AM / 8 PM WAT summary. */
export function formatDailySummaryHtml(d: {
  rank: number | null;
  ourUsd: number;
  earnedTodayUsd: number;
  judgedCount: number;
  qualifyMinJudged: number;
  marketsQualified: number;
  qualifyMinMarkets: number;
  tavilyUsed: number;
  tavilyCap: number;
  deepseekUsd: number;
  deepseekCap: number;
  providerUsage?: string;
  topLine?: string;
  now?: Date;
}): string {
  const now = d.now ?? new Date();
  return [
    `<b>CG Research · ${formatWat(now)}</b>`,
    `🏆 #${d.rank ?? "?"} · $${d.ourUsd.toFixed(2)} (today +$${d.earnedTodayUsd.toFixed(2)})`,
    `✅ ${renderBar(d.judgedCount, d.qualifyMinJudged, 8)} ${d.judgedCount}/${d.qualifyMinJudged} judged · ${d.marketsQualified}/${d.qualifyMinMarkets} mkts`,
    `🔋 Tavily ${d.tavilyUsed}/${d.tavilyCap} · DeepSeek $${d.deepseekUsd.toFixed(2)}/$${d.deepseekCap.toFixed(2)}`,
    d.providerUsage ? `📡 ${escHtml(d.providerUsage)}` : null,
    d.topLine ? escHtml(d.topLine) : null,
  ]
    .filter((l): l is string => l !== null)
    .join("\n");
}

export function formatTopHtml(e: {
  top5: { rank: number; label?: string; wallet: string; usd: number }[];
  ourRank: number | null;
  ourUsd: number;
  gapToFirstUsd?: number | null;
  gapToThirdUsd?: number | null;
}): string {
  const rows = e.top5
    .map((t) => {
      const label = t.label ?? `${t.wallet.slice(0, 6)}…${t.wallet.slice(-4)}`;
      return `#${t.rank} ${escHtml(label)} — $${t.usd.toFixed(2)}`;
    })
    .join("\n");
  const ours =
    e.ourRank !== null
      ? `\nCG Research: <b>#${e.ourRank}</b> $${e.ourUsd.toFixed(2)}` +
        (e.gapToThirdUsd != null ? ` · gap #3 $${e.gapToThirdUsd.toFixed(2)}` : "") +
        (e.gapToFirstUsd != null ? ` · gap #1 $${e.gapToFirstUsd.toFixed(2)}` : "")
      : "\nCG Research: unranked";
  return `🏆 <b>Leaderboard</b>\n${rows}${ours}`;
}

export function formatStatusHtml(s: {
  paused: boolean;
  submissions: number;
  judged: number;
  earnedUsd: number;
  tavilyUsed: number;
  deepseekUsd: number;
}): string {
  return [
    `<b>CG Research status</b>`,
    `State: ${s.paused ? "⏸ paused" : "▶️ running"}`,
    `Submissions: ${s.submissions} (${s.judged} judged) · Earned $${s.earnedUsd.toFixed(2)}`,
    `Tavily ${s.tavilyUsed}/150 · DeepSeek $${s.deepseekUsd.toFixed(2)}/$2.00`,
  ].join("\n");
}

// ---------------------------------------------------------------------------
// Notifier with calm batching + long-poll commands
// ---------------------------------------------------------------------------

export interface TelegramNotifierOpts {
  botToken?: string;
  getChatId: () => string | undefined;
  setChatId?: (id: string) => void;
  fetchFn?: typeof fetch;
  now?: () => number;
  onCommand?: (cmd: string, chatId: string) => void | Promise<string | void>;
  /** Inline-keyboard callback handler ("approve:12" / "skip:12"). */
  onCallback?: (data: string, chatId: string) => void | Promise<void>;
}

/** Format the approval-request message body. */
export function formatApprovalRequestHtml(e: {
  approvalId: number;
  question: string;
  marketUrl: string;
  direction: string;
  keyFact: string;
  dsOverall: number;
  soOverall?: number;
  soProvider?: string;
  minutesLeft: number;
  heldRePing?: boolean;
  borderline?: boolean;
}): string {
  const so =
    e.soOverall !== undefined
      ? ` · 2nd opinion (${escHtml(e.soProvider ?? "?")}) ${e.soOverall}/10`
      : "";
  const title = e.borderline
    ? "🟡 Borderline — approve?"
    : e.heldRePing
      ? "Held approval — 8 AM WAT re-ping"
      : "Approve submission?";
  return (
    `✋ <b>${title} (#${e.approvalId})</b>\n` +
    `${escHtml(e.direction.toUpperCase())} · <a href="${e.marketUrl}">${escHtml(e.question)}</a>\n` +
    `Fact: ${escHtml(e.keyFact)}\n` +
    `DeepSeek ${e.dsOverall}/10${so} · holds after ${e.minutesLeft}m · re-pings 8 AM WAT`
  );
}

export class TelegramNotifier {
  private token?: string;
  private getChatId: () => string | undefined;
  private setChatId?: (id: string) => void;
  private fetchFn: typeof fetch;
  private now: () => number;
  private onCommand?: TelegramNotifierOpts["onCommand"];
  private onCallback?: TelegramNotifierOpts["onCallback"];
  private pendingNonUrgent: string[] = [];
  private batchWindowStart = 0;
  private polling = false;
  private updateOffset = 0;

  constructor(opts: TelegramNotifierOpts) {
    this.token = opts.botToken;
    this.getChatId = opts.getChatId;
    this.setChatId = opts.setChatId;
    this.fetchFn = opts.fetchFn ?? fetch;
    this.now = opts.now ?? Date.now;
    this.onCommand = opts.onCommand;
    this.onCallback = opts.onCallback;
  }

  get enabled(): boolean {
    return !!this.token && !!this.getChatId();
  }

  private api(method: string, body: Record<string, unknown>) {
    return this.fetchFn(`https://api.telegram.org/bot${this.token}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
  }

  private async sendRaw(chatId: string, html: string): Promise<boolean> {
    if (!this.token) return false;
    const res = await this.api("sendMessage", {
      chat_id: chatId,
      text: html,
      parse_mode: "HTML",
      link_preview_options: { is_disabled: true },
    });
    return res.ok;
  }

  /** sendMessage with an inline keyboard; returns the message id for PATCHing. */
  async sendWithKeyboard(
    html: string,
    keyboard: { text: string; callback_data: string }[][],
  ): Promise<string | null> {
    const chatId = this.getChatId();
    if (!chatId || !this.token) return null;
    const res = await this.api("sendMessage", {
      chat_id: chatId,
      text: html,
      parse_mode: "HTML",
      link_preview_options: { is_disabled: true },
      reply_markup: { inline_keyboard: keyboard },
    });
    if (!res.ok) return null;
    const json = (await res.json().catch(() => null)) as {
      result?: { message_id?: number };
    } | null;
    return json?.result?.message_id !== undefined
      ? String(json.result.message_id)
      : null;
  }

  private async answerCallbackQuery(id: string, text?: string): Promise<void> {
    await this.api("answerCallbackQuery", {
      callback_query_id: id,
      ...(text ? { text } : {}),
    }).catch(() => {});
  }

  /** Instant send — reserved for strikes/crashes/critical alerts. */
  async sendUrgent(html: string): Promise<boolean> {
    const chatId = this.getChatId();
    if (!chatId) return false;
    return this.sendRaw(chatId, html);
  }

  /** Silent send — $0 verdicts land without a phone buzz. */
  async sendSilent(html: string): Promise<boolean> {
    const chatId = this.getChatId();
    if (!chatId || !this.token) return false;
    const res = await this.api("sendMessage", {
      chat_id: chatId,
      text: html,
      parse_mode: "HTML",
      disable_notification: true,
      link_preview_options: { is_disabled: true },
    });
    return res.ok;
  }

  /** In-place edit of a previously sent message (pinned dashboard). */
  async editMessageText(
    messageId: string,
    html: string,
    keyboard?: { text: string; callback_data: string }[][],
  ): Promise<boolean> {
    const chatId = this.getChatId();
    if (!chatId || !this.token) return false;
    const res = await this.api("editMessageText", {
      chat_id: chatId,
      message_id: Number(messageId),
      text: html,
      parse_mode: "HTML",
      link_preview_options: { is_disabled: true },
      ...(keyboard ? { reply_markup: { inline_keyboard: keyboard } } : {}),
    });
    return res.ok;
  }

  async pinChatMessage(messageId: string): Promise<boolean> {
    const chatId = this.getChatId();
    if (!chatId || !this.token) return false;
    const res = await this.api("pinChatMessage", {
      chat_id: chatId,
      message_id: Number(messageId),
      disable_notification: true,
    });
    return res.ok;
  }

  /** Current pinned message id via getChat — lets the dashboard adopt an
   *  already-pinned status message instead of pinning a duplicate. */
  async getPinnedMessageId(): Promise<string | null> {
    const chatId = this.getChatId();
    if (!chatId || !this.token) return null;
    const res = await this.api("getChat", { chat_id: chatId }).catch(
      () => null,
    );
    if (!res?.ok) return null;
    const json = (await res.json().catch(() => null)) as {
      result?: { pinned_message?: { message_id?: number } };
    } | null;
    const id = json?.result?.pinned_message?.message_id;
    return id !== undefined ? String(id) : null;
  }

  /** Reset the chat menu button to Telegram's default (no Mini App link). */
  async clearChatMenuButton(): Promise<boolean> {
    const chatId = this.getChatId();
    if (!chatId || !this.token) return false;
    const res = await this.api("setChatMenuButton", {
      chat_id: chatId,
      menu_button: { type: "default" },
    });
    return res.ok;
  }

  /** Non-urgent events are batched into max 1 message per 10 minutes. */
  queueNonUrgent(html: string): void {
    this.pendingNonUrgent.push(html);
  }

  /** Flush the batch if the 10-minute window has elapsed. */
  async flushBatch(): Promise<boolean> {
    if (!this.pendingNonUrgent.length) return false;
    if (this.now() - this.batchWindowStart < NOTIFICATION_BATCH_MS) return false;
    const chatId = this.getChatId();
    if (!chatId) return false;
    const merged = this.pendingNonUrgent.splice(0).join("\n\n");
    const ok = await this.sendRaw(chatId, merged);
    if (ok) this.batchWindowStart = this.now();
    return ok;
  }

  /** Long-poll getUpdates for /start /status /pause /resume /top. */
  async pollOnce(db?: DelphiDb): Promise<number> {
    const offset = Number(this.updateOffset || db?.getState("telegram_update_offset") || 0);
    const res = await this.api("getUpdates", {
      offset: offset + 1,
      timeout: 0,
      allowed_updates: ["message", "callback_query"],
    });
    if (!res.ok) return 0;
    const json = (await res.json()) as {
      ok: boolean;
      result?: {
        update_id: number;
        message?: { chat?: { id?: number }; text?: string };
        callback_query?: {
          id: string;
          data?: string;
          message?: { chat?: { id?: number }; message_id?: number };
        };
      }[];
    };
    const updates = json.result ?? [];
    for (const u of updates) {
      this.updateOffset = u.update_id;
      db?.setState("telegram_update_offset", String(u.update_id));

      // Inline-keyboard callbacks (approve:<id> / skip:<id>).
      const cq = u.callback_query;
      if (cq) {
        const cbChat = cq.message?.chat?.id;
        if (cbChat !== undefined) this.setChatId?.(String(cbChat));
        await this.answerCallbackQuery(cq.id);
        if (cq.data) await this.onCallback?.(cq.data, String(cbChat ?? ""));
        continue;
      }

      const chatId = u.message?.chat?.id;
      const text = u.message?.text?.trim();
      // Persist chat_id on ANY inbound message, not just /start.
      if (chatId !== undefined) this.setChatId?.(String(chatId));
      if (chatId !== undefined && text?.startsWith("/")) {
        const chatIdStr = String(chatId);
        if (text === "/start" || text.startsWith("/start ")) {
          await this.sendRaw(chatIdStr, "🟢 CG Research miner connected. Commands: /status /pause /resume /top /approve_on /approve_off");
        }
        const cmd = text.split(/\s+/)[0];
        const reply = await this.onCommand?.(cmd, chatIdStr);
        if (typeof reply === "string") await this.sendRaw(chatIdStr, reply);
      }
    }
    return updates.length;
  }

  startPolling(db: DelphiDb, intervalMs = 30_000): () => void {
    if (this.polling) return () => {};
    this.polling = true;
    const timer = setInterval(() => {
      this.pollOnce(db).catch(() => {});
    }, intervalMs);
    // Ref'd on purpose — holds the live daemon's event loop open.
    return () => {
      this.polling = false;
      clearInterval(timer);
    };
  }
}
