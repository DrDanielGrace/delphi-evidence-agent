/**
 * Checker subj-omission + malformed-JSON retry — deterministic coverage:
 * 1. An omitted subject field (no exact_entity_match / matches_exact_subject)
 *    falls back to the deterministic subject check when the note also adds
 *    material value at the criteria bar — explicit false still rejects, and
 *    source_supports_fact stays strictly fail-closed on false OR missing.
 * 2. malformed_or_empty_json triggers an INSTANT DeepSeek failover on a
 *    bad gemini_lite payload (a thrown failover earns one last Gemini shot)
 *    — a pinned onlyCheckerProvider is never bypassed, and a still-malformed
 *    chain defers as checkerUnavailable (never a cached false failure).
 */
import { describe, expect, it, vi } from "vitest";
import { DelphiDb } from "../src/db/sqlite.js";
import type { Config } from "../src/config/env.js";
import type { DeepSeekClient } from "../src/llm/deepseek.js";
import {
  CheckerUnavailableError,
  ProviderRouter,
} from "../src/llm/providerRouter.js";
import {
  CONSOLIDATED_CHECK_SCHEMA,
  normalizeCheckerResult,
  runFactChecks,
  type ConsolidatedCheckResult,
  type FactCheckCandidate,
} from "../src/pipeline/factChecks.js";
import {
  awaitingCheckerRetryMs,
  CHECKER_TRANSIENT_BACKOFF_MS,
} from "../src/pipeline/researcher.js";
import { nextGeminiResetMs } from "../src/llm/providerRouter.js";
import { makeMarket } from "./helpers.js";

const m = () =>
  makeMarket({
    question:
      "Will the German Bundestag pass the Pflege neuordnungsgesetz (PNOG, BT-Drs. 21/886) by Dec 11, 2026?",
  });
const cand = (): FactCheckCandidate => ({
  claim: "Bundestag health committee voted 22 for 14 to recommend PNOG passage on Dec 8.",
  dateUtc: new Date(Date.now() - 3600e3).toISOString(),
  direction: "yes",
  sourceUrl: "https://www.bundestag.de/dokumente/21/886",
  sourceType: "swiss_parlament",
  note: "The official Bundestag docket BT-Drs. 21/886 records the health committee voting 22 for 14 on Dec 8, 2026 to recommend passage; the third reading follows on Dec 9, 2026 at 14:00 UTC.",
});

const verdict = (over: Partial<ConsolidatedCheckResult>) => ({
  source_supports_fact: true,
  exact_entity_match: true,
  matches_resolution_criteria: 0.9,
  adds_new_fact: true,
  likely_duplicate: false,
  adds_material_value: true,
  confidence: 0.9,
  reason: "ok",
  ...over,
});

const deps = (
  db: DelphiDb,
  impl: (o?: { onlyProvider?: string; label?: string }) => {
    data: ConsolidatedCheckResult | null;
    provider: string;
  },
  extra: Record<string, unknown> = {},
) => {
  const checkGateJson = vi.fn(
    async (_p: string, o?: { onlyProvider?: string; label?: string }) =>
      impl(o),
  );
  return {
    d: {
      db,
      router: { checkGateJson } as never,
      mainstreamHeadlines: async () => [] as string[],
      ...extra,
    } as never,
    checkGateJson,
  };
};

// ---------------------------------------------------------------------------
// 1. Omitted subj falls back to deterministic subject check
// ---------------------------------------------------------------------------
describe("omitted subj fallback", () => {
  it("missing subj PASSES when deterministic subject matches (0.72/0.7 and 0.65/0.65)", async () => {
    for (const [crit, conf] of [
      [0.72, 0.7],
      [0.65, 0.65],
    ] as const) {
      const db = new DelphiDb(":memory:");
      // verdict carries NO exact_entity_match / matches_exact_subject key.
      const { d } = deps(db, (o) => ({
        data: verdict({
          exact_entity_match: undefined,
          matches_resolution_criteria: crit,
          confidence: conf,
        }),
        provider: o?.onlyProvider ?? "gemini_lite",
      }));
      const res = await runFactChecks(d, m(), cand());
      expect(res.pass).toBe(true);
      db.close();
    }
  });

  it("explicit exact_entity_match:false and matches_exact_subject:false still reject", async () => {
    for (const field of [
      { exact_entity_match: false },
      { exact_entity_match: undefined, matches_exact_subject: false },
    ]) {
      const db = new DelphiDb(":memory:");
      const { d } = deps(db, (o) => ({
        data: verdict(field),
        provider: o?.onlyProvider ?? "gemini_lite",
      }));
      const res = await runFactChecks(d, m(), cand());
      expect(res.pass).toBe(false);
      db.close();
    }
  });

  it("missing source_supports_fact still HARD-rejects", async () => {
    const db = new DelphiDb(":memory:");
    const { d } = deps(db, (o) => ({
      data: verdict({
        source_supports_fact: undefined,
        exact_entity_match: undefined,
      }),
      provider: o?.onlyProvider ?? "gemini_lite",
    }));
    const res = await runFactChecks(d, m(), cand());
    expect(res.pass).toBe(false);
    expect(res.failed).toContain("matchesExactSubject");
    db.close();
  });

  it("missing subj + adds_material_value:false or crit<0.55 still rejects", async () => {
    // adds_material_value false -> deterministic fallback denied.
    const db1 = new DelphiDb(":memory:");
    const r1 = await runFactChecks(
      deps(db1, (o) => ({
        data: verdict({
          exact_entity_match: undefined,
          adds_material_value: false,
        }),
        provider: o?.onlyProvider ?? "gemini_lite",
      })).d,
      m(),
      cand(),
    );
    expect(r1.pass).toBe(false);
    db1.close();
    // crit 0.50 < 0.55 normal bar -> deterministic fallback denied.
    const db2 = new DelphiDb(":memory:");
    const r2 = await runFactChecks(
      deps(
        db2,
        (o) => ({
          data: verdict({
            exact_entity_match: undefined,
            matches_resolution_criteria: 0.5,
          }),
          provider: o?.onlyProvider ?? "gemini_lite",
        }),
        { ownSubmissionsOnMarket: 1 },
      ).d,
      m(),
      cand(),
    );
    expect(r2.pass).toBe(false);
    db2.close();
  });
});

// ---------------------------------------------------------------------------
// 2. malformed_or_empty_json retry + DeepSeek fallback
// ---------------------------------------------------------------------------
describe("malformed_or_empty_json retry", () => {
  const malformed = { reason: "garbage" } as ConsolidatedCheckResult;

  it("malformed gemini_lite instantly fails over to deepseek (attempt 2)", async () => {
    const db = new DelphiDb(":memory:");
    let calls = 0;
    const { d, checkGateJson } = deps(db, (o) => {
      calls += 1;
      return calls === 1
        ? { data: malformed, provider: "gemini_lite" }
        : { data: verdict({}), provider: o?.onlyProvider ?? "deepseek" };
    });
    const res = await runFactChecks(d, m(), cand());
    expect(res.pass).toBe(true);
    expect(checkGateJson).toHaveBeenCalledTimes(2);
    const second = checkGateJson.mock.calls[1]![1] as {
      label?: string;
      onlyProvider?: string;
    };
    expect(second.label).toBe("consolidated_check_fallback");
    expect(second.onlyProvider).toBe("deepseek");
    db.close();
  });

  it("deepseek failover throwing retries gemini once, then defers", async () => {
    const db = new DelphiDb(":memory:");
    let calls = 0;
    const { d, checkGateJson } = deps(db, (o) => {
      calls += 1;
      if (calls === 1) return { data: malformed, provider: "gemini_lite" };
      if (calls === 2) throw new CheckerUnavailableError("deepseek $2 cap");
      return { data: verdict({}), provider: o?.onlyProvider ?? "gemini_lite" };
    });
    const res = await runFactChecks(d, m(), cand());
    expect(res.pass).toBe(true);
    expect(checkGateJson).toHaveBeenCalledTimes(3);
    const third = checkGateJson.mock.calls[2]![1] as {
      label?: string;
      onlyProvider?: string;
    };
    expect(third.label).toBe("consolidated_check_retry");
    expect(third.onlyProvider).toBe("gemini_lite");
    db.close();
  });

  it("pinned onlyCheckerProvider is never bypassed by the DeepSeek fallback", async () => {
    const db = new DelphiDb(":memory:");
    const { d, checkGateJson } = deps(
      db,
      () => ({ data: malformed, provider: "gemini_lite" }),
      { onlyCheckerProvider: "gemini_lite" },
    );
    const res = await runFactChecks(d, m(), cand());
    expect(res.pass).toBe(false);
    expect(res.checkerUnavailable).toBe(true);
    // attempt 1 + one pinned retry — NO deepseek fallback call.
    expect(checkGateJson).toHaveBeenCalledTimes(2);
    for (const c of checkGateJson.mock.calls) {
      expect((c[1] as { onlyProvider?: string }).onlyProvider).toBe(
        "gemini_lite",
      );
    }
    db.close();
  });
});

// ---------------------------------------------------------------------------
// coerceUnitScore / normalizeCheckerResult — boolean crit + 0–100 conf
// ---------------------------------------------------------------------------
describe("checker score coercion — boolean crit / 0-100 conf", () => {
  it("boolean matches_resolution_criteria:true + conf 0.99 + omitted subj PASSES", async () => {
    const db = new DelphiDb(":memory:");
    const { d } = deps(db, () => ({
      data: {
        ...verdict({ confidence: 0.99 }),
        exact_entity_match: undefined,
        matches_exact_subject: undefined,
        matches_resolution_criteria: true,
      } as never,
      provider: "gemini_lite",
    }));
    const res = await runFactChecks(d, m(), cand());
    expect(res.pass).toBe(true);
    db.close();
  });

  it("0-100 confidence:99 coerces to 0.99 and PASSES", async () => {
    const db = new DelphiDb(":memory:");
    const { d } = deps(db, () => ({
      data: {
        ...verdict({ confidence: 99 as never }),
      } as never,
      provider: "gemini_lite",
    }));
    const res = await runFactChecks(d, m(), cand());
    expect(res.pass).toBe(true);
    db.close();
  });

  it("boolean matches_resolution_criteria:false coerces to 0.0 and REJECTS", async () => {
    const db = new DelphiDb(":memory:");
    const { d } = deps(db, () => ({
      data: {
        ...verdict({ matches_resolution_criteria: false as never }),
      } as never,
      provider: "gemini_lite",
    }));
    const res = await runFactChecks(d, m(), cand());
    expect(res.pass).toBe(false);
    expect(res.failed).toContain("hitsResolutionCriteria");
    db.close();
  });
});

// ---------------------------------------------------------------------------
// 3. checkGateJson responseSchema — Gemini generationConfig + 400 fallthrough
// ---------------------------------------------------------------------------
describe("checkGateJson responseSchema", () => {
  const geminiCfg = {
    geminiApiKey: "gk",
    geminiModel: "gemini-flash-lite",
    deepseekModel: "deepseek-flash",
  } as unknown as Config;
  const dsStub = () =>
    ({
      generateJson: vi.fn(async () => ({
        data: verdict({}),
        usage: { promptTokens: 1, completionTokens: 1, cachedTokens: 0, costUsd: 0 },
      })),
    }) as unknown as DeepSeekClient;
  const geminiResponse = (data: unknown) =>
    new Response(
      JSON.stringify({
        candidates: [
          { content: { parts: [{ text: JSON.stringify(data) }] } },
        ],
      }),
      { status: 200 },
    );

  it("forwards responseSchema inside generationConfig alongside mimeType + temperature", async () => {
    const fetchFn = vi.fn(
      async (_u: unknown, _init?: RequestInit) =>
        geminiResponse(verdict({})),
    );
    const router = new ProviderRouter(geminiCfg, undefined, {
      fetchFn,
      deepseek: dsStub(),
      sleep: async () => {},
    });
    const schema = { type: "OBJECT", properties: { ok: { type: "BOOLEAN" } } };
    const r = await router.checkGateJson<{ source_supports_fact?: boolean }>(
      "p",
      { label: "t", responseSchema: schema },
    );
    expect(r.provider).toBe("gemini_lite");
    expect(fetchFn).toHaveBeenCalledTimes(1);
    const body = JSON.parse(
      String(fetchFn.mock.calls[0]![1]?.body),
    ) as { generationConfig?: Record<string, unknown> };
    expect(body.generationConfig?.responseMimeType).toBe("application/json");
    expect(body.generationConfig?.temperature).toBe(0.2);
    expect(body.generationConfig?.responseSchema).toEqual(schema);
  });

  it("omits responseSchema from generationConfig when not supplied", async () => {
    const fetchFn = vi.fn(
      async (_u: unknown, _init?: RequestInit) =>
        geminiResponse(verdict({})),
    );
    const router = new ProviderRouter(geminiCfg, undefined, {
      fetchFn,
      deepseek: dsStub(),
      sleep: async () => {},
    });
    await router.checkGateJson("p", { label: "t" });
    const body = JSON.parse(
      String(fetchFn.mock.calls[0]![1]?.body),
    ) as { generationConfig?: Record<string, unknown> };
    expect(body.generationConfig?.responseSchema).toBeUndefined();
  });

  it("HTTP 400 with responseSchema warns and falls through cleanly to DeepSeek", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const fetchFn = vi.fn(
      async () => new Response("Invalid JSON schema", { status: 400 }),
    );
    const ds = dsStub();
    const router = new ProviderRouter(geminiCfg, undefined, {
      fetchFn,
      deepseek: ds,
      sleep: async () => {},
    });
    const r = await router.checkGateJson<{ source_supports_fact?: boolean }>(
      "p",
      { label: "t", responseSchema: CONSOLIDATED_CHECK_SCHEMA },
    );
    expect(r.provider).toBe("deepseek");
    expect(r.data.source_supports_fact).toBe(true);
    expect(ds.generateJson).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining(
        "HTTP 400 with responseSchema on model=gemini-flash-lite",
      ),
    );
    warn.mockRestore();
  });

  it("getCheckerOutcome forwards CONSOLIDATED_CHECK_SCHEMA on every checker call", async () => {
    const db = new DelphiDb(":memory:");
    const { d, checkGateJson } = deps(db, (o) => ({
      data: verdict({}),
      provider: o?.onlyProvider ?? "gemini_lite",
    }));
    const res = await runFactChecks(d, m(), cand());
    expect(res.pass).toBe(true);
    expect(checkGateJson).toHaveBeenCalled();
    for (const c of checkGateJson.mock.calls) {
      expect(
        (c[1] as { responseSchema?: unknown }).responseSchema,
      ).toBe(CONSOLIDATED_CHECK_SCHEMA);
    }
    db.close();
  });
});

// ---------------------------------------------------------------------------
// 4. normalizeCheckerResult — array + single-key wrapper unwrapping
// ---------------------------------------------------------------------------
describe("normalizeCheckerResult unwrapping", () => {
  it("unwraps [verdict] arrays", () => {
    const r = normalizeCheckerResult([verdict({})]);
    expect(r?.source_supports_fact).toBe(true);
    expect(r?.exact_entity_match).toBe(true);
    expect(r?.matches_resolution_criteria).toBe(0.9);
  });

  it("unwraps {result}/{data}/{verdict} single-key wrappers", () => {
    for (const key of ["result", "data", "verdict"] as const) {
      const r = normalizeCheckerResult({ [key]: verdict({}) });
      expect(r?.source_supports_fact).toBe(true);
      expect(r?.exact_entity_match).toBe(true);
    }
  });

  it("does NOT unwrap a single-key wrapper whose inner has no checker fields", () => {
    const r = normalizeCheckerResult({ result: { unrelated: 1 } });
    expect(r?.source_supports_fact).toBeUndefined();
    expect(r?.exact_entity_match).toBeUndefined();
  });

  it("keeps source_supports_fact strictly fail-closed inside wrappers", () => {
    expect(
      normalizeCheckerResult({
        result: verdict({ source_supports_fact: "true" as never }),
      })?.source_supports_fact,
    ).toBeUndefined();
    expect(
      normalizeCheckerResult({
        data: verdict({ source_supports_fact: 1 as never }),
      })?.source_supports_fact,
    ).toBeUndefined();
    expect(
      normalizeCheckerResult({
        verdict: verdict({ source_supports_fact: false }),
      })?.source_supports_fact,
    ).toBe(false);
  });

  it("returns null for empty arrays, non-objects and array-of-array", () => {
    expect(normalizeCheckerResult([])).toBeNull();
    expect(normalizeCheckerResult([[]])).toBeNull();
    expect(normalizeCheckerResult(null)).toBeNull();
    expect(normalizeCheckerResult("nope")).toBeNull();
    expect(normalizeCheckerResult(42)).toBeNull();
  });

  it("array + wrapper payloads pass runFactChecks end-to-end", async () => {
    for (const payload of [
      [verdict({})],
      { result: verdict({}) },
      { data: verdict({}) },
    ]) {
      const db = new DelphiDb(":memory:");
      const { d } = deps(db, (o) => ({
        data: payload as never,
        provider: o?.onlyProvider ?? "gemini_lite",
      }));
      const res = await runFactChecks(d, m(), cand());
      expect(res.pass).toBe(true);
      db.close();
    }
  });

  it("source_supports_fact:'true' inside a wrapper still fails runFactChecks", async () => {
    const db = new DelphiDb(":memory:");
    const { d } = deps(db, (o) => ({
      data: {
        result: verdict({ source_supports_fact: "true" as never }),
      } as never,
      provider: o?.onlyProvider ?? "gemini_lite",
    }));
    const res = await runFactChecks(d, m(), cand());
    expect(res.pass).toBe(false);
    db.close();
  });
});

// ---------------------------------------------------------------------------
// 5. [checker-zero] malformed log — raw top-level keys/shape in keys=...
// ---------------------------------------------------------------------------
describe("checker-zero malformed keys logging", () => {
  it("logs keys=<top-level keys> when a malformed object defers", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const db = new DelphiDb(":memory:");
    const { d } = deps(
      db,
      () => ({
        data: { verdict: "nope", extra: 1 } as never,
        provider: "gemini_lite",
      }),
      { onlyCheckerProvider: "gemini_lite" },
    );
    const res = await runFactChecks(d, m(), cand());
    expect(res.checkerUnavailable).toBe(true);
    expect(log).toHaveBeenCalledWith(
      expect.stringContaining(
        "reason=malformed_or_empty_json keys=verdict,extra",
      ),
    );
    log.mockRestore();
    db.close();
  });

  it("logs keys=array(N)[...] for malformed array payloads", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const db = new DelphiDb(":memory:");
    const { d } = deps(
      db,
      () => ({
        data: [{ garbage: 1 }] as never,
        provider: "gemini_lite",
      }),
      { onlyCheckerProvider: "gemini_lite" },
    );
    const res = await runFactChecks(d, m(), cand());
    expect(res.checkerUnavailable).toBe(true);
    expect(log).toHaveBeenCalledWith(
      expect.stringContaining(
        "reason=malformed_or_empty_json keys=array(1)[garbage]",
      ),
    );
    log.mockRestore();
    db.close();
  });

  it("logs keys=<empty> for empty-object payloads", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const db = new DelphiDb(":memory:");
    const { d } = deps(
      db,
      () => ({ data: {} as never, provider: "gemini_lite" }),
      { onlyCheckerProvider: "gemini_lite" },
    );
    const res = await runFactChecks(d, m(), cand());
    expect(res.checkerUnavailable).toBe(true);
    expect(log).toHaveBeenCalledWith(
      expect.stringContaining("reason=malformed_or_empty_json keys=<empty>"),
    );
    log.mockRestore();
    db.close();
  });
});

// ---------------------------------------------------------------------------
// awaitingCheckerRetryMs — 2-min transient backoff vs Gemini reset parking
// ---------------------------------------------------------------------------
describe("awaitingCheckerRetryMs", () => {
  const stubDb = (used: number) =>
    ({ serviceCountSince: () => used }) as never;

  it("returns nowMs + 2min when gemini_lite is far below the 490 daily cap", () => {
    const nowMs = Date.now();
    expect(awaitingCheckerRetryMs(stubDb(30), nowMs)).toBe(
      nowMs + CHECKER_TRANSIENT_BACKOFF_MS,
    );
    expect(CHECKER_TRANSIENT_BACKOFF_MS).toBe(2 * 60_000);
  });

  it("returns nextGeminiResetMs(nowMs) when usage is near/at the cap", () => {
    const nowMs = Date.now();
    expect(awaitingCheckerRetryMs(stubDb(490), nowMs)).toBe(
      nextGeminiResetMs(nowMs),
    );
    expect(awaitingCheckerRetryMs(stubDb(441), nowMs)).toBe(
      nextGeminiResetMs(nowMs),
    );
    expect(awaitingCheckerRetryMs(stubDb(440), nowMs)).toBe(
      nowMs + CHECKER_TRANSIENT_BACKOFF_MS,
    );
  });
});
