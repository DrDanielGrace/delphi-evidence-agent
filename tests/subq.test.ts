import { describe, it, expect, vi, afterEach } from "vitest";
import { SubQClient, SubQBillingError, SUBQ_MAX_CONCURRENT } from "../src/llm/subq.js";
import { DeepSeekClient } from "../src/llm/deepseek.js";
import { ProviderRouter } from "../src/llm/providerRouter.js";
import { DelphiDb } from "../src/db/sqlite.js";
import { searchWeb } from "../src/sources/search.js";
import { buildExtractAndNoveltyPrompt, MAX_PROMPT_CHARS } from "../src/config/prompts.js";
import { makeMarket } from "./helpers.js";
import type { Config } from "../src/config/env.js";

function testCfg(overrides: Partial<Config> = {}): Config {
  return {
    delphiApiUrl: "https://delphi.test",
    delphiApiAccessKey: "k",
    delphiWallet: "0x" + "b".repeat(40),
    competitionSiteUrl: "https://c.test",
    geminiApiKey: "gk",
    geminiModel: "g",
    deepseekApiKey: "dk",
    deepseekModel: "d",
    subqApiKey: "sk",
    subqMode: "off",
    subqModel: "subq-savant-latest",
    agentId: "t",
    agentDisplayName: "t",
    agentHarness: "t",
    agentModel: "t",
    dryRun: true,
    dataDir: "./data",
    artifactsDir: "./artifacts",
    concordiumNetwork: "testnet",
    concordiumMcpUrl: "x",
    concordiumAgentUri: "x",
    concordiumX402PriceMicroCcd: "1",
    concordiumWalletProxyUrl: "x",
    ...overrides,
  };
}

function res(body: unknown, status = 200): Response {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    text: async () => text,
    json: async () => JSON.parse(text),
  } as unknown as Response;
}

/** OpenAI-compatible chat.completions success envelope. */
function chatOk(payload: unknown, extra: Record<string, unknown> = {}) {
  return res({
    choices: [
      {
        message: { content: typeof payload === "string" ? payload : JSON.stringify(payload) },
        finish_reason: "stop",
      },
    ],
    usage: { prompt_tokens: 10, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 0 } },
    ...extra,
  });
}

function geminiOk(payload: unknown) {
  return res({
    candidates: [{ content: { parts: [{ text: JSON.stringify(payload) }] } }],
    usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 },
  });
}

const EXTRACT_JSON = {
  candidates: [
    {
      claim: "Fact A",
      dateUtc: "2026-01-01",
      direction: "yes",
      sourceUrl: "https://x.gov/a",
      sourceTitle: "T",
      publisher: "P",
      passesPreFilter: true,
      mathSummary: "",
    },
  ],
};

/** Router with a URL-dispatching mock fetch; returns the call log. */
function makeRouter(
  cfg: Config,
  db: DelphiDb,
  route: (url: string, body: Record<string, unknown>, raw: RequestInit) => Promise<Response> | Response,
  extra: { onTelegramAlert?: (m: string) => void } = {},
) {
  const calls: { url: string; body: Record<string, unknown> }[] = [];
  const fetchFn = (async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    let body: Record<string, unknown> = {};
    try {
      body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    } catch {
      /* non-JSON body */
    }
    calls.push({ url, body });
    return route(url, body, init ?? {});
  }) as typeof fetch;
  const router = new ProviderRouter(cfg, db, {
    fetchFn,
    deepseek: new DeepSeekClient(cfg, db, { fetchFn }), // share the mock
    sleep: async () => {},
    ...extra,
  });
  return { router, calls };
}

const subqCalls = (calls: { url: string; body: Record<string, unknown> }[]) => calls.filter((c) => c.url.includes("api.subq.ai"));

const flush = async (ms = 30) => new Promise((r) => setTimeout(r, ms));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("subq", () => {
  it("mode=off never calls SubQ", async () => {
    const db = new DelphiDb(":memory:");
    const { router, calls } = makeRouter(testCfg({ subqMode: "off" }), db, (url) => {
      if (url.includes("generativelanguage")) return geminiOk(EXTRACT_JSON);
      return chatOk(EXTRACT_JSON);
    });
    const r = await router.writeJson<typeof EXTRACT_JSON>("prompt", {
      label: "extract",
      task: "extract",
    });
    expect(r.provider).toBe("deepseek");
    expect(r.data.candidates).toHaveLength(1);
    expect(subqCalls(calls)).toHaveLength(0);
  });

  it("mode=shadow returns primary output without waiting for slow SubQ, then logs", async () => {
    const db = new DelphiDb(":memory:");
    let releaseSubq!: (r: Response) => void;
    const subqGate = new Promise<Response>((r) => (releaseSubq = r));
    const { router, calls } = makeRouter(testCfg({ subqMode: "shadow" }), db, (url) => {
      if (url.includes("api.subq.ai")) return subqGate; // hangs until released
      if (url.includes("generativelanguage")) return geminiOk(EXTRACT_JSON);
      return chatOk(EXTRACT_JSON);
    });
    const t0 = Date.now();
    const r = await router.writeJson<typeof EXTRACT_JSON>("prompt", {
      label: "extract",
      task: "extract",
      marketAddress: "0xabc",
    });
    // SubQ still in-flight (unreleased) — primary result must come back fast.
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(r.provider).toBe("deepseek");
    expect(subqCalls(calls)).toHaveLength(1); // fired, not awaited
    releaseSubq(chatOk(EXTRACT_JSON));
    await vi.waitFor(() => {
      expect(db.subqShadowSummary().total).toBe(1);
    });
    const raw = (db as unknown as { db: import("better-sqlite3").Database }).db;
    const row = raw
      .prepare("SELECT * FROM subq_shadow_log LIMIT 1")
      .get() as Record<string, unknown>;
    expect(row.valid_json).toBe(1);
    expect(row.agreed).toBe(1);
    expect(row.gate_passed).toBe(1);
    expect(row.current_gate_passed).toBe(1);
    expect(row.market_address).toBe("0xabc");
    expect(row.task).toBe("extract");
    expect(row.latency_ms).toBeGreaterThanOrEqual(0);
    const s = db.subqShadowSummary();
    expect(s.validJsonPct).toBe(100);
    expect(s.agreementPct).toBe(100);
  });

  it("mode=primary tries SubQ first with low effort for reader tasks + no temperature", async () => {
    const db = new DelphiDb(":memory:");
    const { router, calls } = makeRouter(testCfg({ subqMode: "primary" }), db, (url) => {
      if (url.includes("api.subq.ai")) return chatOk({ candidates: [] });
      return chatOk({ candidates: [] });
    });
    const r = await router.writeJson<{ candidates: unknown[] }>("p", {
      label: "extract",
      task: "extract",
    });
    expect(r.provider).toBe("subq");
    const subq = subqCalls(calls)[0];
    expect(subqCalls(calls).length).toBe(1);
    expect(subq.body.reasoning_effort).toBe("low");
    expect(subq.body.max_tokens).toBe(16000);
    expect("temperature" in subq.body).toBe(false);
    // Only the subq call happened — no fallback was needed.
    expect(calls.filter((c) => !c.url.includes("api.subq.ai"))).toHaveLength(0);
  });

  it("mode=primary checkGateJson NEVER calls subq; writeJson uses SubQ first", async () => {
    const db = new DelphiDb(":memory:");
    const { router, calls } = makeRouter(testCfg({ subqMode: "primary" }), db, (url) => {
      if (url.includes("api.subq.ai")) return chatOk({ note: "n" });
      if (url.includes("api.deepseek.com")) return chatOk({ note: "d" });
      if (url.includes("generativelanguage")) return geminiOk({ note: "g", exact_entity_match: true });
      return chatOk({ note: "d" });
    });
    // Gate checks route strictly gemini_lite > deepseek — NEVER subq.
    const g = await router.checkGateJson<{ exact_entity_match?: boolean }>("p", {
      label: "consolidated_check",
    });
    expect(g.provider).toBe("gemini_lite");
    // writeJson (extract / note-writer) leads with SubQ in primary mode.
    const fc = await router.writeJson<{ matches_resolution_criteria?: number }>("p", {
      label: "extract",
      task: "extract",
    });
    expect(fc.provider).toBe("subq");
    const w = await router.writeJson<{ note: string }>("p", { label: "note-writer" });
    expect(w.provider).toBe("subq");
    // SubQ served both writes; the gate used Gemini only.
    expect(subqCalls(calls)).toHaveLength(2);
    expect(calls.filter((c) => c.url.includes("api.groq.com"))).toHaveLength(0);
  });

  it("search order: SearXNG fail -> SubQ web_search_preview -> never reaches Serper", async () => {
    const db = new DelphiDb(":memory:");
    const cfg = testCfg({
      subqMode: "primary",
      searxngUrl: "http://searx.local",
      serperApiKey: "serper-key",
      tavilyApiKey: "tavily-key",
    });
    const { router, calls } = makeRouter(cfg, db, (url) => {
      if (url.startsWith("http://searx.local")) return res({}, 500);
      if (url.includes("api.subq.ai") && url.includes("/responses")) {
        return res({
          output: [
            { type: "reasoning" },
            {
              type: "message",
              content: [
                {
                  type: "output_text",
                  text: JSON.stringify({
                    results: [
                      { title: "Official", url: "https://x.gov/a", snippet: "s" },
                      { title: "bad", url: "notaurl" },
                    ],
                  }),
                },
              ],
            },
          ],
          usage: { prompt_tokens: 3, completion_tokens: 4 },
        });
      }
      return chatOk({});
    });
    // searxngSearch/serperSearch use global fetch — stub it (SearXNG 500s).
    const globalUrls: string[] = [];
    vi.stubGlobal("fetch", (async (input: unknown) => {
      const url = String(input);
      globalUrls.push(url);
      if (url.startsWith("http://searx.local")) return res({}, 500);
      throw new Error(`unexpected global fetch: ${url}`);
    }) as typeof fetch);
    const results = await searchWeb("q-test-subq", db, cfg, { router });
    expect(results).toHaveLength(1);
    expect(results[0].source).toBe("subq_search");
    expect(results[0].url).toBe("https://x.gov/a");
    // SearXNG ran first (global fetch), then SubQ /responses — Serper/Tavily
    // (also global fetch) were never reached.
    expect(globalUrls.some((u) => u.startsWith("http://searx.local"))).toBe(true);
    expect(calls.some((c) => c.url.includes("api.subq.ai") && c.url.includes("/responses"))).toBe(
      true,
    );
    expect(globalUrls.some((u) => u.includes("serper.dev"))).toBe(false);
    expect(globalUrls.some((u) => u.includes("tavily"))).toBe(false);
  });

  it("falls back to next provider on all 6 failure modes", async () => {
    const db = new DelphiDb(":memory:");
    let mode: string = "ok";
    const { router, calls } = makeRouter(testCfg({ subqMode: "primary" }), db, async (url) => {
      if (url.includes("api.subq.ai")) {
        switch (mode) {
          case "timeout":
            throw new DOMException("timed out", "TimeoutError");
          case "429":
            return res({ error: { message: "rate limited" } }, 429);
          case "500":
            return res({ error: { message: "server" } }, 500);
          case "empty":
            return chatOk("");
          case "badjson":
            return chatOk("not json at all {{{");
          case "length":
            return res({
              choices: [{ message: { content: "{}" }, finish_reason: "length" }],
              usage: {},
            });
          default:
            return chatOk(EXTRACT_JSON); // success resets the failure counter
        }
      }
      return chatOk(EXTRACT_JSON);
    });
    const read = () =>
      router.writeJson<typeof EXTRACT_JSON>("p", { label: "extract", task: "extract" });
    for (const m of ["timeout", "429", "500", "empty", "badjson", "length"]) {
      mode = "ok";
      const okR = await read(); // success keeps consecutiveFailures at 0
      expect(okR.provider).toBe("subq");
      mode = m;
      const before = subqCalls(calls).length;
      const r = await read();
      expect(r.provider).toBe("deepseek"); // instant fallback
      expect(r.data.candidates).toHaveLength(1);
      expect(subqCalls(calls).length).toBe(before + 1); // SubQ was tried first
    }
  });

  it("circuit breaker: 3 consecutive failures pause SubQ 30m; 4th call skips fetch", async () => {
    const db = new DelphiDb(":memory:");
    const { router, calls } = makeRouter(testCfg({ subqMode: "primary" }), db, (url) => {
      if (url.includes("api.subq.ai")) return res({ error: { message: "down" } }, 500);
      return chatOk(EXTRACT_JSON);
    });
    const read = () =>
      router.writeJson<typeof EXTRACT_JSON>("p", { label: "extract", task: "extract" });
    for (let i = 0; i < 3; i++) {
      const r = await read();
      expect(r.provider).toBe("deepseek");
    }
    expect(subqCalls(calls)).toHaveLength(3);
    expect(db.getState("subq_paused_since")).toBeTruthy();
    const r4 = await read();
    expect(r4.provider).toBe("deepseek");
    expect(subqCalls(calls)).toHaveLength(3); // skipped SubQ entirely
  });

  it("concurrency cap: 10 concurrent calls never exceed 4 in-flight", async () => {
    const db = new DelphiDb(":memory:");
    let inflight = 0;
    let maxInflight = 0;
    const fetchFn = (async () => {
      inflight++;
      maxInflight = Math.max(maxInflight, inflight);
      await new Promise((r) => setTimeout(r, 15));
      inflight--;
      return chatOk({ ok: true });
    }) as typeof fetch;
    const client = new SubQClient(testCfg({ subqMode: "primary" }), db, { fetchFn });
    const t0 = Date.now();
    await Promise.all(
      Array.from({ length: 10 }, () =>
        client.generateJson<{ ok: boolean }>({ prompt: "p", task: "extract" }),
      ),
    );
    expect(maxInflight).toBeLessThanOrEqual(SUBQ_MAX_CONCURRENT);
    expect(maxInflight).toBeGreaterThan(1); // actually parallelized
    expect(db.getState("subq_paused_since")).toBeFalsy();
  });

  it("billing guard: HTTP 402 disables SubQ, alerts once, skips later calls", async () => {
    const db = new DelphiDb(":memory:");
    const alerts: string[] = [];
    const { router, calls } = makeRouter(
      testCfg({ subqMode: "primary" }),
      db,
      (url) => {
        if (url.includes("api.subq.ai")) return res({ error: { message: "pay up" } }, 402);
        return chatOk(EXTRACT_JSON);
      },
      { onTelegramAlert: (m) => alerts.push(m) },
    );
    const read = () =>
      router.writeJson<typeof EXTRACT_JSON>("p", { label: "extract", task: "extract" });
    const r1 = await read();
    expect(r1.provider).toBe("deepseek");
    expect(db.getState("subq_billing_disabled")).toBe("1");
    expect(alerts.filter((a) => a.includes("billing guard"))).toHaveLength(1);
    const r2 = await read();
    expect(r2.provider).toBe("deepseek");
    expect(subqCalls(calls)).toHaveLength(1); // no second SubQ attempt
    expect(alerts).toHaveLength(1);
  });

  it("billing guard: reported usage.cost > 0 in a 200 response also disables", async () => {
    const db = new DelphiDb(":memory:");
    const alerts: string[] = [];
    const client = new SubQClient(testCfg({ subqMode: "primary" }), db, {
      fetchFn: (async () =>
        chatOk({ a: 1 }, { usage: { prompt_tokens: 1, completion_tokens: 1, cost: 0.001 } })) as typeof fetch,
      onAlert: (m) => alerts.push(m),
    });
    await expect(client.generateJson({ prompt: "p", task: "extract" })).rejects.toBeInstanceOf(
      SubQBillingError,
    );
    expect(db.getState("subq_billing_disabled")).toBe("1");
    expect(alerts).toHaveLength(1);
  });

  it("big-context: SubQ gets >8,000-char fullPrompt while fallback gets ≤7,800", async () => {
    const db = new DelphiDb(":memory:");
    const bigContent = "official page text\n" + "x".repeat(12_000);
    const market = makeMarket();
    const normal = buildExtractAndNoveltyPrompt(market, bigContent, "ds", "hl", "own", false);
    const full = buildExtractAndNoveltyPrompt(market, bigContent, "ds", "hl", "own", false, 750_000);
    expect(normal.length).toBeLessThanOrEqual(MAX_PROMPT_CHARS);
    expect(full.length).toBeGreaterThan(8_000);
    expect(full.startsWith(normal.slice(0, 400))).toBe(true); // schema+rules at top
    const { router, calls } = makeRouter(testCfg({ subqMode: "primary" }), db, (url) => {
      if (url.includes("api.subq.ai")) return res({ error: { message: "down" } }, 500);
      return chatOk(EXTRACT_JSON);
    });
    const r = await router.writeJson<typeof EXTRACT_JSON>(normal, {
      label: "extract",
      task: "extract",
      fullPrompt: full,
    });
    expect(r.provider).toBe("deepseek");
    const subqBody = subqCalls(calls)[0].body;
    const subqPrompt = (subqBody.messages as { content: string }[])[0].content;
    expect(subqPrompt.length).toBeGreaterThan(8_000); // big-context fullPrompt
    const fallbackBody = calls.find((c) => c.url.includes("api.deepseek.com"))!.body;
    const fallbackPrompt = (
      fallbackBody.messages as { content: string }[]
    )[0].content;
    expect(fallbackPrompt.length).toBeLessThanOrEqual(MAX_PROMPT_CHARS);
  });
});
it('keeps both ends of an opted-in archive without changing normal requests', async () => {
  const inputs: string[] = [];
  const client = new SubQClient(testCfg(), undefined, { fetchFn: async (_url, init) => {
    inputs.push(JSON.parse(String(init?.body)).messages[0].content);
    return chatOk({ ok: true });
  } });
  const prompt = 'start' + 'x'.repeat(800_000) + 'end';
  await client.generateJson({ prompt, task: 'extract', fullArchive: true });
  await client.generateJson({ prompt, task: 'extract' });
  expect(inputs[0]).toBe(prompt);
  expect(inputs[1]).toBe(prompt.slice(0, 800_000));
  await expect(client.generateJson({ prompt: 'x'.repeat(10_000_001), task: 'extract', fullArchive: true })).rejects.toThrow(/transport guard/);
  expect(inputs).toHaveLength(2);
});
