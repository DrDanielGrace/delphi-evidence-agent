import type { Config } from "../config/env.js";
import type { DelphiDb } from "../db/sqlite.js";
import { stripToJson } from "./gemini.js";
import type { SearchResult } from "../sources/search.js";

type SubQConfig = Pick<Config, "subqApiKey" | "subqModel">;

export type SubQMode = "off" | "shadow" | "primary";
export type SubQTask =
  | "query-plan"
  | "extract"
  | "fact_check_criteria"
  | "note-writer"
  | "rebuild-note";

export const SUBQ_MAX_CONCURRENT = 4;
export const SUBQ_TIMEOUT_MS = 120_000;
export const SUBQ_PAUSE_MS = 30 * 60_000;
/** ~200k tokens — SubQ savant accepts full-page big-context extraction. */
export const SUBQ_MAX_INPUT_CHARS = 800_000;

const SUBQ_BASE_URL = "https://api.subq.ai/v1";
const PAUSE_2H_ALERT_MS = 2 * 60 * 60_000;
const BILLING_RE = /insufficient_quota|billing|payment_required|credit|exceeded.*budget/i;

export class SubQError extends Error {
  constructor(
    message: string,
    public status?: number,
  ) {
    super(`[subq] ${message}`);
    this.name = "SubQError";
  }
}

/** Billing guard tripped — SubQ is auto-disabled; callers fall back instantly. */
export class SubQBillingError extends SubQError {
  constructor(reason: string) {
    super(`billing guard: ${reason}`);
    this.name = "SubQBillingError";
  }
}

interface SubQUsage {
  promptTokens: number;
  completionTokens: number;
  cachedTokens: number;
}

/**
 * SubQ (api.subq.ai) — isolated provider client. Owns its own concurrency
 * semaphore, circuit breaker, and billing guard so a SubQ outage or a
 * surprise paid endpoint can NEVER stall or bill the rest of the pipeline.
 */
export class SubQClient {
  private cfg: SubQConfig;
  private db?: DelphiDb;
  private fetchFn: typeof fetch;
  private onAlert?: (msg: string) => void;

  private inFlight = 0;
  private waiters: (() => void)[] = [];
  private consecutiveFailures = 0;
  private pausedUntilMs = 0;

  constructor(
    cfg: SubQConfig,
    db?: DelphiDb,
    opts: { fetchFn?: typeof fetch; onAlert?: (msg: string) => void } = {},
  ) {
    this.cfg = cfg;
    this.db = db;
    this.fetchFn = opts.fetchFn ?? fetch;
    this.onAlert = opts.onAlert;
    // Restore a persisted pause window so a restart doesn't hammer a
    // broken endpoint. `subq_paused_until` is the cooldown end;
    // `subq_paused_since` is the FIRST-pause clock used by the >2h alert.
    const until = this.db?.getState("subq_paused_until");
    if (until) {
      const t = Date.parse(until);
      if (!Number.isNaN(t) && t > Date.now()) this.pausedUntilMs = t;
    } else {
      const since = this.db?.getState("subq_paused_since");
      if (since) {
        const pausedAt = Date.parse(since);
        if (!Number.isNaN(pausedAt)) this.pausedUntilMs = pausedAt + SUBQ_PAUSE_MS;
      }
    }
  }

  isBillingDisabled(): boolean {
    return this.db?.getState("subq_billing_disabled") === "1";
  }

  isPaused(nowMs = Date.now()): boolean {
    if (this.pausedUntilMs <= 0) return false;
    if (nowMs < this.pausedUntilMs) {
      this.maybeAlertLongPause(nowMs);
      return true;
    }
    this.pausedUntilMs = 0;
    // Only the cooldown end is cleared — `subq_paused_since` stays at the
    // FIRST pause timestamp until a real success clears it, so repeated
    // 30-min cooldowns don't reset the >2h alert clock.
    this.db?.setState("subq_paused_until", "");
    return false;
  }

  private maybeAlertLongPause(nowMs: number): void {
    const since = this.db?.getState("subq_paused_since");
    const pausedAt = since ? Date.parse(since) : NaN;
    if (Number.isNaN(pausedAt)) return;
    if (nowMs - pausedAt > PAUSE_2H_ALERT_MS && this.db?.getState("subq_pause_2h_alerted") !== "1") {
      this.db?.setState("subq_pause_2h_alerted", "1");
      this.onAlert?.("⚠️ SubQ paused >2h after repeated failures — check api.subq.ai status");
    }
  }

  private async acquire(): Promise<void> {
    // Re-check after wake: a new caller may take the freed slot first.
    while (this.inFlight >= SUBQ_MAX_CONCURRENT) {
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    }
    this.inFlight++;
  }

  private release(): void {
    this.inFlight--;
    this.waiters.shift()?.();
  }

  private recordFailure(err: unknown): void {
    this.consecutiveFailures++;
    if (this.consecutiveFailures >= 3) {
      this.pausedUntilMs = Date.now() + SUBQ_PAUSE_MS;
      this.db?.setState("subq_paused_until", new Date(this.pausedUntilMs).toISOString());
      // First-pause timestamp only — never overwritten by later pauses.
      if (!this.db?.getState("subq_paused_since")) {
        this.db?.setState("subq_paused_since", new Date().toISOString());
      }
    }
  }

  private recordSuccess(): void {
    this.consecutiveFailures = 0;
    if (this.pausedUntilMs > 0) this.pausedUntilMs = 0;
    if (this.db?.getState("subq_paused_since")) this.db.setState("subq_paused_since", "");
    if (this.db?.getState("subq_paused_until")) this.db.setState("subq_paused_until", "");
    if (this.db?.getState("subq_pause_2h_alerted")) this.db.setState("subq_pause_2h_alerted", "");
  }

  /** Any sign of real cost disables SubQ permanently (until manually re-enabled). */
  private tripBillingGuard(reason: string): never {
    if (!this.isBillingDisabled()) {
      this.db?.setState("subq_billing_disabled", "1");
      this.onAlert?.(`⚠️ SubQ auto-disabled by billing guard: ${reason}`);
    }
    throw new SubQBillingError(reason);
  }

  private checkResponseForBilling(status: number, body: unknown): void {
    if (status === 402) this.tripBillingGuard("HTTP 402 payment required");
    const usage = (body as { usage?: Record<string, unknown> })?.usage;
    const b = body as Record<string, unknown> | undefined;
    const errMsg = [
      (b?.error as { message?: string } | undefined)?.message,
      (b?.error as { code?: string } | undefined)?.code,
      b?.message,
    ]
      .filter((x): x is string => typeof x === "string")
      .join(" ");
    if (errMsg && BILLING_RE.test(errMsg)) this.tripBillingGuard(errMsg.slice(0, 140));
    const cost =
      Number(usage?.cost) ||
      Number(usage?.total_cost) ||
      Number(b?.cost_usd) ||
      Number(b?.["x-subq-cost"]) ||
      0;
    if (cost > 0) this.tripBillingGuard(`reported cost ${cost}`);
  }

  private preflight(): void {
    if (!this.cfg.subqApiKey) throw new SubQError("SUBQ_API_KEY not configured");
    if (this.isBillingDisabled()) throw new SubQBillingError("subq_billing_disabled=1");
    if (this.isPaused()) throw new SubQError("paused after repeated failures");
  }

  async generateJson<T = unknown>(args: {
    prompt: string;
    task: SubQTask;
    jsonSchema?: { name: string; schema: Record<string, unknown> };
    label?: string;
    /** Opt in only for full archive reviews. Reject overflow instead of clipping. */
    fullArchive?: boolean;
    /** Caller abort (hedge-race loser) — never trips the circuit breaker. */
    signal?: AbortSignal;
  }): Promise<{ data: T; latencyMs: number; usage: SubQUsage }> {
    this.preflight();
    const effort = "low";
    if (args.fullArchive && args.prompt.length > 10_000_000) {
      throw new SubQError("Archive exceeds the 10M character transport guard");
    }
    const prompt = args.fullArchive ? args.prompt : args.prompt.slice(0, SUBQ_MAX_INPUT_CHARS);
    const timeoutMs = args.fullArchive ? 300_000 : SUBQ_TIMEOUT_MS;
    const t0 = Date.now();
    await this.acquire();
    try {
      const res = await this.fetchFn(`${SUBQ_BASE_URL}/chat/completions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${this.cfg.subqApiKey}`,
        },
        body: JSON.stringify({
          model: this.cfg.subqModel || "subq-savant-latest",
          messages: [{ role: "user", content: prompt }],
          reasoning_effort: effort,
          max_tokens: 16_000,
          // NO temperature — subq-savant returns HTTP 400 when it is set.
          ...(args.jsonSchema
            ? {
                response_format: {
                  type: "json_schema",
                  json_schema: {
                    name: args.jsonSchema.name,
                    strict: true,
                    schema: args.jsonSchema.schema,
                  },
                },
              }
            : {}),
        }),
        signal: args.signal
          ? AbortSignal.any([AbortSignal.timeout(timeoutMs), args.signal])
          : AbortSignal.timeout(timeoutMs),
      });
      const text = await res.text();
      let body: Record<string, unknown> = {};
      try {
        body = JSON.parse(text) as Record<string, unknown>;
      } catch {
        /* non-JSON body handled below */
      }
      this.checkResponseForBilling(res.status, body);
      if (!res.ok) {
        throw new SubQError(`HTTP ${res.status}: ${text.slice(0, 200)}`, res.status);
      }
      const choice = (body.choices as { finish_reason?: string; message?: { content?: string } }[] | undefined)?.[0];
      if (choice?.finish_reason === "length") {
        throw new SubQError("finish_reason=length (truncated)");
      }
      const content = choice?.message?.content ?? "";
      if (!content.trim()) throw new SubQError("empty content");
      const usage = (body.usage ?? {}) as {
        prompt_tokens?: number;
        completion_tokens?: number;
        prompt_tokens_details?: { cached_tokens?: number };
      };
      const parsed = JSON.parse(stripToJson(content)) as T;
      const latencyMs = Date.now() - t0;
      this.recordSuccess();
      this.db?.recordApiUsage("subq", {
        tokensInput: usage.prompt_tokens ?? 0,
        tokensOutput: usage.completion_tokens ?? 0,
        cachedInput: usage.prompt_tokens_details?.cached_tokens ?? 0,
        costUsd: 0,
        meta: args.label ?? args.task,
      });
      return {
        data: parsed,
        latencyMs,
        usage: {
          promptTokens: usage.prompt_tokens ?? 0,
          completionTokens: usage.completion_tokens ?? 0,
          cachedTokens: usage.prompt_tokens_details?.cached_tokens ?? 0,
        },
      };
    } catch (e) {
      // Billing guard already persisted/alerted — don't count toward the
      // transient-failure circuit breaker. A caller-aborted hedge loss is
      // NOT a SubQ outage either.
      if (!(e instanceof SubQBillingError) && !args.signal?.aborted) {
        this.recordFailure(e);
      }
      throw e instanceof SubQError
        ? e
        : new SubQError(e instanceof Error ? e.message : String(e));
    } finally {
      this.release();
    }
  }

  /**
   * SubQ web_search_preview via /v1/responses — used as a search provider
   * (between SearXNG and paid Serper/Tavily) in primary mode only.
   */
  async webSearchPreview(query: string): Promise<SearchResult[]> {
    this.preflight();
    const input =
      `Search the web and return ONLY strict JSON ` +
      `{"results":[{"title":"...","url":"...","snippet":"..."}]} — official, ` +
      `primary sources preferred (no blogs/aggregators). Query: ${query}`;
    await this.acquire();
    try {
      const res = await this.fetchFn(`${SUBQ_BASE_URL}/responses`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${this.cfg.subqApiKey}`,
        },
        body: JSON.stringify({
          model: this.cfg.subqModel || "subq-savant-latest",
          input,
          reasoning: { effort: "low" },
          max_output_tokens: 4000,
          tools: [{ type: "web_search_preview" }],
        }),
        signal: AbortSignal.timeout(SUBQ_TIMEOUT_MS),
      });
      const text = await res.text();
      let body: Record<string, unknown> = {};
      try {
        body = JSON.parse(text) as Record<string, unknown>;
      } catch {
        /* handled below */
      }
      this.checkResponseForBilling(res.status, body);
      if (!res.ok) {
        throw new SubQError(`HTTP ${res.status}: ${text.slice(0, 200)}`, res.status);
      }
      const output = (body.output ?? []) as {
        type?: string;
        content?: { type?: string; text?: string }[];
      }[];
      // Final assistant text is the LAST output item with type "message".
      const msg = [...output].reverse().find((o) => o.type === "message");
      const msgText = (msg?.content ?? []).map((c) => c.text ?? "").join("");
      if (!msgText.trim()) throw new SubQError("empty response output");
      const parsed = JSON.parse(stripToJson(msgText)) as {
        results?: { title?: string; url?: string; snippet?: string }[];
      };
      const results = (parsed.results ?? [])
        .filter((r) => r.url && /^https?:\/\//.test(r.url))
        .map((r) => ({
          title: r.title ?? "",
          url: r.url as string,
          snippet: r.snippet,
          source: "subq_search" as const,
        }));
      const usage = (body.usage ?? {}) as {
        prompt_tokens?: number;
        completion_tokens?: number;
        input_tokens?: number;
        output_tokens?: number;
      };
      this.recordSuccess();
      this.db?.recordApiUsage("subq_search", {
        tokensInput: usage.prompt_tokens ?? usage.input_tokens ?? 0,
        tokensOutput: usage.completion_tokens ?? usage.output_tokens ?? 0,
        costUsd: 0,
        meta: `ok:${results.length}`,
      });
      return results;
    } catch (e) {
      if (!(e instanceof SubQBillingError)) this.recordFailure(e);
      throw e instanceof SubQError
        ? e
        : new SubQError(e instanceof Error ? e.message : String(e));
    } finally {
      this.release();
    }
  }
}
