import type { Config } from "../config/env.js";
import type { DelphiDb } from "../db/sqlite.js";
import { DEEPSEEK_HARD_CAP_USD } from "../config/scoring.js";
import { stripToJson } from "./gemini.js";
import { DeepSeekClient, DeepSeekBudgetError } from "./deepseek.js";
import { SubQClient, type SubQMode, type SubQTask } from "./subq.js";
import type { SearchResult } from "../sources/search.js";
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
  | "gemini_grounding"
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

/**
 * Thrown by checkGateJson when BOTH checkers (gemini_lite and deepseek)
 * are unavailable — capped, cooling down, or unconfigured. Callers must
 * never submit on this; queue the note until the next Gemini reset.
 */
export class CheckerUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CheckerUnavailableError";
  }
}

/**
 * Next Gemini daily-quota reset: 00:00 America/Los_Angeles (= 09:00 WAT
 * in PST). Iterates a few times so DST transitions still land on a true
 * local midnight.
 */
export function nextGeminiResetMs(nowMs = Date.now()): number {
  const TZ = "America/Los_Angeles";
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: TZ,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  const wallMs = (ms: number): number => {
    const p = Object.fromEntries(
      fmt.formatToParts(new Date(ms)).map((x) => [x.type, x.value]),
    );
    return Date.UTC(
      Number(p.year),
      Number(p.month) - 1,
      Number(p.day),
      Number(p.hour),
      Number(p.minute),
      Number(p.second),
    );
  };
  const DAY = 86_400_000;
  const nextMidnight = Math.floor(wallMs(nowMs) / DAY) * DAY + DAY;
  let candidate = nowMs + (nextMidnight - wallMs(nowMs));
  for (let i = 0; i < 4; i++) {
    candidate += nextMidnight - wallMs(candidate);
  }
  return candidate;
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
    { name: "gemini_grounding", spacingMs: 5100 },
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

/** Single-attempt checker timeout — a hung/failed Gemini falls through to
 *  DeepSeek in the SAME request instead of burning a retry sleep. */
export const CHECKER_GEMINI_TIMEOUT_MS = 8_000;
/** SubQ→Groq hedge delay on breaking Tier-1 writes. */
export const HEDGE_DELAY_MS = 10_000;
/** Groq hedge is skipped entirely once today's Groq usage reaches 900. */
export const GROQ_HEDGE_MAX_USED_TODAY = 900;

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
    // Gemini 429 far below the daily cap is a transient rate blip — back
    // off 2 minutes, not until tomorrow's 08:00Z reset. Near/at the cap,
    // cool down 30 minutes.
    if (spec.name.startsWith("gemini")) {
      return this.callsLeftToday(spec.name) > Math.floor(spec.dailyCap * 0.1)
        ? 2 * 60 * 1000
        : 30 * 60 * 1000;
    }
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
    timeoutMs?: number,
    maxAttempts?: number,
  ): Promise<T> {
    const spec = this.spec(name);
    const attempts = maxAttempts ?? MAX_PROVIDER_ATTEMPTS;
    this.checkGates(spec, estTokens);
    return this.enqueue(spec, async () => {
      this.checkGates(spec, estTokens); // re-check after queue wait
      let lastErr: unknown;
      for (let attempt = 0; attempt < attempts; attempt++) {
        // Atomic quota reservation BEFORE the HTTP request — the slot is
        // consumed even if the attempt fails (a real call still happened).
        const usageId = this.reserveQuota(spec, mode);
        try {
          const workP = work(attempt);
          const r = timeoutMs
            ? await Promise.race([
                workP,
                new Promise<never>((_, rej) =>
                  setTimeout(
                    () =>
                      rej(
                        new ProviderError(
                          spec.name,
                          `timeout after ${timeoutMs}ms`,
                        ),
                      ),
                    timeoutMs,
                  ).unref?.(),
                ),
              ])
            : await workP;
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
          if (attempt + 1 < attempts) {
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
    model: string,
    prompt: string,
    meta?: string,
    mode: QuotaMode = "background",
    timeoutMs?: number,
    maxAttempts?: number,
  ): Promise<T> {
    const specName = "gemini_lite";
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
        signal: AbortSignal.timeout(timeoutMs ?? 60_000),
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
    }, 0, mode, timeoutMs, maxAttempts);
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
    signal?: AbortSignal,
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
          signal: signal
            ? AbortSignal.any([AbortSignal.timeout(90_000), signal])
            : AbortSignal.timeout(90_000),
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

  /** Groq with model fallback qwen3.8-27b -> gpt-oss-20b on rate limit. */
  private async groqJson<T>(prompt: string, label?: string, mode: QuotaMode = "background", signal?: AbortSignal): Promise<T> {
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
        signal,
      );
    } catch (e) {
      if (!signal?.aborted && (e instanceof ProviderCooldownError || e instanceof ProviderError)) {
        return await this.openAiCompatCall<T>(
          "groq",
          "https://api.groq.com/openai/v1/chat/completions",
          this.cfg.groqApiKey,
          GROQ_FALLBACK_MODEL,
          prompt,
          label,
          {},
          mode,
          signal,
        );
      }
      throw e;
    }
  }

  /**
   * WRITING chain — used for query-plan / extract / note-writer /
   * rebuild-note. Exact order:
   *   subq (primary mode only) > groq > openrouter > deepseek (deepseek-flash).
   * Gemini is NEVER a writer — 100% of its free quota is reserved for
   * checking. Shadow mode still fires a detached SubQ comparison.
   */
  async writeJson<T>(
    prompt: string,
    opts: { label?: string; mode?: QuotaMode } & SubQCallOpts = {},
  ): Promise<{ data: T; provider: ProviderName; model?: string }> {
    const mode = opts.mode ?? "background";
    const subqMode = this.effectiveSubqMode();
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
    steps.push(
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
      {
        // Paid last resort — reached ONLY when subq/groq/openrouter all fail.
        provider: "deepseek",
        model: this.cfg.deepseekModel,
        fn: () =>
          this.deepseek
            .generateJson<T>({ prompt, thinking: "disabled", label: opts.label })
            .then((r) => r.data),
      },
    );
    const result = await this.through(steps);
    if (subqMode === "shadow") this.shadowCall(prompt, opts, result.data);
    return result;
  }

  /** Groq calls used today (DB api_usage, or memQuota when DB-less). */
  groqUsedToday(): number {
    if (this.db) return DAILY_CAPS.groq - this.callsLeftToday("groq");
    const start = providerDayStartMs(this.spec("groq").resetTz);
    const st = this.memQuota.get("groq");
    return st && st.dayStartMs === start ? st.usedToday : 0;
  }

  /**
   * HEDGED writing chain — SubQ fires immediately; Groq launches in
   * parallel after `hedgeDelayMs` (or instantly when SubQ rejects early)
   * while today's Groq usage stays under GROQ_HEDGE_MAX_USED_TODAY.
   * First valid JSON wins; the loser's AbortController fires immediately.
   * Both failing falls back to openrouter > deepseek (standard chain).
   */
  async writeHedgedJson<T>(
    prompt: string,
    opts: {
      label?: string;
      mode?: QuotaMode;
      hedgeDelayMs?: number;
      allowGroqHedge?: boolean;
      validate?: (data: T) => boolean;
    } & SubQCallOpts = {},
  ): Promise<{
    data: T;
    provider: ProviderName;
    model?: string;
    fastPath: "hedged_subq" | "hedged_groq" | "standard";
  }> {
    const mode = opts.mode ?? "background";
    if (this.effectiveSubqMode() !== "primary" || !this.subq) {
      const r = await this.writeJson<T>(prompt, opts);
      return { ...r, fastPath: "standard" };
    }
    const subqAc = new AbortController();
    const groqAc = new AbortController();
    const validate = opts.validate ?? (() => true);
    const groqEligible = () =>
      this.groqUsedToday() < GROQ_HEDGE_MAX_USED_TODAY;

    type RacerResult = { data: T; provider: ProviderName; model?: string };
    let settled = false;
    let pending = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let groqStarted = false;
    const winner = new Promise<RacerResult>((resolve, reject) => {
      const onSuccess = (r: RacerResult) => {
        if (settled) return;
        if (!validate(r.data)) return void onFail(r.provider);
        settled = true;
        if (timer) clearTimeout(timer);
        if (r.provider === "subq") groqAc.abort();
        else subqAc.abort();
        resolve(r);
      };
      const onFail = (provider: ProviderName) => {
        pending--;
        // SubQ died before the hedge fired — launch Groq immediately
        // instead of waiting out the remaining delay.
        if (
          provider === "subq" &&
          !groqStarted &&
          !settled &&
          groqEligible()
        ) {
          if (timer) clearTimeout(timer);
          startGroq();
        }
        if (pending <= 0 && !settled) {
          settled = true;
          if (timer) clearTimeout(timer);
          reject(new ProviderError("subq", "hedged writers failed"));
        }
      };
      const startGroq = () => {
        if (groqStarted || settled || !groqEligible()) return;
        groqStarted = true;
        pending++;
        this.groqJson<T>(prompt, opts.label, mode, groqAc.signal)
          .then((data) =>
            onSuccess({
              data,
              provider: "groq",
              model: this.cfg.groqModel,
            }),
          )
          .catch(() => onFail("groq"));
      };
      this.subq!.generateJson<T>({
        prompt: opts.fullPrompt ?? prompt,
        task: opts.task ?? "extract",
        label: opts.label,
        signal: subqAc.signal,
      })
        .then((r) =>
          onSuccess({
            data: r.data,
            provider: "subq",
            model: this.cfg.subqModel,
          }),
        )
        .catch(() => onFail("subq"));
      pending++;
      if (opts.allowGroqHedge !== false) {
        timer = setTimeout(startGroq, opts.hedgeDelayMs ?? HEDGE_DELAY_MS);
        timer.unref?.();
      }
    });
    try {
      const r = await winner;
      return {
        ...r,
        fastPath: r.provider === "subq" ? "hedged_subq" : "hedged_groq",
      };
    } catch {
      // Both hedged writers failed — straight to the tail of the standard
      // chain (subq + groq already spent their attempts above).
      const steps: {
        provider: ProviderName;
        model?: string;
        fn: () => Promise<T>;
      }[] = [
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
        {
          provider: "deepseek",
          model: this.cfg.deepseekModel,
          fn: () =>
            this.deepseek
              .generateJson<T>({
                prompt,
                thinking: "disabled",
                label: opts.label,
              })
              .then((r) => r.data),
        },
      ];
      const r = await this.through(steps);
      return { ...r, fastPath: "standard" };
    }
  }

  /**
   * FREE-ONLY writing chain — used for search-query planning, which must
   * never spend paid DeepSeek quota. Exact order:
   *   subq (primary mode only) > groq > openrouter > THROW.
   * When every free provider is unavailable this throws the last provider
   * error so the caller falls back to the deterministic keyword plan.
   */
  async writeFreeJson<T>(
    prompt: string,
    opts: { label?: string; mode?: QuotaMode } & SubQCallOpts = {},
  ): Promise<{ data: T; provider: ProviderName; model?: string }> {
    const mode = opts.mode ?? "background";
    const subqMode = this.effectiveSubqMode();
    const steps: { provider: ProviderName; model?: string; fn: () => Promise<T> }[] = [];
    if (subqMode === "primary" && this.subq) {
      steps.push({
        provider: "subq",
        model: this.cfg.subqModel,
        fn: () =>
          this.subq!
            .generateJson<T>({
              prompt: opts.fullPrompt ?? prompt,
              task: opts.task ?? "query-plan",
              label: opts.label,
            })
            .then((r) => r.data),
      });
    }
    steps.push(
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
      // NO deepseek step — query planning is free-only by contract.
    );
    const result = await this.through(steps);
    if (subqMode === "shadow") this.shadowCall(prompt, opts, result.data);
    return result;
  }

  /**
   * CHECKING chain — every gate/approval routes through here as ONE
   * consolidated call per note (built in factChecks.ts).
   * Exact order: gemini_lite (gemini-3.5-flash-lite) > deepseek
   * (deepseek-flash). NEVER groq / openrouter / subq. When both are
   * unavailable this throws CheckerUnavailableError so callers can defer
   * to the next Gemini daily reset (00:00 America/Los_Angeles).
   */
  async checkGateJson<T>(
    prompt: string,
    opts: {
      label?: string;
      mode?: QuotaMode;
      /**
       * Pin the check to ONE provider (pre-submit rebuilds re-check with
       * the SAME checker that passed — NEVER a second model fallback).
       */
      onlyProvider?: "gemini_lite" | "deepseek";
    } = {},
  ): Promise<{ data: T; provider: ProviderName; model?: string }> {
    const mode = opts.mode ?? "background";
    const all: { provider: ProviderName; model?: string; fn: () => Promise<T> }[] = [
      {
        provider: "gemini_lite",
        model: this.cfg.geminiModel,
        fn: () =>
          this.geminiCall<T>(
            this.cfg.geminiModel,
            prompt,
            opts.label,
            mode,
            CHECKER_GEMINI_TIMEOUT_MS,
            1,
          ),
      },
      {
        provider: "deepseek",
        model: this.cfg.deepseekModel,
        fn: () =>
          this.deepseek
            .generateJson<T>({ prompt, thinking: "disabled", label: opts.label })
            .then((r) => r.data),
      },
    ];
    const steps = opts.onlyProvider
      ? all.filter((s) => s.provider === opts.onlyProvider)
      : all;
    try {
      return await this.through(steps);
    } catch (e) {
      throw new CheckerUnavailableError(
        e instanceof Error ? e.message : String(e),
      );
    }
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
