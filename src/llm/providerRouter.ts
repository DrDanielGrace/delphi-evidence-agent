import type { Config } from "../config/env.js";
import type { DelphiDb } from "../db/sqlite.js";
import { DEEPSEEK_HARD_CAP_USD } from "../config/scoring.js";
import { stripToJson } from "./gemini.js";
import { DeepSeekClient, DeepSeekBudgetError } from "./deepseek.js";
import { SubQClient, type SubQMode, type SubQTask } from "./subq.js";
import type { SearchResult } from "../sources/search.js";
import {
  answersToScoreCandidate,
  buildPreCheckQuestions,
  buildSecondOpinionQuestions,
  evaluatePreCheck,
  GeminiDecisionsClient,
  GeminiDecisionsError,
  type DecideQuestionsResult,
  type DecisionQuestion,
  type PreCheckAnswer,
  DECISIONS_MODEL,
} from "./geminiDecisions.js";
import type { ScoreCandidate } from "../types.js";
import {
  computeDailyBudget,
  QUOTA_SPECS,
  providerDayStartMs,
  type QuotaMode,
  type QuotaProvider,
} from "./quota.js";

export { providerDayStartMs } from "./quota.js";
export type { QuotaMode } from "./quota.js";

const UA = "cg-research-miner/1.0";

export type ProviderName =
  | "gemini_lite"
  | "gemini_hard"
  | "gemini_grounding"
  | "gemini_decisions"
  | "groq"
  | "openrouter"
  | "deepseek"
  | "serper"
  | "tavily"
  | "subq";

/** Per-call SubQ options shared by reader/writer chains. */
export interface SubQCallOpts {
  task?: SubQTask;
  label?: string;
  /** Big-context prompt for SubQ only (≤800k chars); fallbacks get `prompt`. */
  fullPrompt?: string;
  marketAddress?: string;
}

export class ProviderError extends Error {
  constructor(
    public provider: string,
    message: string,
    public status?: number,
  ) {
    super(`[${provider}] ${message}`);
    this.name = "ProviderError";
  }
}

export class ProviderCooldownError extends ProviderError {
  constructor(provider: string, public retryAtMs: number) {
    super(provider, `cooling down until ${new Date(retryAtMs).toISOString()}`);
    this.name = "ProviderCooldownError";
  }
}

export class ProviderDailyCapError extends ProviderError {
  constructor(provider: string, cap: number, reason?: string | null) {
    super(provider, `daily cap reached (${cap} calls)${reason ? ` — ${reason.replaceAll("_", " ")}` : ""}`);
    this.name = "ProviderDailyCapError";
  }
}

interface ProviderSpec {
  name: ProviderName;
  dailyCap: number;
  resetTz: "America/Los_Angeles" | "UTC";
  spacingMs: number;
}

/** Caps/reset-TZ live in src/llm/quota.ts (single source of truth); spacing stays here. */
const SPECS: ProviderSpec[] = (
  [
    // gemini-3.5-flash-lite: free 15 RPM / 500 RPD Pacific -> throttle 12 RPM, 490 RPD.
    { name: "gemini_lite", spacingMs: 5100 },
    // gemini-3.8-flash: free 5 RPM / 20 RPD Pacific -> throttle 4 RPM, 18 RPD (hard pages only).
    { name: "gemini_hard", spacingMs: 15_500 },
    { name: "gemini_grounding", spacingMs: 5100 },
    // gemini-decision-1: free on AI Studio -> throttle 12 RPM, 490 RPD Pacific.
    { name: "gemini_decisions", spacingMs: 5100 },
    // Groq: 1,000 RPD + 8,000 TPM verified -> 980 RPD cap; the 6,400 TPM is a
    // PER-MINUTE window paced by x-ratelimit-remaining/reset-tokens headers
    // (header-driven cooldown in openAiCompatCall), never a daily cap.
    { name: "groq", spacingMs: 1100 },
    // OpenRouter :free tier is 50 RPD -> 48 RPD cap.
    { name: "openrouter", spacingMs: 2000 },
    // Serper: lifetime free credits (2,020 all-time ceiling, paced to Dec 11).
    { name: "serper", spacingMs: 0 },
    // Tavily: 750 all-time ceiling in api_usage, paced to Dec 11 — never bills.
    { name: "tavily", spacingMs: 0 },
  ] as const
).map((s) => ({
  ...s,
  dailyCap: QUOTA_SPECS[s.name as QuotaProvider].maxDailyCap,
  resetTz: QUOTA_SPECS[s.name as QuotaProvider].resetTz,
}));

/** Daily call caps by service name — the per-provider cost circuit breaker. */
export const DAILY_CAPS: Record<ProviderName, number> = Object.fromEntries(
  SPECS.map((s) => [s.name, s.dailyCap]),
) as Record<ProviderName, number>;

const OPENROUTER_FREE_MODELS = [
  "nvidia/nemotron-3.5-lightning:free",
  "baidu/ernie-5.5-flash-preview:free",
  "google/gemma-4-26b-a4b-it:free",
  "google/gemma-4-31b-it:free",
];

const GROQ_FALLBACK_MODEL = "openai/gpt-oss-20b";
const MAX_PROVIDER_ATTEMPTS = 2;

/** Parses Groq-style reset durations: "900ms", "7.5s", "1m30s", "2h". */
function parseResetDuration(s: string): number | null {
  let total = 0;
  const re = /(\d+(?:\.\d+)?)\s*(h|ms|m|s)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(s)) !== null) {
    const n = Number(m[1]);
    if (m[2] === "h") total += n * 3600e3;
    else if (m[2] === "m") total += n * 60e3;
    else if (m[2] === "s") total += n * 1e3;
    else total += n;
  }
  return total > 0 ? total : null;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * Shared per-provider limiters + cooldowns + fallback chains.
 * The daily call cap IS the per-provider cost circuit breaker; DeepSeek
 * additionally enforces its USD hard cap inside DeepSeekClient.
 */
export class ProviderRouter {
  private cfg: Config;
  private db?: DelphiDb;
  private fetchFn: typeof fetch;
  private deepseek: DeepSeekClient;
  private subq?: SubQClient;
  private decisions?: GeminiDecisionsClient;
  private sleep: (ms: number) => Promise<void>;
  private specOverrides: Partial<Record<ProviderName, Partial<ProviderSpec>>>;
  private states = new Map<ProviderName, { queue: Promise<unknown>; lastCallAt: number; cooldownUntil: number }>();
  /** DB-less quota bookkeeping (unit tests) — checked atomically before work(). */
  private memQuota = new Map<ProviderName, { dayStartMs: number; usedToday: number }>();

  constructor(
    cfg: Config,
    db?: DelphiDb,
    opts: {
      fetchFn?: typeof fetch;
      deepseek?: DeepSeekClient;
      subq?: SubQClient;
      decisions?: GeminiDecisionsClient;
      /** Billing-guard / >2h-pause alerts (wired to Telegram in production). */
      onTelegramAlert?: (msg: string) => void;
      /** Test seam: replace the real timer (default setTimeout). */
      sleep?: (ms: number) => Promise<void>;
      /** Test seam: tune per-provider caps/spacing. */
      specOverrides?: Partial<Record<ProviderName, Partial<ProviderSpec>>>;
    } = {},
  ) {
    this.cfg = cfg;
    this.db = db;
    this.fetchFn = opts.fetchFn ?? fetch;
    this.sleep = opts.sleep ?? sleep;
    this.specOverrides = opts.specOverrides ?? {};
    this.deepseek = opts.deepseek ?? new DeepSeekClient(cfg, db);
    this.subq =
      opts.subq ??
      (cfg.subqApiKey
        ? new SubQClient(cfg, db, {
            fetchFn: this.fetchFn,
            onAlert: opts.onTelegramAlert,
          })
        : undefined);
    this.decisions =
      opts.decisions ??
      (cfg.geminiApiKey
        ? new GeminiDecisionsClient({ apiKey: cfg.geminiApiKey, fetchFn: this.fetchFn })
        : undefined);
  }

  private spec(name: ProviderName): ProviderSpec {
    const base = SPECS.find((x) => x.name === name);
    if (!base) throw new ProviderError(name, "unknown provider");
    return { ...base, ...(this.specOverrides[name] ?? {}) };
  }

  private state(name: ProviderName) {
    let s = this.states.get(name);
    if (!s) {
      s = { queue: Promise.resolve(), lastCallAt: 0, cooldownUntil: 0 };
      this.states.set(name, s);
    }
    return s;
  }

  cooldownUntil(name: ProviderName): number {
    return this.state(name).cooldownUntil;
  }

  private setCooldown(name: ProviderName, untilMs: number): void {
    const s = this.state(name);
    if (untilMs > s.cooldownUntil) s.cooldownUntil = untilMs;
  }

  /** Remaining calls today (provider-day aware); Infinity when uncapped. */
  callsLeftToday(name: ProviderName): number {
    const spec = this.spec(name);
    const start = providerDayStartMs(spec.resetTz);
    const used = this.db?.serviceCountSince(name, new Date(start).toISOString()) ?? 0;
    return spec.dailyCap - used;
  }

  private checkGates(spec: ProviderSpec, estTokens = 0): void {
    const s = this.state(spec.name);
    if (Date.now() < s.cooldownUntil) {
      throw new ProviderCooldownError(spec.name, s.cooldownUntil);
    }
  }

  /**
   * Reserve one call slot for `spec` under the mode-aware quota policy.
   * With a DB this is a single BEGIN IMMEDIATE transaction (atomic check +
   * api_usage INSERT); without one it falls back to an in-memory per-day
   * counter so DB-less unit tests still hard-cap. Returns the reserved
   * api_usage row id (DB path) or undefined — never throws except
   * ProviderDailyCapError.
   */
  private reserveQuota(spec: ProviderSpec, mode: QuotaMode): number | undefined {
    if (spec.name === "deepseek") return undefined; // USD-capped elsewhere
    if (this.db) {
      const res = this.db.tryReserveQuota(spec.name as QuotaProvider, {
        mode,
        specOverride: { maxDailyCap: spec.dailyCap },
      });
      if (!res.allowed) {
        throw new ProviderDailyCapError(spec.name, res.limit, res.reason);
      }
      return res.usageId;
    }
    const start = providerDayStartMs(spec.resetTz);
    const st =
      this.memQuota.get(spec.name) ?? { dayStartMs: start, usedToday: 0 };
    if (st.dayStartMs !== start) {
      st.dayStartMs = start;
      st.usedToday = 0;
    }
    const qspec = {
      ...QUOTA_SPECS[spec.name as QuotaProvider],
      maxDailyCap: spec.dailyCap,
    };
    const budget = computeDailyBudget(qspec, {
      usedToday: st.usedToday,
      usedLifetime: st.usedToday,
      now: new Date(),
    });
    if (
      qspec.lifetimeCap !== undefined &&
      st.usedToday >= qspec.lifetimeCap
    ) {
      throw new ProviderDailyCapError(spec.name, budget.effectiveDailyCap, "lifetime_cap");
    }
    const limit =
      mode === "sniper" ? budget.effectiveDailyCap : budget.backgroundCap;
    if (st.usedToday >= limit) {
      const reason =
        mode === "background" && st.usedToday < budget.effectiveDailyCap
          ? "sniper_reserve"
          : "daily_cap";
      throw new ProviderDailyCapError(spec.name, limit, reason);
    }
    st.usedToday++;
    this.memQuota.set(spec.name, st);
    return undefined;
  }

  /** Serialized per-provider: every call spaced by spec.spacingMs. */
  private enqueue<T>(spec: ProviderSpec, fn: () => Promise<T>): Promise<T> {
    const s = this.state(spec.name);
    const run = s.queue.then(async () => {
      const wait = spec.spacingMs - (Date.now() - s.lastCallAt);
      if (wait > 0) await this.sleep(wait);
      s.lastCallAt = Date.now();
      return fn();
    });
    s.queue = run.catch(() => {});
    return run;
  }

  private retryAfterMs(res: Response, spec: ProviderSpec): number {
    const ra = res.headers.get("retry-after");
    if (ra) {
      const secs = Number(ra);
      if (Number.isFinite(secs)) return secs * 1000;
      const at = Date.parse(ra);
      if (Number.isFinite(at)) return Math.max(0, at - Date.now());
    }
    const resetTok = res.headers.get("x-ratelimit-reset-tokens");
    if (resetTok) {
      const ms = parseResetDuration(resetTok);
      if (ms !== null) return ms;
    }
    const resetReq = res.headers.get("x-ratelimit-reset-requests");
    if (resetReq) {
      const ms = parseResetDuration(resetReq);
      if (ms !== null) return ms;
    }
    // Gemini daily quota exhaustion cools down longer than a rate blip.
    if (spec.name.startsWith("gemini")) return 30 * 60 * 1000;
    return 60_000;
  }

  /**
   * One provider call with rate gates, serialization, <=2 attempts and
   * cooldown bookkeeping. Throws ProviderError / *Cooldown / *DailyCap.
   */
  private async callProvider<T>(
    name: ProviderName,
    work: (attempt: number) => Promise<{ data: T; tokensIn?: number; tokensOut?: number; meta?: string; on429?: (ms: number) => void }>,
    estTokens = 0,
    mode: QuotaMode = "background",
  ): Promise<T> {
    const spec = this.spec(name);
    this.checkGates(spec, estTokens);
    return this.enqueue(spec, async () => {
      this.checkGates(spec, estTokens); // re-check after queue wait
      let lastErr: unknown;
      for (let attempt = 0; attempt < MAX_PROVIDER_ATTEMPTS; attempt++) {
        // Atomic quota reservation BEFORE the HTTP request — the slot is
        // consumed even if the attempt fails (a real call still happened).
        const usageId = this.reserveQuota(spec, mode);
        try {
          const r = await work(attempt);
          if (usageId !== undefined) {
            this.db?.updateApiUsage(usageId, {
              tokensInput: r.tokensIn,
              tokensOutput: r.tokensOut,
              meta: r.meta,
            });
          }
          return r.data;
        } catch (e) {
          lastErr = e;
          if (e instanceof RateLimitSignal) {
            this.setCooldown(spec.name, Date.now() + e.retryInMs);
            throw new ProviderCooldownError(spec.name, Date.now() + e.retryInMs);
          }
          if (
            e instanceof ProviderCooldownError ||
            e instanceof ProviderDailyCapError
          ) {
            throw e;
          }
          if (attempt + 1 < MAX_PROVIDER_ATTEMPTS) {
            await this.sleep(800 * 2 ** attempt);
          }
        }
      }
      throw lastErr instanceof Error ? lastErr : new ProviderError(name, String(lastErr));
    });
  }

  // -------------------------------------------------------------------
  // Raw provider transports (returned text is parsed by callers)
  // -------------------------------------------------------------------

  private async geminiCall<T>(
    specName: "gemini_lite" | "gemini_hard",
    model: string,
    prompt: string,
    meta?: string,
    mode: QuotaMode = "background",
  ): Promise<T> {
    if (!this.cfg.geminiApiKey) throw new ProviderError(specName, "GEMINI_API_KEY not configured");
    const url =
      `https://generativelanguage.googleapis.com/v1beta/models/` +
      `${model}:generateContent?key=${encodeURIComponent(this.cfg.geminiApiKey)}`;
    const cappedPrompt = prompt.slice(0, 8000); // snippets only, ~2k tokens
    return this.callProvider<T>(specName, async () => {
      const res = await this.fetchFn(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [{ parts: [{ text: cappedPrompt }] }],
          generationConfig: { temperature: 0.2, responseMimeType: "application/json" },
        }),
        signal: AbortSignal.timeout(60_000),
      });
      if (res.status === 429 || res.status === 503) {
        const spec = this.spec(specName);
        throw new RateLimitSignal(this.retryAfterMs(res, spec));
      }
      if (!res.ok) {
        throw new ProviderError(specName, `HTTP ${res.status}: ${(await res.text()).slice(0, 160)}`, res.status);
      }
      const json = (await res.json()) as {
        candidates?: { content?: { parts?: { text?: string }[] } }[];
        usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number };
      };
      const text = json.candidates?.[0]?.content?.parts?.map((p) => p.text ?? "").join("") ?? "";
      if (!text.trim()) throw new ProviderError(specName, "empty content");
      let data: T;
      try {
        data = JSON.parse(stripToJson(text)) as T;
      } catch (err) {
        throw new ProviderError(
          specName,
          `JSON parse failed: ${err instanceof Error ? err.message : err}`,
        );
      }
      return {
        data,
        tokensIn: json.usageMetadata?.promptTokenCount ?? 0,
        tokensOut: json.usageMetadata?.candidatesTokenCount ?? 0,
        meta,
      };
    }, 0, mode);
  }

  private async openAiCompatCall<T>(
    name: "groq" | "openrouter",
    url: string,
    apiKey: string | undefined,
    model: string,
    prompt: string,
    meta?: string,
    extraHeaders: Record<string, string> = {},
    mode: QuotaMode = "background",
  ): Promise<T> {
    if (!apiKey) throw new ProviderError(name, `${name.toUpperCase()}_API_KEY not configured`);
    // COST GUARD: OpenRouter models MUST be :free — anything else bills.
    if (name === "openrouter" && !model.endsWith(":free")) {
      throw new ProviderError(name, `COST GUARD: OpenRouter model '${model}' is not :free — refused`);
    }
    const cappedPrompt = prompt.slice(0, 8000); // snippets only, ~2k tokens
    return this.callProvider<T>(
      name,
      async () => {
        const res = await this.fetchFn(url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${apiKey}`,
            ...extraHeaders,
          },
          body: JSON.stringify({
            model,
            messages: [{ role: "user", content: cappedPrompt }],
            temperature: 0.2,
            response_format: { type: "json_object" },
          }),
          signal: AbortSignal.timeout(90_000),
        });
        if (res.status === 429) {
          const spec = this.spec(name);
          throw new RateLimitSignal(this.retryAfterMs(res, spec));
        }
        if (!res.ok) {
          throw new ProviderError(name, `HTTP ${res.status}: ${(await res.text()).slice(0, 160)}`, res.status);
        }
        // Groq dynamic token pacing: respect remaining-tokens headers.
        const remaining = res.headers.get("x-ratelimit-remaining-tokens");
        const resetIn = res.headers.get("x-ratelimit-reset-tokens");
        if (name === "groq" && remaining !== null && Number(remaining) < 1500 && resetIn) {
          const ms = parseResetDuration(resetIn);
          if (ms !== null) this.setCooldown("groq", Date.now() + ms);
        }
        const json = (await res.json()) as {
          choices?: { message?: { content?: string } }[];
          usage?: { prompt_tokens?: number; completion_tokens?: number };
        };
        const text = json.choices?.[0]?.message?.content ?? "";
        let data: T;
        try {
          data = JSON.parse(stripToJson(text)) as T;
        } catch (err) {
          throw new ProviderError(
            name,
            `JSON parse failed: ${err instanceof Error ? err.message : err}`,
          );
        }
        return {
          data,
          tokensIn: json.usage?.prompt_tokens ?? 0,
          tokensOut: json.usage?.completion_tokens ?? 0,
          meta: `${meta ?? name}:${model}`,
        };
      },
      estTokensFor(prompt),
      mode,
    );
  }

  // -------------------------------------------------------------------
  // Chained public API
  // -------------------------------------------------------------------

  // -------------------------------------------------------------------
  // SubQ integration (off | shadow | primary)
  // -------------------------------------------------------------------

  /** "off" when unconfigured, SUBQ_MODE=off, or the billing guard tripped. */
  effectiveSubqMode(): SubQMode {
    if (!this.subq || this.cfg.subqMode === "off") return "off";
    if (this.subq.isBillingDisabled()) return "off";
    return this.cfg.subqMode;
  }

  /** Primary-mode web_search_preview — usable only when not paused/billed. */
  canUseSubqSearch(): boolean {
    return (
      this.effectiveSubqMode() === "primary" &&
      !!this.subq &&
      !this.subq.isPaused()
    );
  }

  subqWebSearch(query: string): Promise<SearchResult[]> {
    if (!this.subq) return Promise.reject(new Error("subq not configured"));
    return this.subq.webSearchPreview(query);
  }

  /** Structural agreement between primary-chain output and SubQ output. */
  private compareShadow<T>(
    task: SubQTask,
    primary: T,
    subq: T,
  ): { agreed: boolean; gatePassed: boolean; currentGatePassed: boolean } {
    const asRec = (v: unknown) => (v ?? {}) as Record<string, unknown>;
    if (task === "fact_check_criteria") {
      const num = (v: unknown) => {
        const n = Number(asRec(v).matches_resolution_criteria);
        return Number.isFinite(n) ? n : null;
      };
      const s = num(subq);
      const p = num(primary);
      const subqGate = s !== null && s >= 0.55;
      const curGate = p !== null && p >= 0.55;
      return { agreed: s !== null && p !== null && subqGate === curGate, gatePassed: subqGate, currentGatePassed: curGate };
    }
    if (task === "query-plan") {
      const hasQueries = (v: unknown) => {
        const r = asRec(v);
        const qs = [...((r.localQueries as unknown[]) ?? []), ...((r.englishQueries as unknown[]) ?? []), ...((r.queries as unknown[]) ?? [])];
        return qs.length > 0;
      };
      const s = hasQueries(subq);
      const p = hasQueries(primary);
      return { agreed: s === p, gatePassed: s, currentGatePassed: p };
    }
    if (task === "note-writer" || task === "rebuild-note") {
      const nonEmpty = (v: unknown) =>
        typeof v === "string"
          ? v.trim().length > 0
          : Object.values(asRec(v)).some((x) => typeof x === "string" && x.trim().length > 0);
      const s = nonEmpty(subq);
      return { agreed: s && nonEmpty(primary), gatePassed: s, currentGatePassed: nonEmpty(primary) };
    }
    // extract (default): both found ≥1 passing candidate, or both empty;
    // when both found, first-candidate direction must match.
    const cands = (v: unknown) => {
      const r = asRec(v);
      const list = (Array.isArray(v) ? v : (r.candidates as unknown[]) ?? []) as {
        passesPreFilter?: boolean;
        direction?: string;
      }[];
      return list.filter((c) => c.passesPreFilter !== false);
    };
    const s = cands(subq);
    const p = cands(primary);
    const subqGate = s.length > 0;
    const curGate = p.length > 0;
    let agreed = subqGate === curGate;
    if (agreed && subqGate && s[0].direction && p[0].direction) {
      agreed = s[0].direction === p[0].direction;
    }
    return { agreed, gatePassed: subqGate, currentGatePassed: curGate };
  }

  /**
   * Shadow mode: fire-and-forget SubQ call on the same (or full) prompt.
   * NEVER awaited — the sweep loop is never blocked; results land in
   * subq_shadow_log for offline agreement analysis.
   */
  private shadowCall<T>(prompt: string, opts: SubQCallOpts, primary: T): void {
    if (!this.subq) return;
    const task = opts.task ?? "extract";
    void this.subq
      .generateJson<T>({
        prompt: opts.fullPrompt ?? prompt,
        task,
        label: opts.label,
      })
      .then((r) => {
        const cmp = this.compareShadow(task, primary, r.data);
        this.db?.recordSubqShadow({
          task,
          marketAddress: opts.marketAddress,
          validJson: true,
          latencyMs: r.latencyMs,
          agreed: cmp.agreed,
          gatePassed: cmp.gatePassed,
          currentGatePassed: cmp.currentGatePassed,
        });
      })
      .catch((e) => {
        this.db?.recordSubqShadow({
          task,
          marketAddress: opts.marketAddress,
          validJson: false,
          latencyMs: 0,
          error: e instanceof Error ? e.message : String(e),
        });
      });
  }

  /** Chain helper: tries each step, moves on ProviderError/cooldown/cap. */
  private async through<T>(
    steps: { provider: ProviderName; model?: string; fn: () => Promise<T> }[],
  ): Promise<{ data: T; provider: ProviderName; model?: string }> {
    let lastErr: unknown;
    for (const s of steps) {
      try {
        const data = await s.fn();
        return { data, provider: s.provider, model: s.model };
      } catch (e) {
        lastErr = e;
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error("all providers failed");
  }

  /**
   * SubQ is a READER ONLY — page reading/extraction ("extract",
   * "query-plan") and web_search_preview. It must never answer a yes/no
   * gate (fact_check_criteria, exact_subject, minimum_value,
   * duplicate_check, presubmit_check) nor write notes.
   */
  private subqReaderTask(task: SubQTask | undefined): task is SubQTask {
    return task === "extract" || task === "query-plan";
  }

  /**
   * Reader/extractor: subq(primary) -> (gemini_hard?) -> gemini_lite -> groq
   * -> openrouter -> (sniper? deepseek). Shadow mode fires a detached SubQ
   * comparison after the normal chain resolves.
   */
  async generateReaderJson<T>(
    prompt: string,
    opts: {
      label?: string;
      hardNonEnglish?: boolean;
      mode?: QuotaMode;
    } & SubQCallOpts = {},
  ): Promise<{ data: T; provider: ProviderName; model?: string }> {
    const mode = opts.mode ?? "background";
    // Defensive: SubQ never runs for non-reader tasks, primary or shadow.
    const subqMode = this.subqReaderTask(opts.task) ? this.effectiveSubqMode() : "off";
    const steps: { provider: ProviderName; model?: string; fn: () => Promise<T> }[] = [];
    if (subqMode === "primary" && this.subq) {
      steps.push({
        provider: "subq",
        model: this.cfg.subqModel,
        fn: () =>
          this.subq!
            .generateJson<T>({
              prompt: opts.fullPrompt ?? prompt,
              task: opts.task ?? "extract",
              label: opts.label,
            })
            .then((r) => r.data),
      });
    }
    if (opts.hardNonEnglish) {
      steps.push({
        provider: "gemini_hard",
        model: this.cfg.geminiHardModel,
        fn: () => this.geminiCall<T>("gemini_hard", this.cfg.geminiHardModel, prompt, opts.label, mode),
      });
    }
    steps.push(
      {
        provider: "gemini_lite",
        model: this.cfg.geminiModel,
        fn: () => this.geminiCall<T>("gemini_lite", this.cfg.geminiModel, prompt, opts.label, mode),
      },
      {
        provider: "groq",
        model: this.cfg.groqModel,
        fn: () =>
          this.groqJson<T>(prompt, opts.label, mode),
      },
      {
        provider: "openrouter",
        model: OPENROUTER_FREE_MODELS[0],
        fn: () =>
          this.openAiCompatCall<T>(
            "openrouter",
            "https://openrouter.ai/api/v1/chat/completions",
            this.cfg.openrouterApiKey,
            OPENROUTER_FREE_MODELS[0],
            prompt,
            opts.label,
            {},
            mode,
          ),
      },
    );
    // DeepSeek is paid — NEVER a background reader. Only express sniper
    // passes may dip into it as the last-resort step under the USD cap.
    if (mode === "sniper") {
      steps.push({
        provider: "deepseek",
        model: this.cfg.deepseekModel,
        fn: () =>
          this.deepseek
            .generateJson<T>({ prompt, thinking: "disabled", label: opts.label })
            .then((r) => r.data),
      });
    }
    const result = await this.through(steps);
    // Shadow: detached comparison call AFTER the primary chain resolved —
    // never awaited, never blocks the sweep loop.
    if (subqMode === "shadow") this.shadowCall(prompt, opts, result.data);
    return result;
  }

  /** Groq with model fallback qwen3.8-27b -> gpt-oss-20b on rate limit. */
  private async groqJson<T>(prompt: string, label?: string, mode: QuotaMode = "background"): Promise<T> {
    try {
      return await this.openAiCompatCall<T>(
        "groq",
        "https://api.groq.com/openai/v1/chat/completions",
        this.cfg.groqApiKey,
        this.cfg.groqModel,
        prompt,
        label,
        {},
        mode,
      );
    } catch (e) {
      if (e instanceof ProviderCooldownError || e instanceof ProviderError) {
        return await this.openAiCompatCall<T>(
          "groq",
          "https://api.groq.com/openai/v1/chat/completions",
          this.cfg.groqApiKey,
          GROQ_FALLBACK_MODEL,
          prompt,
          label,
          {},
          mode,
        );
      }
      throw e;
    }
  }

  /**
   * Note writer: DeepSeek first (thinking disabled); on a budget-cap
   * DeepSeekBudgetError or any DeepSeek failure it falls back cleanly to
   * the free reader chain so note writing NEVER stalls at the $2.00 cap.
   */
  /**
   * Yes/no GATE checks (exact-subject, minimum-value, duplicate/novelty,
   * criteria match) — STRICTLY gemini_lite -> groq -> openrouter.
   * NEVER SubQ, NEVER DeepSeek: gates must stay deterministic-grade and
   * free, independent of the reader/extractor chain.
   */
  async generateGateJson<T>(
    prompt: string,
    opts: { label?: string; mode?: QuotaMode } = {},
  ): Promise<{ data: T; provider: ProviderName; model?: string }> {
    const mode = opts.mode ?? "background";
    const steps: { provider: ProviderName; model?: string; fn: () => Promise<T> }[] = [
      {
        provider: "gemini_lite",
        model: this.cfg.geminiModel,
        fn: () => this.geminiCall<T>("gemini_lite", this.cfg.geminiModel, prompt, opts.label, mode),
      },
      {
        provider: "groq",
        model: this.cfg.groqModel,
        fn: () => this.groqJson<T>(prompt, opts.label, mode),
      },
      {
        provider: "openrouter",
        model: OPENROUTER_FREE_MODELS[0],
        fn: () =>
          this.openAiCompatCall<T>(
            "openrouter",
            "https://openrouter.ai/api/v1/chat/completions",
            this.cfg.openrouterApiKey,
            OPENROUTER_FREE_MODELS[0],
            prompt,
            opts.label,
            {},
            mode,
          ),
      },
    ];
    return this.through(steps);
  }

  async writeNoteJson<T>(
    prompt: string,
    label?: string,
    opts: { mode?: QuotaMode } & SubQCallOpts = {},
  ): Promise<{ data: T; provider: ProviderName; model?: string }> {
    // SubQ is reader-only — note writing returns to the classic chain.
    try {
      const r = await this.deepseek.generateJson<T>({
        prompt,
        thinking: "disabled",
        label,
      });
      return { data: r.data, provider: "deepseek" };
    } catch (e) {
      if (!(e instanceof DeepSeekBudgetError)) {
        // Non-budget DeepSeek failure (no key, HTTP error, bad JSON) — the
        // free chain below still produces a note either way.
      }
    }
    const mode = opts.mode ?? "background";
    const steps: { provider: ProviderName; model?: string; fn: () => Promise<T> }[] = [
      {
        provider: "gemini_lite",
        model: this.cfg.geminiModel,
        fn: () => this.geminiCall<T>("gemini_lite", this.cfg.geminiModel, prompt, label, mode),
      },
      {
        provider: "groq",
        model: this.cfg.groqModel,
        fn: () => this.groqJson<T>(prompt, label, mode),
      },
      {
        provider: "openrouter",
        model: OPENROUTER_FREE_MODELS[0],
        fn: () =>
          this.openAiCompatCall<T>(
            "openrouter",
            "https://openrouter.ai/api/v1/chat/completions",
            this.cfg.openrouterApiKey,
            OPENROUTER_FREE_MODELS[0],
            prompt,
            label,
            {},
            mode,
          ),
      },
    ];
    return this.through(steps);
  }

  /** Primary scorer: DeepSeek only (thinking enabled). */
  async scorePrimaryJson<T>(prompt: string, label?: string): Promise<{ data: T; provider: "deepseek" }> {
    const r = await this.deepseek.generateJson<T>({
      prompt,
      thinking: "enabled",
      label,
    });
    return { data: r.data, provider: "deepseek" };
  }

  /**
   * Gemini Decisions transport — one rate-limited batched call against
   * the gemini-decision-1 endpoint. 429 -> RateLimitSignal -> cooldown.
   */
  private async decisionsCall(
    input: string,
    questions: Record<string, DecisionQuestion>,
    mode: QuotaMode = "background",
  ): Promise<DecideQuestionsResult> {
    if (!this.decisions) {
      throw new ProviderError("gemini_decisions", "GEMINI_API_KEY not configured");
    }
    return this.callProvider<DecideQuestionsResult>("gemini_decisions", async () => {
      try {
        const r = await this.decisions!.decideQuestions(input, questions);
        return {
          data: r,
          tokensIn: r.usage?.total_input_tokens ?? 0,
          tokensOut: r.usage?.total_output_tokens ?? 0,
          meta: `decisions x${Object.keys(questions).length}`,
        };
      } catch (e) {
        if (e instanceof GeminiDecisionsError && (e.status === 429 || e.status === 503)) {
          throw new RateLimitSignal(e.retryAfterMs ?? 60_000);
        }
        throw e;
      }
    }, 0, mode);
  }

  /**
   * Hard novelty pre-check + resolution-criteria relevance — ONE batched
   * Decisions call (5 isolated noul questions) with the deterministic
   * drop rule applied. Null when Decisions is unavailable.
   */
  async decisionsPreCheck(
    input: string,
    opts: { isOfficialDomain?: boolean; hasOwnSubmissions?: boolean; mode?: QuotaMode } = {},
  ): Promise<PreCheckAnswer | null> {
    try {
      const { answers } = await this.decisionsCall(input, buildPreCheckQuestions(), opts.mode ?? "background");
      // If the API degraded into non-noul shapes, treating them as 0.5s
      // would silently drop every candidate — instead report unavailable
      // (fail-open, non-blocking) below 4/5 valid answers.
      const valid = Object.values(answers).filter(
        (a) => a?.type === "noul" && typeof a.noul === "number",
      ).length;
      if (valid < 4) return null;
      return evaluatePreCheck(answers, opts);
    } catch {
      return null;
    }
  }

  /** Calibrated rubric second opinion via gemini-decision-1. */
  private async decisionsSecondOpinion(
    input: string,
    oddsYes: number,
    mode: QuotaMode = "background",
  ): Promise<ScoreCandidate> {
    const { answers } = await this.decisionsCall(input, buildSecondOpinionQuestions(), mode);
    return answersToScoreCandidate(answers, oddsYes);
  }

  /**
   * Second-opinion scorer — NEVER DeepSeek:
   * gemini_decisions -> groq -> gemini_lite -> openrouter.
   * Returns which provider/model produced the score.
   */
  async scoreSecondOpinionJson<T = ScoreCandidate>(
    prompt: string,
    label?: string,
    opts: { oddsYes?: number; mode?: QuotaMode } = {},
  ): Promise<{ data: T; provider: ProviderName; model: string }> {
    const mode = opts.mode ?? "background";
    const steps: { provider: ProviderName; model?: string; fn: () => Promise<T> }[] = [
      {
        provider: "gemini_decisions",
        model: DECISIONS_MODEL,
        fn: () =>
          this.decisionsSecondOpinion(prompt, opts.oddsYes ?? 0.5, mode) as Promise<T>,
      },
      {
        provider: "groq",
        model: this.cfg.groqModel,
        fn: () => this.groqJson<T>(prompt, label, mode),
      },
      {
        provider: "gemini_lite",
        model: this.cfg.geminiModel,
        fn: () => this.geminiCall<T>("gemini_lite", this.cfg.geminiModel, prompt, label, mode),
      },
      {
        provider: "openrouter",
        model: OPENROUTER_FREE_MODELS[0],
        fn: () =>
          this.openAiCompatCall<T>(
            "openrouter",
            "https://openrouter.ai/api/v1/chat/completions",
            this.cfg.openrouterApiKey,
            OPENROUTER_FREE_MODELS[0],
            prompt,
            label,
            {},
            mode,
          ),
      },
    ];
    const r = await this.through<T>(steps);
    return { data: r.data, provider: r.provider, model: r.model ?? "?" };
  }

  /**
   * Gemini Grounding with Google Search — returns grounded web URIs.
   * On 429 the provider cools down; callers fall back to Serper/Tavily.
   */
  async groundingSearch(
    query: string,
    opts: { mode?: QuotaMode } = {},
  ): Promise<{ chunks: { title: string; uri: string }[]; provider: "gemini_grounding" }> {
    if (!this.cfg.geminiApiKey) {
      throw new ProviderError("gemini_grounding", "GEMINI_API_KEY not configured");
    }
    const url =
      `https://generativelanguage.googleapis.com/v1beta/models/` +
      `${this.cfg.geminiModel}:generateContent?key=${encodeURIComponent(this.cfg.geminiApiKey)}`;
    const chunks = await this.callProvider<{ title: string; uri: string }[]>(
      "gemini_grounding",
      async () => {
        const res = await this.fetchFn(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            contents: [{ parts: [{ text: query }] }],
            tools: [{ google_search: {} }],
            generationConfig: { temperature: 0.2 },
          }),
          signal: AbortSignal.timeout(60_000),
        });
        if (res.status === 429 || res.status === 503) {
          const spec = this.spec("gemini_grounding");
          throw new RateLimitSignal(this.retryAfterMs(res, spec));
        }
        if (!res.ok) {
          throw new ProviderError(
            "gemini_grounding",
            `HTTP ${res.status}: ${(await res.text()).slice(0, 160)}`,
            res.status,
          );
        }
        const json = (await res.json()) as {
          candidates?: {
            groundingMetadata?: {
              groundingChunks?: { web?: { uri?: string; title?: string } }[];
            };
          }[];
        };
        const found =
          json.candidates?.[0]?.groundingMetadata?.groundingChunks
            ?.map((c) => ({ title: c.web?.title ?? "", uri: c.web?.uri ?? "" }))
            .filter((c) => c.uri) ?? [];
        return { data: found, meta: query.slice(0, 120) };
      },
      0,
      opts.mode ?? "background",
    );
    return { chunks, provider: "gemini_grounding" };
  }

  deepseekSpendUsd(): number {
    return this.db?.deepseekSpendUsd() ?? 0;
  }

  deepseekCapUsd(): number {
    return DEEPSEEK_HARD_CAP_USD;
  }

  /**
   * Providers at >=80% of their daily cap — fired once/day each so the
   * scheduler can Telegram Daniel instead of hard-stopping the miner.
   */
  dailyCapAlerts(): { name: ProviderName; usedPct: number }[] {
    const out: { name: ProviderName; usedPct: number }[] = [];
    for (const spec of SPECS) {
      if (!Number.isFinite(spec.dailyCap)) continue;
      const left = this.callsLeftToday(spec.name);
      if (!Number.isFinite(left)) continue;
      const usedPct = (spec.dailyCap - Math.max(0, left)) / spec.dailyCap;
      if (usedPct >= 0.8) out.push({ name: spec.name, usedPct });
    }
    return out;
  }
}

class RateLimitSignal extends Error {
  constructor(public retryInMs: number) {
    super("rate limited");
    this.name = "RateLimitSignal";
  }
}

function estTokensFor(prompt: string): number {
  return Math.ceil(prompt.length / 3) + 900; // prompt tokens + headroom for output
}
