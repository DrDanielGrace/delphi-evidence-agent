import type { Config } from "../config/env.js";
import type { DelphiDb } from "../db/sqlite.js";
import {
  DEEPSEEK_HARD_CAP_USD,
  DEEPSEEK_PRICING,
  DEEPSEEK_WARN_USD,
} from "../config/scoring.js";
import { stripToJson } from "./gemini.js";

export class DeepSeekBudgetError extends Error {
  readonly code = "DEEPSEEK_BUDGET_EXCEEDED";
  constructor(spendUsd: number) {
    super(
      `DeepSeek hard budget cap reached: $${spendUsd.toFixed(4)} >= $${DEEPSEEK_HARD_CAP_USD}`,
    );
    this.name = "DeepSeekBudgetError";
  }
}

export interface DeepSeekUsage {
  promptTokens: number;
  completionTokens: number;
  cachedTokens: number;
  costUsd: number;
}

/** deepseek-flash peak window: Mon-Fri 01:00-04:00 & 06:00-10:00 UTC. */
export function isDeepSeekPeakUtc(nowMs = Date.now()): boolean {
  const d = new Date(nowMs);
  const day = d.getUTCDay();
  const hour = d.getUTCHours();
  if (day === 0 || day === 6) return false;
  return (hour >= 1 && hour < 4) || (hour >= 6 && hour < 10);
}

export function computeDeepSeekCost(
  usage: {
    prompt_tokens?: number;
    completion_tokens?: number;
    prompt_cache_hit_tokens?: number;
  },
  nowMs = Date.now(),
): number {
  const input = usage.prompt_tokens ?? 0;
  const cached = usage.prompt_cache_hit_tokens ?? 0;
  const output = usage.completion_tokens ?? 0;
  const fresh = Math.max(0, input - cached);
  const p = isDeepSeekPeakUtc(nowMs) ? DEEPSEEK_PRICING.peak : DEEPSEEK_PRICING.offPeak;
  return (
    (fresh / 1e6) * p.inputPer1M +
    (cached / 1e6) * p.cachedInputPer1M +
    (output / 1e6) * p.outputPer1M
  );
}

export class DeepSeekClient {
  private cfg: Config;
  private db?: DelphiDb;
  private fetchFn: typeof fetch;
  private onWarn?: (spendUsd: number) => void;
  private warned = false;

  constructor(
    cfg: Config,
    db?: DelphiDb,
    opts: { fetchFn?: typeof fetch; onBudgetWarn?: (spendUsd: number) => void } = {},
  ) {
    this.cfg = cfg;
    this.db = db;
    this.fetchFn = opts.fetchFn ?? fetch;
    this.onWarn = opts.onBudgetWarn;
  }

  private checkBudget(): void {
    // $1.50 soft warn once; $2.00 hard cap throws DeepSeekBudgetError so
    // ONLY DeepSeek switches off — callers fall back to the free chain.
    const spend = this.db?.deepseekSpendUsd() ?? 0;
    if (spend >= DEEPSEEK_HARD_CAP_USD) {
      throw new DeepSeekBudgetError(spend);
    }
    if (spend >= DEEPSEEK_WARN_USD && !this.warned) {
      this.warned = true;
      this.onWarn?.(spend);
    }
  }

  async generateJson<T = unknown>(args: {
    prompt: string;
    thinking: "enabled" | "disabled";
    label?: string;
  }): Promise<{ data: T; usage: DeepSeekUsage }> {
    if (!this.cfg.deepseekApiKey) throw new Error("DEEPSEEK_API_KEY not configured");
    // COST GUARDS — hard blocks, enforced in code:
    //   - deepseek-reasoner is never allowed (thinking models burn $)
    //   - thinking mode is always disabled
    //   - prompt input is capped at 8,000 chars (~2k tokens)
    const model = (this.cfg.deepseekModel || "deepseek-flash").trim();
    if (/reasoner/i.test(model)) {
      throw new Error(`COST GUARD: deepseek model '${model}' contains 'reasoner' — refused`);
    }
    if (args.thinking === "enabled") {
      throw new Error("COST GUARD: thinking: 'enabled' refused — always disabled");
    }
    this.checkBudget();
    const prompt = args.prompt.slice(0, 8000);

    const res = await this.fetchFn("https://api.deepseek.com/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${this.cfg.deepseekApiKey}`,
      },
      body: JSON.stringify({
        model,
        messages: [{ role: "user", content: prompt }],
        thinking: { type: "disabled" },
        temperature: 0.2,
      }),
      signal: AbortSignal.timeout(120_000),
    });
    if (!res.ok) {
      throw new Error(`DeepSeek HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
    }
    const json = (await res.json()) as {
      choices?: { message?: { content?: string } }[];
      usage?: {
        prompt_tokens?: number;
        completion_tokens?: number;
        prompt_cache_hit_tokens?: number;
      };
    };
    const text = json.choices?.[0]?.message?.content ?? "";
    const costUsd = computeDeepSeekCost(json.usage ?? {});
    const usage: DeepSeekUsage = {
      promptTokens: json.usage?.prompt_tokens ?? 0,
      completionTokens: json.usage?.completion_tokens ?? 0,
      cachedTokens: json.usage?.prompt_cache_hit_tokens ?? 0,
      costUsd,
    };
    this.db?.recordApiUsage("deepseek", {
      tokensInput: usage.promptTokens,
      tokensOutput: usage.completionTokens,
      cachedInput: usage.cachedTokens,
      costUsd,
      meta: args.label,
    });
    try {
      return { data: JSON.parse(stripToJson(text)) as T, usage };
    } catch (err) {
      throw new Error(
        `DeepSeek JSON parse failed: ${err instanceof Error ? err.message : err}; body head: ${text.slice(0, 160)}`,
      );
    }
  }
}
