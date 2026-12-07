import { NOTIFICATION_BATCH_MS } from "../config/scoring.js";

export const COLORS = {
  green: 2278750, // #22C55E
  yellow: 16106763, // #F59E0B
  grey: 7040896, // #6B7280
  red: 15680580, // #EF4444
  blue: 3900150, // #3B82F6
} as const;

export const BOT_USERNAME = "CG Research · Delphi Miner";

const MONTHS = [
  "Jan", "Feb", "Mar", "Apr", "May", "Jun",
  "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
];

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

/** WAT = UTC+1 */
export function formatWat(d: Date): string {
  const wat = new Date(d.getTime() + 60 * 60 * 1000);
  return `${MONTHS[wat.getUTCMonth()]} ${pad(wat.getUTCDate())}, ${pad(wat.getUTCHours())}:${pad(wat.getUTCMinutes())} WAT`;
}

export function formatWatIso(d: Date): string {
  const wat = new Date(d.getTime() + 60 * 60 * 1000);
  return `${wat.getUTCFullYear()}-${pad(wat.getUTCMonth() + 1)}-${pad(wat.getUTCDate())} ${pad(wat.getUTCHours())}:${pad(wat.getUTCMinutes())} WAT`;
}

export function renderBar(value: number, max: number, width = 10): string {
  const frac = max > 0 ? Math.min(1, Math.max(0, value / max)) : 0;
  const filled = Math.round(frac * width);
  return "█".repeat(filled) + "░".repeat(Math.max(0, width - filled));
}

export interface DiscordEmbed {
  title?: string;
  url?: string;
  description?: string;
  color?: number;
  author?: { name: string };
  fields?: { name: string; value: string; inline?: boolean }[];
  footer?: { text: string };
  timestamp?: string;
}

export function embedPayload(embeds: DiscordEmbed[]): Record<string, unknown> {
  return {
    username: BOT_USERNAME,
    allowed_mentions: { parse: [] },
    embeds,
  };
}

function truncate(s: string, n: number): string {
  return s.length > n ? s.slice(0, n - 1) + "…" : s;
}

export type SubmissionCardState =
  | { kind: "queued" | "judging" }
  | { kind: "accepted"; bountyUsd: number; zeroPayReason?: string | null }
  | { kind: "rejected"; verdict?: string };

export interface SubmissionCardInput {
  question: string;
  marketUrl: string;
  direction?: string;
  score?: { overall: number; novelty: number; relevance: number; sourceStrength: number };
  verdict?: string | null;
  earnedUsd?: number;
  settlementUpToUsd?: number;
  judgeReason?: string | null;
  sourceType?: string | null;
  sourceLanguage?: string | null;
  state: SubmissionCardState;
}

export function buildSubmissionEmbed(
  input: SubmissionCardInput,
  now: Date = new Date(),
): DiscordEmbed {
  let badge: string;
  let color: number;
  switch (input.state.kind) {
    case "queued":
    case "judging":
      badge = "🟡 PENDING · Judging";
      color = COLORS.yellow;
      break;
    case "accepted":
      if (input.state.bountyUsd > 0) {
        badge = "🟢 PAID · Accepted";
        color = COLORS.green;
      } else {
        const reason =
          input.state.zeroPayReason === "below_minimum"
            ? "Below Minimum"
            : input.state.zeroPayReason === "daily_cap"
              ? "Daily Cap"
              : "Below Minimum";
        badge = `⚪ $0 · Accepted (${reason})`;
        color = COLORS.grey;
      }
      break;
    case "rejected":
      badge = "🔴 REJECTED · Strike";
      color = COLORS.red;
      break;
  }

  const fields: { name: string; value: string; inline?: boolean }[] = [];
  if (input.direction) {
    fields.push({ name: "Direction", value: input.direction.toUpperCase(), inline: true });
  }
  if (input.score) {
    fields.push({
      name: "Our Score",
      value:
        `${input.score.overall.toFixed(1)}/10 ` +
        `(N:${input.score.novelty} R:${input.score.relevance} S:${input.score.sourceStrength})`,
      inline: true,
    });
  }
  if (input.verdict !== undefined) {
    fields.push({ name: "Verdict", value: input.verdict ?? "—", inline: true });
  }
  if (input.earnedUsd !== undefined) {
    const extra =
      input.settlementUpToUsd && input.settlementUpToUsd > 0
        ? `\nUp to $${input.settlementUpToUsd.toFixed(2)} settle`
        : "";
    fields.push({
      name: "Earned",
      value: `$${input.earnedUsd.toFixed(2)}${extra}`,
      inline: true,
    });
  }
  if (input.judgeReason) {
    fields.push({
      name: "Judge Reason",
      value: truncate(input.judgeReason, 300),
      inline: false,
    });
  }
  if (input.sourceType) {
    fields.push({
      name: "Source / Lang",
      value: `${input.sourceType} · ${input.sourceLanguage ?? "en"}`,
      inline: true,
    });
  }
  fields.push({ name: "Market", value: `[View Market](${input.marketUrl})`, inline: true });

  return {
    title: truncate(input.question, 140),
    url: input.marketUrl,
    color,
    author: { name: badge },
    fields,
    footer: { text: `CG Research · ${formatWatIso(now)}` },
  };
}

export interface DailyReportInput {
  rank: number | null;
  rankDelta: number | null;
  ourUsd: number;
  top1?: { label: string; usd: number };
  top3?: { label: string; usd: number };
  judgedCount: number;
  judgedMarkets: number;
  qualifyMinJudged: number;
  qualifyMinMarkets: number;
  earnedTodayUsd: number;
  earnedTotalUsd: number;
  judgementEarnedUsd: number;
  settlementEarnedUsd: number;
  bestSubmission?: { question: string; earnedUsd: number };
  tavilyUsed: number;
  tavilyCap: number;
  deepseekSpendUsd: number;
  deepseekCapUsd: number;
  calibration?: { avgScore: number; paidRate: number };
  /** Per-provider call counts line (gemini/groq/openrouter/serper/tavily/decisions). */
  providerUsage?: string;
}

export function buildDailyReportEmbed(
  d: DailyReportInput,
  now: Date = new Date(),
): DiscordEmbed {
  const fields: { name: string; value: string; inline?: boolean }[] = [];

  const delta =
    d.rankDelta !== null && d.rankDelta !== 0
      ? ` (${d.rankDelta > 0 ? "▲" : "▼"}${Math.abs(d.rankDelta)})`
      : "";
  let lb = d.rank !== null ? `#${d.rank}${delta} · $${d.ourUsd.toFixed(2)}` : "unranked";
  const gaps: string[] = [];
  if (d.top1) {
    gaps.push(`#1 ${d.top1.label} $${d.top1.usd.toFixed(2)} (gap $${(d.top1.usd - d.ourUsd).toFixed(2)})`);
  }
  if (d.top3) {
    gaps.push(`#3 ${d.top3.label} $${d.top3.usd.toFixed(2)} (gap $${(d.top3.usd - d.ourUsd).toFixed(2)})`);
  }
  if (gaps.length) lb += `\n${gaps.join(" · ")}`;
  fields.push({ name: "🏆 Leaderboard", value: lb, inline: false });

  fields.push({
    name: "✅ Qualification",
    value:
      `${renderBar(d.judgedCount, d.qualifyMinJudged)} ${d.judgedCount}/${d.qualifyMinJudged} judged` +
      ` · ${d.judgedMarkets}/${d.qualifyMinMarkets} markets`,
    inline: false,
  });

  fields.push({
    name: "💰 Earnings",
    value:
      `Today: $${d.earnedTodayUsd.toFixed(2)} · Total: $${d.earnedTotalUsd.toFixed(2)} ` +
      `($${d.judgementEarnedUsd.toFixed(2)} judge + $${d.settlementEarnedUsd.toFixed(2)} settle)`,
    inline: false,
  });

  if (d.bestSubmission) {
    fields.push({
      name: "⭐ Best Submission",
      value: `${truncate(d.bestSubmission.question, 90)} — $${d.bestSubmission.earnedUsd.toFixed(2)}`,
      inline: false,
    });
  }

  fields.push({
    name: "🔋 Budgets",
    value:
      `Tavily: ${renderBar(d.tavilyUsed, d.tavilyCap)} ${d.tavilyUsed}/${d.tavilyCap}\n` +
      `DeepSeek: ${renderBar(d.deepseekSpendUsd, d.deepseekCapUsd)} $${d.deepseekSpendUsd.toFixed(2)}/$${d.deepseekCapUsd.toFixed(2)}`,
    inline: false,
  });

  if (d.providerUsage) {
    fields.push({ name: "📡 Provider usage", value: d.providerUsage, inline: false });
  }

  if (d.calibration) {
    fields.push({
      name: "🎯 Calibration",
      value: `avg score ${d.calibration.avgScore.toFixed(1)} vs paid rate ${(d.calibration.paidRate * 100).toFixed(0)}%`,
      inline: false,
    });
  }

  return {
    title: "📊 Daily Report · CG Research",
    color: COLORS.blue,
    fields,
    footer: { text: `CG Research · ${formatWatIso(now)}` },
  };
}

export function buildAlertEmbed(
  title: string,
  description: string,
  fields: { name: string; value: string; inline?: boolean }[] = [],
  now: Date = new Date(),
): DiscordEmbed {
  return {
    title: `🚨 ${truncate(title, 100)}`,
    description: truncate(description, 2000),
    color: COLORS.red,
    fields,
    footer: { text: `CG Research · ${formatWatIso(now)}` },
  };
}

export interface DiscordNotifierOpts {
  webhookUrl?: string;
  fetchFn?: typeof fetch;
  now?: () => number;
  onMessageId?: (submissionRowId: number, messageId: string) => void;
}

export class DiscordNotifier {
  private webhookUrl?: string;
  private fetchFn: typeof fetch;
  private now: () => number;
  private onMessageId?: (submissionRowId: number, messageId: string) => void;
  private lastNonUrgentPostAt = 0;

  constructor(opts: DiscordNotifierOpts = {}) {
    this.webhookUrl = opts.webhookUrl;
    this.fetchFn = opts.fetchFn ?? fetch;
    this.now = opts.now ?? Date.now;
    this.onMessageId = opts.onMessageId;
  }

  get enabled(): boolean {
    return !!this.webhookUrl;
  }

  private async postJson(url: string, body: Record<string, unknown>, method = "POST") {
    const res = await this.fetchFn(url, {
      method,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return res;
  }

  /** POST ?wait=true and return the created Discord message id. */
  async postSubmissionCard(
    embed: DiscordEmbed,
    opts: { submissionRowId?: number; urgent?: boolean } = {},
  ): Promise<string | null> {
    if (!this.webhookUrl) return null;
    if (!opts.urgent && this.now() - this.lastNonUrgentPostAt < NOTIFICATION_BATCH_MS) {
      return null; // calm pacing: at most 1 non-urgent post per 10 min
    }
    const res = await this.postJson(
      `${this.webhookUrl}?wait=true`,
      embedPayload([embed]),
    );
    if (!res.ok) return null;
    this.lastNonUrgentPostAt = this.now();
    const json = (await res.json()) as { id?: string };
    if (json.id && opts.submissionRowId !== undefined) {
      this.onMessageId?.(opts.submissionRowId, json.id);
    }
    return json.id ?? null;
  }

  /** In-place edit of a previously posted card — instant, not throttled. */
  async updateSubmissionCard(messageId: string, embed: DiscordEmbed): Promise<boolean> {
    if (!this.webhookUrl) return false;
    const res = await this.postJson(
      `${this.webhookUrl}/messages/${messageId}`,
      embedPayload([embed]),
      "PATCH",
    );
    return res.ok;
  }

  /** Red alerts are always instant. */
  async postAlert(embed: DiscordEmbed): Promise<boolean> {
    if (!this.webhookUrl) return false;
    const res = await this.postJson(this.webhookUrl, embedPayload([embed]));
    return res.ok;
  }
}
