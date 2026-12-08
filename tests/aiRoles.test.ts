import { describe, expect, it, vi } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  CheckerUnavailableError,
  nextGeminiResetMs,
  ProviderRouter,
} from "../src/llm/providerRouter.js";
import { DeepSeekClient } from "../src/llm/deepseek.js";
import { DelphiDb } from "../src/db/sqlite.js";
import { runFactChecks } from "../src/pipeline/factChecks.js";
import { drainAwaitingChecker } from "../src/pipeline/researcher.js";
import { makeMarket } from "./helpers.js";
import type { Config } from "../src/config/env.js";

// ---------------------------------------------------------------------------
// Helpers: OpenAI + Gemini envelopes, URL-dispatching mock fetch.
// ---------------------------------------------------------------------------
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
const chatOk = (payload: unknown) =>
  res({
    choices: [
      {
        message: { content: JSON.stringify(payload), finish_reason: "stop" },
      },
    ],
    usage: { prompt_tokens: 5, completion_tokens: 5 },
  });
const geminiOk = (payload: unknown) =>
  res({
    candidates: [{ content: { parts: [{ text: JSON.stringify(payload) }] } }],
    usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 },
  });

const JSON_BODY = { candidates: [], note: "n", ok: true };

function testCfg(overrides: Partial<Config> = {}): Config {
  return {
    delphiApiUrl: "https://delphi.test",
    delphiApiAccessKey: "k",
    delphiWallet: "0x" + "b".repeat(40),
    competitionSiteUrl: "https://c.test",
    geminiApiKey: "gk",
    geminiModel: "gemini-3.5-flash-lite",
    groqApiKey: "k",
    groqModel: "qwen/qwen3.8-27b",
    openrouterApiKey: "k",
    deepseekApiKey: "dk",
    deepseekModel: "deepseek-flash",
    subqApiKey: "sk",
    subqMode: "primary",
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
  } as Config;
}

/** Router + call log; `fail` holds host-substrings whose requests 500. */
function routerWith(fail: Set<string>, cfgOverrides: Partial<Config> = {}) {
  const calls: string[] = [];
  const cfg = testCfg(cfgOverrides);
  const fetchFn = (async (input: unknown) => {
    const url = String(input);
    calls.push(url);
    if ([...fail].some((f) => url.includes(f)))
      return res({ error: { message: "down" } }, 500);
    if (url.includes("generativelanguage")) return geminiOk(JSON_BODY);
    return chatOk(JSON_BODY);
  }) as typeof fetch;
  const db = new DelphiDb(":memory:");
  const router = new ProviderRouter(cfg, db, {
    fetchFn,
    deepseek: new DeepSeekClient(cfg, db, { fetchFn }),
    sleep: async () => {},
  });
  return { router, calls, db };
}

// ---------------------------------------------------------------------------
// 1. Codebase scan — no old route / model name anywhere under src/.
// ---------------------------------------------------------------------------
describe("codebase scan: old routes + model names are gone", () => {
  const BANNED = [
    "deepseek-chat",
    "deepseek-v4-flash",
    "gemini-decision-1",
    "gemini-3.8-flash",
    "gemini-2.5",
    "gemini-2.0",
    "gemini-1.5",
    "gemini_hard",
    "gemini_decisions",
    "GEMINI_HARD_MODEL",
    "geminiHardModel",
    "scorePrimaryJson",
    "scoreSecondOpinionJson",
    "decisionsPreCheck",
    "generateReaderJson",
    "generateGateJson",
    "writeNoteJson",
  ];
  const walk = (dir: string): string[] =>
    readdirSync(dir).flatMap((f) => {
      const p = join(dir, f);
      return statSync(p).isDirectory() ? walk(p) : p.endsWith(".ts") ? [p] : [];
    });
  it("no banned symbol appears in any src/*.ts file", () => {
    const offenders: string[] = [];
    for (const f of walk(join(__dirname, "..", "src"))) {
      const text = readFileSync(f, "utf8");
      for (const b of BANNED) if (text.includes(b)) offenders.push(`${f}: ${b}`);
    }
    expect(offenders).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 2. WRITING chain: subq > groq > openrouter > deepseek; Gemini never writes.
// ---------------------------------------------------------------------------
describe("writeJson writing chain", () => {
  it("SubQ first in primary mode; DeepSeek only when all 3 free writers fail", async () => {
    const fail = new Set<string>();
    const { router, calls, db } = routerWith(fail);
    const w = () => router.writeJson("p", { label: "extract", task: "extract" });

    expect((await w()).provider).toBe("subq");
    fail.add("api.subq.ai");
    expect((await w()).provider).toBe("groq");
    fail.add("api.groq.com");
    expect((await w()).provider).toBe("openrouter");
    fail.add("openrouter.ai");
    expect((await w()).provider).toBe("deepseek");
    // DeepSeek tried only after subq+groq+openrouter each failed once.
    expect(calls.filter((u) => u.includes("api.deepseek.com"))).toHaveLength(1);
    // Gemini NEVER writes.
    expect(calls.filter((u) => u.includes("generativelanguage"))).toHaveLength(0);
    db.close();
  });

  it("SUBQ_MODE=off starts at groq (subq skipped entirely)", async () => {
    const { router, calls, db } = routerWith(new Set(), { subqMode: "off" });
    const r = await router.writeJson("p", { label: "extract", task: "extract" });
    expect(r.provider).toBe("groq");
    expect(calls.filter((u) => u.includes("api.subq.ai"))).toHaveLength(0);
    db.close();
  });
});

// ---------------------------------------------------------------------------
// 3. CHECKING chain: gemini_lite > deepseek ONLY; one call per note.
// ---------------------------------------------------------------------------
describe("checkGateJson checking chain", () => {
  it("gemini_lite first; deepseek only when Gemini fails", async () => {
    const fail = new Set<string>();
    const { router, calls, db } = routerWith(fail);
    expect((await router.checkGateJson("p")).provider).toBe("gemini_lite");
    expect(calls.filter((u) => u.includes("api.deepseek.com"))).toHaveLength(0);
    fail.add("generativelanguage");
    expect((await router.checkGateJson("p")).provider).toBe("deepseek");
    // Checking NEVER touches writers/search providers.
    for (const u of calls) {
      expect(u.includes("api.groq.com")).toBe(false);
      expect(u.includes("openrouter.ai")).toBe(false);
      expect(u.includes("api.subq.ai")).toBe(false);
    }
    db.close();
  });

  it("both checkers down -> CheckerUnavailableError", async () => {
    const { router, db } = routerWith(
      new Set(["generativelanguage", "api.deepseek.com"]),
    );
    await expect(router.checkGateJson("p")).rejects.toBeInstanceOf(
      CheckerUnavailableError,
    );
    db.close();
  });

  it("runFactChecks makes EXACTLY ONE consolidated checker call per note", async () => {
    const checkGateJson = vi.fn(async () => ({
      data: {
        source_supports_fact: true,
        exact_entity_match: true,
        exact_event_match: true,
        matches_resolution_criteria: 0.95,
        adds_new_fact: true,
        likely_duplicate: false,
        adds_material_value: true,
        expected_verdict: "paid",
        confidence: 0.95,
        reason: "ok",
      },
      provider: "gemini_lite",
    }));
    const db = new DelphiDb(":memory:");
    const m = makeMarket({
      question:
        "Will the German Bundestag pass the Pflege neuordnungsgesetz (PNOG, BT-Drs. 21/886) by Dec 11, 2026?",
    });
    const res = await runFactChecks(
      {
        db,
        router: { checkGateJson } as never,
        mainstreamHeadlines: async () => [] as string[],
      },
      m,
      {
        claim: "Bundestag health committee voted 22 for 14 to recommend PNOG passage on Dec 8.",
        dateUtc: new Date(Date.now() - 3600e3).toISOString(),
        direction: "yes",
        sourceUrl: "https://www.bundestag.de/dokumente/21/886",
        sourceType: "swiss_parlament",
        note: "The official Bundestag docket BT-Drs. 21/886 records the health committee voting 22 for 14 on Dec 8, 2026 to recommend passage; the third reading follows on Dec 9, 2026 at 14:00 UTC.",
      },
    );
    expect(res.pass).toBe(true);
    expect(res.checkerProvider).toBe("gemini_lite");
    // All four gate dimensions share ONE LLM call.
    expect(checkGateJson).toHaveBeenCalledTimes(1);
    db.close();
  });
});

// ---------------------------------------------------------------------------
// 4. DeepSeek self-check: 0.85+ required when DeepSeek wrote AND checks.
// ---------------------------------------------------------------------------
describe("deepseek self-check (0.85+)", () => {
  const m = () =>
    makeMarket({
      question:
        "Will the German Bundestag pass the Pflege neuordnungsgesetz (PNOG, BT-Drs. 21/886) by Dec 11, 2026?",
    });
  const candidate = () => ({
    claim: "Bundestag health committee voted 22 for 14 to recommend PNOG passage on Dec 8.",
    dateUtc: new Date(Date.now() - 3600e3).toISOString(),
    direction: "yes" as const,
    sourceUrl: "https://www.bundestag.de/dokumente/21/886",
    sourceType: "swiss_parlament",
    note: "The official Bundestag docket BT-Drs. 21/886 records the health committee voting 22 for 14 on Dec 8, 2026 to recommend passage; the third reading follows on Dec 9, 2026 at 14:00 UTC.",
  });
  const consolidated = (conf: number) => ({
    source_supports_fact: true,
    exact_entity_match: true,
    exact_event_match: true,
    matches_resolution_criteria: conf,
    adds_new_fact: true,
    likely_duplicate: false,
    adds_material_value: true,
    expected_verdict: "paid",
    confidence: conf,
    reason: "ok",
  });
  const checkWith = (conf: number, writerProvider: string) => {
    const router = {
      checkGateJson: vi.fn(async () => ({
        data: consolidated(conf),
        provider: "deepseek",
      })),
    };
    return runFactChecks(
      {
        db: new DelphiDb(":memory:"),
        router: router as never,
        writerProvider,
        mainstreamHeadlines: async () => [] as string[],
      },
      m(),
      candidate(),
    );
  };

  it("0.80 FAILS when DeepSeek wrote and checks itself (self-check bar 0.85)", async () => {
    const res = await checkWith(0.8, "deepseek");
    expect(res.pass).toBe(false);
    expect(res.checkerProvider).toBe("deepseek");
  });

  it("0.85 PASSES the DeepSeek self-check", async () => {
    expect((await checkWith(0.85, "deepseek")).pass).toBe(true);
  });

  it("0.91 PASSES the DeepSeek self-check", async () => {
    expect((await checkWith(0.91, "deepseek")).pass).toBe(true);
  });

  it("0.85 PASSES when SubQ wrote and DeepSeek checks", async () => {
    expect((await checkWith(0.85, "subq")).pass).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 5. Both-unavailable queue: never submit; defer to Gemini reset; drain later.
// ---------------------------------------------------------------------------
describe("checker-unavailable queue + drainAwaitingChecker", () => {
  it("runFactChecks returns checkerUnavailable (never a pass)", async () => {
    const router = {
      checkGateJson: vi.fn(async () => {
        throw new CheckerUnavailableError("both down");
      }),
    };
    const m = makeMarket({
      question:
        "Will the German Bundestag pass the Pflege neuordnungsgesetz (PNOG, BT-Drs. 21/886) by Dec 11, 2026?",
    });
    const res = await runFactChecks(
      {
        db: new DelphiDb(":memory:"),
        router: router as never,
        mainstreamHeadlines: async () => [] as string[],
      },
      m,
      {
        claim: "Bundestag health committee voted 22 for 14 to recommend PNOG passage on Dec 8.",
        dateUtc: new Date(Date.now() - 3600e3).toISOString(),
        direction: "yes",
        sourceUrl: "https://www.bundestag.de/dokumente/21/886",
        sourceType: "swiss_parlament",
        note: "The official Bundestag docket BT-Drs. 21/886 records the health committee voting 22 for 14 on Dec 8, 2026 to recommend passage; the third reading follows on Dec 9, 2026 at 14:00 UTC.",
      },
    );
    expect(res.pass).toBe(false);
    expect(res.checkerUnavailable).toBe(true);
    expect(res.failed).toContain("checkerUnavailable");
  });

  it("nextGeminiResetMs returns the next 00:00 America/Los_Angeles", () => {
    const now = Date.now();
    const reset = nextGeminiResetMs(now);
    expect(reset).toBeGreaterThan(now);
    const fmt = new Intl.DateTimeFormat("en-US", {
      timeZone: "America/Los_Angeles",
      hour: "numeric",
      minute: "numeric",
      hourCycle: "h23",
    });
    expect(fmt.format(new Date(reset))).toBe("00:00");
    // Within the next 24h.
    expect(reset - now).toBeLessThan(24 * 3600e3);
  });

  it("drainAwaitingChecker: defers until eligible, promotes after, skips past-cutoff", async () => {
    const db = new DelphiDb(":memory:");
    const okMarket = makeMarket({
      address: "0x" + "1".repeat(40),
      question:
        "Will the German Bundestag pass the Pflege neuordnungsgesetz (PNOG, BT-Drs. 21/886) by Dec 11, 2026?",
    });
    const pastMarket = makeMarket({
      address: "0x" + "2".repeat(40),
      evidenceCutoffAt: new Date(Date.now() - 3600e3).toISOString(),
    });
    db.upsertMarket(okMarket);
    db.upsertMarket(pastMarket);
    const cand = {
      claim: "Bundestag health committee voted 22 for 14 to recommend PNOG passage on Dec 8.",
      direction: "yes" as const,
      sourceUrl: "https://www.bundestag.de/dokumente/21/886",
      sourceType: "swiss_parlament",
      note: "The official Bundestag docket BT-Drs. 21/886 records the health committee voting 22 for 14 on Dec 8, 2026 to recommend passage; the third reading follows on Dec 9, 2026 at 14:00 UTC.",
      status: "awaiting_checker",
      blockReason: "awaiting_checker:" + new Date(Date.now() + 3600e3).toISOString(),
    };
    const futureId = db.insertCandidate({ marketAddress: okMarket.address, ...cand });
    const eligibleId = db.insertCandidate({
      marketAddress: okMarket.address,
      ...cand,
      blockReason: "awaiting_checker:" + new Date(Date.now() - 1000).toISOString(),
    });
    db.setCandidateRationale(
      eligibleId,
      JSON.stringify({ writerProvider: "subq", dateUtc: new Date().toISOString() }),
    );
    const staleId = db.insertCandidate({
      marketAddress: pastMarket.address,
      ...cand,
      blockReason: "awaiting_checker:" + new Date(Date.now() - 1000).toISOString(),
    });

    const checkGateJson = vi.fn(async () => ({
      data: {
        source_supports_fact: true,
        exact_entity_match: true,
        exact_event_match: true,
        matches_resolution_criteria: 0.95,
        adds_new_fact: true,
        likely_duplicate: false,
        adds_material_value: true,
        expected_verdict: "paid",
        confidence: 0.95,
        reason: "ok",
      },
      provider: "gemini_lite",
    }));
    const deps = {
      db,
      router: { checkGateJson } as never,
      cfg: testCfg(),
    } as never;

    const promoted = await drainAwaitingChecker(deps);
    expect(promoted).toBe(1);
    const status = (id: number) =>
      (db as unknown as { db: import("better-sqlite3").Database }).db
        .prepare("SELECT status FROM candidates WHERE id = ?")
        .get(id) as { status: string } | undefined;
    // Not yet eligible -> still waiting, checker never called for it.
    expect(checkGateJson).toHaveBeenCalledTimes(1);
    expect(status(eligibleId)?.status).toBe("queued_ready");
    expect(status(futureId)?.status).toBe("awaiting_checker");
    expect(status(staleId)?.status).toBe("skipped_checker_unavailable");
    db.close();
  });
});

// ---------------------------------------------------------------------------
// Regression: deterministic rejects NEVER reach the consolidated checker.
// ---------------------------------------------------------------------------
describe("deterministic fast-fail before the LLM checker", () => {
  it("a candidate failing deterministic checks spends ZERO checker calls", async () => {
    const checkGateJson = vi.fn(async () => {
      throw new CheckerUnavailableError("both down");
    });
    const db = new DelphiDb(":memory:");
    const m = makeMarket();
    const res = await runFactChecks(
      {
        db,
        router: { checkGateJson } as never,
        mainstreamHeadlines: async () => [] as string[],
      },
      m,
      {
        claim: "old news",
        dateUtc: new Date(Date.now() - 96 * 3600e3).toISOString(), // before listedAt (-48h)
        direction: "yes",
        sourceUrl: "https://x.com/a/status/1", // junk domain — banned source
        note: "n",
      },
    );
    expect(res.pass).toBe(false);
    expect(res.failed).toContain("publishedAfterMarketOpened");
    expect(res.failed).toContain("isOfficialPrimarySource");
    expect(res.checkerUnavailable).toBeUndefined(); // NOT misreported
    expect(checkGateJson).not.toHaveBeenCalled();
    db.close();
  });
});

// ---------------------------------------------------------------------------
// Regression: fact_check_cache is never poisoned by checker outages, and
// deepseek-written notes use an isolated ":self" cache namespace.
// ---------------------------------------------------------------------------
describe("fact_check_cache safety", () => {
  const m = () =>
    makeMarket({
      question:
        "Will the German Bundestag pass the Pflege neuordnungsgesetz (PNOG, BT-Drs. 21/886) by Dec 11, 2026?",
    });
  const candidate = () => ({
    claim: "Bundestag health committee voted 22 for 14 to recommend PNOG passage on Dec 8.",
    dateUtc: new Date(Date.now() - 3600e3).toISOString(),
    direction: "yes" as const,
    sourceUrl: "https://www.bundestag.de/dokumente/21/886",
    sourceType: "swiss_parlament",
    note: "The official Bundestag docket BT-Drs. 21/886 records the health committee voting 22 for 14 on Dec 8, 2026 to recommend passage; the third reading follows on Dec 9, 2026 at 14:00 UTC.",
  });
  const consolidated = (conf: number) => ({
    source_supports_fact: true,
    exact_entity_match: true,
    exact_event_match: true,
    matches_resolution_criteria: conf,
    adds_new_fact: true,
    likely_duplicate: false,
    adds_material_value: true,
    expected_verdict: "paid",
    confidence: conf,
    reason: "ok",
  });

  it("a checker outage writes NO cache — the next pass re-calls the checker", async () => {
    const db = new DelphiDb(":memory:");
    let down = true;
    const checkGateJson = vi.fn(async () => {
      if (down) throw new CheckerUnavailableError("both down");
      return { data: consolidated(0.95), provider: "gemini_lite" };
    });
    const deps = () =>
      ({
        db,
        router: { checkGateJson } as never,
        mainstreamHeadlines: async () => [] as string[],
      }) as never;
    const r1 = await runFactChecks(deps(), m(), candidate());
    expect(r1.checkerUnavailable).toBe(true);
    expect(checkGateJson).toHaveBeenCalledTimes(1);
    // Gemini reset passes — checker recovers. Nothing stale in the cache:
    // the second pass MUST call the checker again and pass.
    down = false;
    const r2 = await runFactChecks(deps(), m(), candidate());
    expect(checkGateJson).toHaveBeenCalledTimes(2);
    expect(r2.pass).toBe(true);
    db.close();
  });

  it("a normal-mode pass never bypasses the 0.85 deepseek self-check", async () => {
    const db = new DelphiDb(":memory:");
    // Pass 1: SubQ wrote the note, Gemini checks at 0.80 -> normal 0.65 bar
    // passes.
    const check1 = vi.fn(async () => ({
      data: consolidated(0.8),
      provider: "gemini_lite",
    }));
    const r1 = await runFactChecks(
      {
        db,
        router: { checkGateJson: check1 } as never,
        writerProvider: "subq",
        mainstreamHeadlines: async () => [] as string[],
      } as never,
      m(),
      candidate(),
    );
    expect(r1.pass).toBe(true);
    // Pass 2: DeepSeek wrote it AND checks itself at 0.80 — the :self cache
    // key misses (isolated namespace) so the checker IS re-called, and the
    // stricter 0.85 self-check correctly fails the same score.
    const check2 = vi.fn(async () => ({
      data: consolidated(0.8),
      provider: "deepseek",
    }));
    const r2 = await runFactChecks(
      {
        db,
        router: { checkGateJson: check2 } as never,
        writerProvider: "deepseek",
        mainstreamHeadlines: async () => [] as string[],
      } as never,
      m(),
      candidate(),
    );
    expect(check2).toHaveBeenCalledTimes(1); // NOT served from stale cache
    expect(r2.pass).toBe(false);
    db.close();
  });
});
