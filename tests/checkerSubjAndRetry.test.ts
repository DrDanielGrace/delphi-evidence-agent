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
import { CheckerUnavailableError } from "../src/llm/providerRouter.js";
import {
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
