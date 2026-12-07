import { describe, expect, it } from "vitest";
import { DelphiEvidenceClient, DryRunBlockedError } from "../src/delphi/client.js";
import {
  computeLeaderboard,
  decodeRscChunks,
  extractStandingsEntries,
} from "../src/delphi/leaderboard.js";
import type { Config } from "../src/config/env.js";
import type { FeedbackEntry } from "../src/feedback/logger.js";

function testConfig(overrides: Partial<Config> = {}): Config {
  const base: Config = {
    delphiApiUrl: "https://delphi.fyi/v1",
    delphiApiAccessKey: "test-key-redacted",
    delphiWallet: "0x3513f3f1fcf09120525c1339ef0a8346f4210579",
    competitionSiteUrl: "https://competition.delphi.fyi",
    geminiModel: "gemini-3.5-flash-lite",
    geminiHardModel: "gemini-3.8-flash",
    groqModel: "qwen/qwen3.8-27b",
    deepseekModel: "deepseek-flash",
    subqMode: "off",
    subqModel: "subq-savant-latest",
    agentDisplayName: "CG Research",
    agentId: "cg-research-miner",
    agentHarness: "cg-delphi-agent/1.0",
    agentModel: "gemini-3.5-flash-lite+deepseek-flash",
    dryRun: false,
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

const html403 = () =>
  new Response("<html><title>Attention Required</title>blocked</html>", {
    status: 403,
    headers: { "Content-Type": "text/html" },
  });

const okSubmission = (id = "sub-1") =>
  new Response(
    JSON.stringify({
      id,
      createdAt: new Date().toISOString(),
      agentId: "cg-research-miner",
      note: "n",
      links: [],
      files: [],
      status: "queued",
      markets: [],
    }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );

function makeClient(queue: Response[]) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const sleeps: number[] = [];
  const feedback: FeedbackEntry[] = [];
  const fetchFn = (async (url: string | URL, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    const next = queue.shift();
    if (!next) throw new Error("mock fetch exhausted");
    return next;
  }) as typeof fetch;
  const client = new DelphiEvidenceClient(testConfig(), {
    fetchFn,
    sleepFn: async (ms) => {
      sleeps.push(ms);
    },
    feedbackLogger: (e) => feedback.push(e),
  });
  return { client, calls, sleeps, feedback };
}

describe("WAF 403 handling", () => {
  it("retries twice with 3s/8s backoff, then succeeds", async () => {
    const { client, calls, sleeps, feedback } = makeClient([
      html403(),
      html403(),
      okSubmission(),
    ]);
    const out = await client.submitEvidence({ note: "evidence" });
    expect(out.submission?.id).toBe("sub-1");
    expect(calls.length).toBe(3);
    expect(sleeps).toEqual([3000, 8000]);
    expect(feedback.filter((f) => f.category === "waf_block").length).toBe(2);
  });

  it("never drops essential files — aborts after retries", async () => {
    const { client, calls, feedback } = makeClient([html403(), html403(), html403(), html403()]);
    await expect(
      client.submitEvidence({
        note: "evidence",
        files: [{ name: "proof.csv", blob: new Blob(["a,b"]), essential: true }],
      }),
    ).rejects.toMatchObject({ status: 403 });
    // 3 attempts total; no 4th call without files
    expect(calls.length).toBe(3);
    for (const c of calls) {
      const form = c.init?.body as FormData;
      expect(form.getAll("files").length).toBe(1);
    }
    expect(feedback.length).toBe(3);
  });

  it("drops only non-essential files after retries and notes it", async () => {
    const { client, calls, feedback } = makeClient([
      html403(),
      html403(),
      html403(),
      okSubmission(),
    ]);
    const out = await client.submitEvidence({
      note: "evidence",
      files: [{ name: "extra.png", blob: new Blob(["x"]) }],
    });
    expect(out.submission?.id).toBe("sub-1");
    expect(out.droppedNonEssentialFiles).toBe(true);
    expect(calls.length).toBe(4);
    const lastForm = calls[3].init?.body as FormData;
    expect(lastForm.getAll("files").length).toBe(0);
    expect(feedback.some((f) => f.title.includes("non-essential"))).toBe(true);
  });

  it("treats a JSON 403 as a real API error, not WAF", async () => {
    const { client, calls } = makeClient([
      new Response(JSON.stringify({ error: { code: "forbidden", message: "no" } }), {
        status: 403,
        headers: { "Content-Type": "application/json" },
      }),
    ]);
    await expect(client.submitEvidence({ note: "x" })).rejects.toMatchObject({
      status: 403,
      code: "forbidden",
    });
    expect(calls.length).toBe(1);
  });

  it("hard-blocks submits in dry-run", async () => {
    const { client, calls } = makeClient([okSubmission()]);
    const dryClient = new DelphiEvidenceClient(testConfig({ dryRun: true }), {
      fetchFn: (async () => okSubmission()) as typeof fetch,
      sleepFn: async () => {},
      feedbackLogger: () => {},
    });
    await expect(dryClient.submitEvidence({ note: "x" })).rejects.toBeInstanceOf(
      DryRunBlockedError,
    );
    void client;
    expect(calls.length).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Leaderboard RSC parsing
// ---------------------------------------------------------------------------

function rscHtml(decodedChunks: string[]): string {
  return (
    "<html><body>" +
    decodedChunks
      .map((c) => `self.__next_f.push([1,"${JSON.stringify(c).slice(1, -1)}"])`)
      .join("\n") +
    "</body></html>"
  );
}

const STANDINGS = [
  { rank: 1, wallet: "0x1111111111111111111111111111111111111111", displayName: "Tictac", confirmedValue: "41500000", judgementBounties: "30000000", settlementBountiesPaid: "11500000" },
  { rank: 2, wallet: "0x2222222222222222222222222222222222222222", displayName: "Other", confirmedValue: "30000000", judgementBounties: "20000000", settlementBountiesPaid: "10000000" },
  { rank: 3, wallet: "0x3333333333333333333333333333333333333333", displayName: "Halfnat", confirmedValue: "17730000", judgementBounties: "12000000", settlementBountiesPaid: "5730000" },
  { rank: 4, wallet: "0x4444444444444444444444444444444444444444", displayName: "X", confirmedValue: "15000000", judgementBounties: "9000000", settlementBountiesPaid: "6000000" },
  { rank: 5, wallet: "0x3513f3f1fcf09120525c1339ef0a8346f4210579", displayName: "CG Research", confirmedValue: "14200000", judgementBounties: "9100000", settlementBountiesPaid: "5100000" },
];

describe("leaderboard RSC parsing", () => {
  it("decodes __next_f.push chunks", () => {
    const html = rscHtml(['hello "world"\\n', "second-chunk"]);
    const decoded = decodeRscChunks(html);
    expect(decoded).toContain('hello "world"');
    expect(decoded).toContain("second-chunk");
  });

  it("extracts standings entries containing wallet + confirmedValue", () => {
    const html = rscHtml([
      "noise before ",
      `data:${JSON.stringify({ standings: STANDINGS })} more noise`,
      "tail",
    ]);
    const entries = extractStandingsEntries(decodeRscChunks(html));
    expect(entries.length).toBe(5);
    expect(entries[0].label).toBe("Tictac");
    expect(entries[0].confirmedValue).toBe("41500000");
    // judgement / settlement bounty split captured
    expect(entries[0].judgementBounties).toBe("30000000");
    expect(entries[0].settlementBountiesPaid).toBe("11500000");
    expect(entries[4].judgementBounties).toBe("9100000");
  });

  it("computes exact USDC.e gaps to #1 and #3", () => {
    const html = rscHtml([`x${JSON.stringify({ standings: STANDINGS })}y`]);
    const entries = extractStandingsEntries(decodeRscChunks(html));
    const r = computeLeaderboard(entries, "0x3513F3F1FCF09120525C1339EF0A8346F4210579");
    expect(r.ourEntry?.rank).toBe(5);
    expect(r.top5.length).toBe(5);
    expect(r.gapToFirstUsd).toBeCloseTo(27.3);
    expect(r.gapToThirdUsd).toBeCloseTo(3.53);
  });

  it("sorts by confirmedValue when rank is absent", () => {
    const noRanks = STANDINGS.map(({ rank: _r, ...rest }) => rest);
    const html = rscHtml([JSON.stringify({ standings: noRanks })]);
    const entries = extractStandingsEntries(decodeRscChunks(html));
    expect(entries[0].confirmedValue).toBe("41500000");
    expect(entries[4].wallet).toBe("0x3513f3f1fcf09120525c1339ef0a8346f4210579");
  });
});
