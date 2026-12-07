import { describe, expect, it } from "vitest";
import type { Config } from "../src/config/env.js";
import {
  answersToScoreCandidate,
  DECISIONS_ENDPOINT,
  evaluatePreCheck,
  GeminiDecisionsClient,
  GeminiDecisionsError,
  type DecisionAnswer,
} from "../src/llm/geminiDecisions.js";
import { ProviderRouter } from "../src/llm/providerRouter.js";
import { DelphiDb } from "../src/db/sqlite.js";

function testConfig(overrides: Partial<Config> = {}): Config {
  const base: Config = {
    delphiApiUrl: "https://delphi.fyi/v1",
    delphiApiAccessKey: "test-key-redacted",
    delphiWallet: "0x3513f3f1fcf09120525c1339ef0a8346f4210579",
    competitionSiteUrl: "https://competition.delphi.fyi",
    geminiApiKey: "test-gemini-key",
    geminiModel: "gemini-3.5-flash-lite",
    geminiHardModel: "gemini-3.8-flash",
    groqApiKey: "test-groq-key",
    groqModel: "qwen/qwen3.8-27b",
    openrouterApiKey: "test-or-key",
    deepseekModel: "deepseek-flash",
    subqMode: "off",
    subqModel: "subq-savant-latest",
    agentDisplayName: "CG Research",
    agentId: "cg-research-miner",
    agentHarness: "cg-delphi-agent/1.0",
    agentModel: "gemini-3.5-flash-lite+deepseek-flash",
    dryRun: true,
    dataDir: "./data",
    artifactsDir: "./artifacts",
    concordiumNetwork: "testnet",
    concordiumMcpUrl: "https://agent-registry-mcp.concordium.com",
    concordiumAgentUri: "https://hackathon.creativegrace.tech/.well-known/agent-card.json",
    concordiumX402PriceMicroCcd: "100000",
    concordiumWalletProxyUrl: "https://wallet-proxy.testnet.concordium.com",
  };
  return Object.assign(base, overrides);
}

const noul = (n: number): DecisionAnswer => ({ type: "noul", noul: n });
const score = (s: number): DecisionAnswer => ({ type: "score", score: s });
const choice = (c: string): DecisionAnswer => ({ type: "choice", choice: c });

/** Exact live schema: answers keyed by question key (6th = forecast restatement). */
const precheckAnswers = (
  a: [number, number, number, number, number],
  restatement = 0.1,
): Record<string, DecisionAnswer> => ({
  in_data_sources: noul(a[0]),
  in_mainstream_news: noul(a[1]),
  is_duplicate_own: noul(a[2]),
  matches_resolution_criteria: noul(a[3]),
  is_verifiable_fact: noul(a[4]),
  is_public_forecast_restatement: noul(restatement),
});
const soAnswers = (
  scores: [number, number, number, number],
  dir: string,
  safety: number,
): Record<string, DecisionAnswer> => ({
  novelty_score: score(scores[0]),
  relevance_score: score(scores[1]),
  source_strength_score: score(scores[2]),
  overall_score: score(scores[3]),
  direction: choice(dir),
  safety_clean: noul(safety),
});

const jsonResponse = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });

describe("evaluatePreCheck — deterministic drop rule", () => {
  const passAnswers = precheckAnswers([0.1, 0.1, 0.1, 0.9, 0.95]);

  it("passes when all five nouls are on the right side", () => {
    const r = evaluatePreCheck(passAnswers);
    expect(r.pass).toBe(true);
    expect(r.reasons).toHaveLength(0);
  });

  it("drops when in_data_sources >= 0.65", () => {
    const r = evaluatePreCheck(precheckAnswers([0.7, 0.1, 0.1, 0.9, 0.9]));
    expect(r.pass).toBe(false);
    expect(r.reasons[0]).toMatch(/in_data_sources/);
  });

  it("drops when in_mainstream_news >= 0.70", () => {
    const r = evaluatePreCheck(precheckAnswers([0.1, 0.75, 0.1, 0.9, 0.9]));
    expect(r.pass).toBe(false);
    expect(r.reasons[0]).toMatch(/in_mainstream_news/);
  });

  it("drops when is_duplicate_own >= 0.65", () => {
    const r = evaluatePreCheck(precheckAnswers([0.1, 0.1, 0.66, 0.9, 0.9]));
    expect(r.pass).toBe(false);
    expect(r.reasons[0]).toMatch(/is_duplicate_own/);
  });

  it("drops when matches_resolution_criteria < 0.55 (wrong series/station)", () => {
    const r = evaluatePreCheck(precheckAnswers([0.1, 0.1, 0.1, 0.4, 0.9]));
    expect(r.pass).toBe(false);
    expect(r.reasons[0]).toMatch(/matches_resolution_criteria/);
  });

  it("drops when is_verifiable_fact < 0.60", () => {
    const r = evaluatePreCheck(precheckAnswers([0.1, 0.1, 0.1, 0.9, 0.5]));
    expect(r.pass).toBe(false);
    expect(r.reasons[0]).toMatch(/is_verifiable_fact/);
  });

  it("drops forecast restatement ONLY at >= 0.75 (primary records pass)", () => {
    // A parliamentary/court primary record scoring 0.68 must survive —
    // the 0.55 bar nuked every gov/court/stats candidate in the first
    // reboot dry-run; 0.75 only catches genuine forecast restatements.
    const primary = evaluatePreCheck(precheckAnswers([0.1, 0.1, 0.1, 0.9, 0.9], 0.68));
    expect(primary.pass).toBe(true);
    const restatement = evaluatePreCheck(
      precheckAnswers([0.1, 0.1, 0.1, 0.9, 0.9], 0.8),
    );
    expect(restatement.pass).toBe(false);
    expect(restatement.reasons[0]).toMatch(/is_public_forecast_restatement/);
  });
});

describe("answersToScoreCandidate — calibrated rubric mapping", () => {
  it("maps 0..9 scores to 1..10, choice->direction, noul>=0.70->safety", () => {
    const c = answersToScoreCandidate(
      soAnswers([7, 8, 8, 7], "no", 0.9),
      0.3,
    );
    expect(c.novelty).toBe(8);
    expect(c.relevance).toBe(9);
    expect(c.sourceStrength).toBe(9);
    expect(c.overall).toBe(8);
    expect(c.direction).toBe("no");
    expect(c.safetyPassed).toBe(true);
    expect(c.contradictsStrongOdds).toBe(false);
  });

  it("flags contradictsStrongOdds when evidence fights extreme odds", () => {
    const c = answersToScoreCandidate(
      soAnswers([5, 5, 5, 5], "no", 0.8),
      0.9,
    );
    expect(c.contradictsStrongOdds).toBe(true);
  });

  it("fails safety below the 0.70 noul threshold", () => {
    const c = answersToScoreCandidate(
      soAnswers([7, 7, 7, 7], "yes", 0.5),
      0.5,
    );
    expect(c.safetyPassed).toBe(false);
    expect(c.safetyIssues?.length).toBeGreaterThan(0);
  });

  it("'unclear' direction survives (fails closed at the agreement gate)", () => {
    const c = answersToScoreCandidate(
      soAnswers([7, 7, 7, 7], "unclear", 0.9),
      0.5,
    );
    expect(c.direction).toBe("unclear");
    expect(c.contradictsStrongOdds).toBe(false);
  });
});

describe("GeminiDecisionsClient — live-verified schema", () => {
  it("POSTs {model, input, questions:{key:q}} to /v1beta/decisions", async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const fetchFn = (async (url: string | URL, init?: RequestInit) => {
      calls.push({ url: String(url), init });
      return jsonResponse({
        answers: { q1: { type: "noul", noul: 0.42, confidence: 0.9 } },
        usage: { total_input_tokens: 538, total_output_tokens: 0, total_tokens: 538 },
      });
    }) as typeof fetch;
    const c = new GeminiDecisionsClient({ apiKey: "k", fetchFn });
    const r = await c.decideQuestions("shared ctx", {
      q1: {
        type: "noul",
        instructions: "i",
        criteria: { true_description: "t", false_description: "f" },
      },
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(DECISIONS_ENDPOINT);
    const body = JSON.parse(String(calls[0].init?.body)) as {
      model: string; input: string; questions: Record<string, unknown>;
    };
    expect(body.model).toBe("gemini-decision-1");
    expect(body.input).toBe("shared ctx");
    expect(Object.keys(body.questions)).toEqual(["q1"]);
    // input is shared — NOT embedded inside each question's instructions
    expect(JSON.stringify(body.questions)).not.toContain("shared ctx");
    expect((calls[0].init?.headers as Record<string, string>)["x-goog-api-key"]).toBe("k");
    expect(r.answers.q1).toMatchObject({ type: "noul", noul: 0.42 });
    expect(r.usage?.total_tokens).toBe(538);
  });

  it("throws on a response without an answers map", async () => {
    const fetchFn = (async () => jsonResponse({ unexpected: true })) as typeof fetch;
    const c = new GeminiDecisionsClient({ apiKey: "k", fetchFn });
    await expect(c.decideQuestions("i", {})).rejects.toBeInstanceOf(GeminiDecisionsError);
  });

  it("surfaces 429 with parsed retry-after", async () => {
    const fetchFn = (async () =>
      new Response("rate limited", {
        status: 429,
        headers: { "retry-after": "17" },
      })) as typeof fetch;
    const c = new GeminiDecisionsClient({ apiKey: "k", fetchFn });
    await expect(
      c.decideQuestions("i", {
        q: { type: "noul", instructions: "x", criteria: { true_description: "t", false_description: "f" } },
      }),
    ).rejects.toSatisfy(
      (e: unknown) =>
        e instanceof GeminiDecisionsError && e.status === 429 && e.retryAfterMs === 17_000,
    );
  });
});

describe("ProviderRouter — gemini_decisions service", () => {
  const noSleep = async () => {};

  function routerWithDecisionsFetch(
    handler: (url: string, init?: RequestInit) => Response | Promise<Response>,
  ) {
    const calls: string[] = [];
    const fetchFn = (async (url: string | URL, init?: RequestInit) => {
      calls.push(String(url));
      return handler(String(url), init);
    }) as typeof fetch;
    const db = new DelphiDb(":memory:");
    const router = new ProviderRouter(testConfig(), db, { fetchFn, sleep: noSleep });
    return { router, db, calls };
  }

  const passPrecheckBatch = {
    answers: precheckAnswers([0.1, 0.1, 0.1, 0.9, 0.95]),
    usage: { total_input_tokens: 500, total_output_tokens: 0, total_tokens: 500 },
  };

  it("decisionsPreCheck runs ONE batched call and returns calibrated verdict", async () => {
    const { router, calls } = routerWithDecisionsFetch(() => jsonResponse(passPrecheckBatch));
    const r = await router.decisionsPreCheck("ctx");
    expect(r).not.toBeNull();
    expect(r!.pass).toBe(true);
    expect(r!.matchesResolutionCriteria).toBe(0.9);
    expect(calls.filter((u) => u.includes("/v1beta/decisions"))).toHaveLength(1);
    expect(router.callsLeftToday("gemini_decisions")).toBe(489);
  });

  it("decisionsPreCheck returns null (non-blocking) when Decisions is down", async () => {
    const { router } = routerWithDecisionsFetch(() => jsonResponse({ boom: 1 }, 500));
    const r = await router.decisionsPreCheck("ctx");
    expect(r).toBeNull();
  });

  it("scoreSecondOpinionJson prefers gemini_decisions and maps the rubric", async () => {
    const batch = {
      answers: soAnswers([8, 8, 8, 7], "yes", 0.95),
      usage: { total_input_tokens: 700, total_tokens: 700 },
    };
    const { router } = routerWithDecisionsFetch(() => jsonResponse(batch));
    const r = await router.scoreSecondOpinionJson("prompt", "so", { oddsYes: 0.5 });
    expect(r.provider).toBe("gemini_decisions");
    expect(r.model).toBe("gemini-decision-1");
    expect(r.data.novelty).toBe(9);
    expect(r.data.overall).toBe(8);
    expect(r.data.direction).toBe("yes");
    expect(r.data.safetyPassed).toBe(true);
  });

  it("429 on Decisions cools down the provider and falls through to groq", async () => {
    let decisionCalls = 0;
    const { router } = routerWithDecisionsFetch((url) => {
      if (url.includes("/v1beta/decisions")) {
        decisionCalls++;
        return new Response("quota", { status: 429, headers: { "retry-after": "3600" } });
      }
      // groq / openrouter OpenAI-compat endpoint
      return jsonResponse({
        choices: [
          {
            message: {
              content: JSON.stringify({
                novelty: 7,
                relevance: 7,
                sourceStrength: 7,
                overall: 7,
                direction: "yes",
                contradictsStrongOdds: false,
                safetyPassed: true,
                safetyIssues: [],
                verdictPrediction: "paid",
                rationale: "groq so",
              }),
            },
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 5 },
      });
    });
    const r = await router.scoreSecondOpinionJson("p", "so");
    expect(r.provider).toBe("groq");
    expect(r.data.overall).toBe(7);
    // Cooldown persists: a second call must NOT hit the decisions endpoint.
    const r2 = await router.scoreSecondOpinionJson("p", "so");
    expect(r2.provider).toBe("groq");
    expect(decisionCalls).toBe(1);
  });

  it("recovers after cooldown expiry and uses Decisions again", async () => {
    let first = true;
    const { router } = routerWithDecisionsFetch((url) => {
      if (url.includes("/v1beta/decisions") && first) {
        return new Response("quota", { status: 429, headers: { "retry-after": "0" } });
      }
      if (url.includes("/v1beta/decisions")) {
        return jsonResponse({ answers: soAnswers([9, 9, 9, 8], "yes", 0.99) });
      }
      return jsonResponse({
        choices: [{ message: { content: "{}" } }],
        usage: {},
      });
    });
    await router.scoreSecondOpinionJson("p", "so").catch(() => null);
    first = false;
    const r2 = await router.scoreSecondOpinionJson("p", "so");
    expect(r2.provider).toBe("gemini_decisions");
    expect(r2.data.novelty).toBe(10);
  });
});
