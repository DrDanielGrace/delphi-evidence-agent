import type { Config } from "../config/env.js";
import type { DelphiDb } from "../db/sqlite.js";
import { GEMINI_RPM_CAP } from "../config/scoring.js";

const MIN_SPACING_MS = 4100; // <= 15 RPM
const MAX_RETRIES = 3;

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** Strips markdown code fences / surrounding prose to isolate a JSON payload. */
export function stripToJson(text: string): string {
  let t = text.trim();
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(t);
  if (fence) t = fence[1].trim();
  const firstBrace = t.search(/[{[]/);
  if (firstBrace > 0) t = t.slice(firstBrace);
  return t;
}

export class GeminiClient {
  private cfg: Config;
  private db?: DelphiDb;
  private queue: Promise<unknown> = Promise.resolve();
  private lastCallAt = 0;
  private fetchFn: typeof fetch;

  constructor(cfg: Config, db?: DelphiDb, fetchFn?: typeof fetch) {
    this.cfg = cfg;
    this.db = db;
    this.fetchFn = fetchFn ?? fetch;
  }

  /** Sequential rate-limiter: every call is spaced by at least MIN_SPACING_MS. */
  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(async () => {
      const wait = MIN_SPACING_MS - (Date.now() - this.lastCallAt);
      if (wait > 0) await sleep(wait);
      this.lastCallAt = Date.now();
      return fn();
    });
    this.queue = run.catch(() => {});
    return run;
  }

  async generateJson<T = unknown>(prompt: string, label = "gemini"): Promise<T> {
    if (!this.cfg.geminiApiKey) throw new Error("GEMINI_API_KEY not configured");
    void GEMINI_RPM_CAP;
    return this.enqueue(() => this.callWithRetry<T>(prompt, label));
  }

  private async callWithRetry<T>(prompt: string, label: string): Promise<T> {
    const url =
      `https://generativelanguage.googleapis.com/v1beta/models/` +
      `${this.cfg.geminiModel}:generateContent?key=${encodeURIComponent(this.cfg.geminiApiKey!)}`;
    const body = JSON.stringify({
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: { temperature: 0.2 },
    });

    let lastErr: unknown;
    for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
      if (attempt > 0) await sleep(1000 * 2 ** attempt);
      // Hard cap: a direct GeminiClient must not bypass gemini_lite quota —
      // reserve the slot atomically BEFORE the HTTP request when a db is
      // wired in, and update that reserved row after the call.
      const reservation = this.db?.tryReserveQuota("gemini_lite", {
        meta: label,
      });
      if (reservation && !reservation.allowed) {
        throw new Error(
          `Gemini daily cap reached (${reservation.limit} calls) — ${(reservation.reason ?? "daily_cap").replaceAll("_", " ")}`,
        );
      }
      const res = await this.fetchFn(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
        signal: AbortSignal.timeout(60_000),
      });
      if (res.status === 429 || res.status === 503) {
        lastErr = new Error(`Gemini HTTP ${res.status}`);
        continue;
      }
      if (!res.ok) {
        throw new Error(`Gemini HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
      }
      const json = (await res.json()) as {
        candidates?: { content?: { parts?: { text?: string }[] } }[];
        usageMetadata?: {
          promptTokenCount?: number;
          candidatesTokenCount?: number;
        };
      };
      const u = json.usageMetadata;
      if (this.db && reservation?.usageId !== undefined) {
        this.db.updateApiUsage(reservation.usageId, {
          tokensInput: u?.promptTokenCount ?? 0,
          tokensOutput: u?.candidatesTokenCount ?? 0,
        });
      }
      const text =
        json.candidates?.[0]?.content?.parts?.map((p) => p.text ?? "").join("") ?? "";
      if (!text.trim()) throw new Error("Gemini returned empty content");
      try {
        return JSON.parse(stripToJson(text)) as T;
      } catch (err) {
        // Malformed model output (unescaped quote, truncation) — retry once
        // with a fresh sample rather than failing the whole pipeline step.
        lastErr = new Error(
          `Gemini JSON parse failed: ${err instanceof Error ? err.message : err}; body head: ${text.slice(0, 160)}`,
        );
        continue;
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
  }
}
