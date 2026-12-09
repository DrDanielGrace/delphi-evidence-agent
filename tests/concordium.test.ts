import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import type { Config } from "../src/config/env.js";
import { DelphiDb } from "../src/db/sqlite.js";
import {
  CONCORDIUM_CONTRACTS,
  ConcordiumMcpClient,
} from "../src/concordium/mcpClient.js";
import {
  agentCardPath,
  defaultCardInput,
  getServedAgentCard,
  saveAgentCard,
  sha256Hex,
} from "../src/concordium/agentCard.js";
import {
  appendAuditEvent,
  computeEntryHash,
  getAuditTrail,
  getLatestAuditEventByType,
  syncDelphiJudgedToAudit,
  verifyAuditChain,
} from "../src/concordium/auditTrail.js";
import { evaluateCounterpartyPolicy } from "../src/concordium/policy.js";
import {
  buildPaymentRequirements,
  decodeCborTextMemo,
  handleX402EvidenceRequest,
  issueX402Challenge,
  parseXPaymentHeader,
  verifyX402ReceiptProof,
} from "../src/concordium/x402.js";
import type Database from "better-sqlite3";
import { createUiServer } from "../src/web/server.js";

const dirs: string[] = [];
function tmpDir(): string {
  const d = mkdtempSync(join(tmpdir(), "cg-concordium-test-"));
  dirs.push(d);
  return d;
}
function tmpDb(): DelphiDb {
  return new DelphiDb(join(tmpDir(), "t.sqlite"));
}
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function testCfg(dataDir: string): Config {
  return {
    delphiApiUrl: "https://delphi.test",
    delphiWallet: "0xdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef",
    competitionSiteUrl: "https://competition.delphi.test",
    geminiModel: "g",
    deepseekModel: "d",
    subqMode: "off",
    subqModel: "subq-savant-latest",
    agentId: "t",
    agentDisplayName: "t",
    agentHarness: "t",
    agentModel: "t",
    dryRun: true,
    dataDir,
    artifactsDir: dataDir,
    concordiumNetwork: "testnet",
    concordiumMcpUrl: "https://mcp.test",
    concordiumOwnerAccount: "3yZe7dDfGhJkLmNpQrStUvWxYzAbCdEfGh",
    concordiumAgentBadge: "badgetoken123",
    concordiumAgentTokenId: "42",
    concordiumAgentUri:
      "https://hackathon.creativegrace.tech/.well-known/agent-card.json",
    concordiumX402PriceMicroCcd: "100000",
    concordiumWalletProxyUrl: "https://wallet-proxy.test",
  };
}

/** Insert a judged submission + its market, return the submission id. */
function seedJudged(
  db: DelphiDb,
  note: string,
  question = "Will the council approve the proposal?",
): number {
  const address = `mkt-${Math.random().toString(36).slice(2, 10)}`;
  db.upsertMarket({
    address,
    question,
    category: "politics",
    status: "open",
    evidenceOpen: true,
    evidenceCutoffAt: "",
    closesAt: "",
    listedAt: "",
    odds: { yes: 0.5, no: 0.5 },
    pots: { judgement: "10", settlement: "10" },
    potsRemaining: { judgement: "10", settlement: "10" },
    dataSources: [],
    resolutionCriteria: "",
    delphiUrl: "",
  });
  const delphiId = `d-${Math.random().toString(36).slice(2, 10)}`;
  const id = db.recordSubmission({
    delphiId,
    marketAddress: address,
    direction: "yes",
    note,
    status: "submitted",
    sourceType: "official_api",
    sourceLanguage: "en",
  });
  db.updateSubmissionByDelphiId(delphiId, {
    status: "judged",
    verdict: "accepted",
    bountyAmount: "1250000", // micro-USDC = $1.25
    judged: true,
  });
  return id;
}

function mockMcp(overrides: Record<string, unknown> = {}) {
  return {
    checkBadge: async () => ({ badge_valid: true }),
    // realistic finalized wallet transfer; matches testCfg owner + PAYER below
    checkTxStatus: async () => ({
      status: "finalized",
      outcome: "success",
      to: "3yZe7dDfGhJkLmNpQrStUvWxYzAbCdEfGh",
      sender: "4BvtFmNqRzXyHjKdPsTwGhCaEvUiWnMpQ",
      amount: "100000",
    }),
    buildSetAgentUriRest: async () => ({
      contract_address: { index: 12802, subindex: 0 },
      receive_name: "agent_registry.set_agent_uri",
      parameter_json: { agent_uri: "https://x.test/card.json" },
      suggested_energy: 30000,
    }),
    ...overrides,
  } as unknown as ConcordiumMcpClient;
}

const TX = "ab".repeat(32);
const PAYER = "4BvtFmNqRzXyHjKdPsTwGhCaEvUiWnMpQ";

function xPaymentHeader(obj: unknown): string {
  return Buffer.from(JSON.stringify(obj), "utf8").toString("base64");
}

/** CBOR-encode a UTF-8 text string the way a wallet memo looks on-chain. */
function encodeCborTextMemo(str: string): string {
  const buf = Buffer.from(str, "utf8");
  let head: Buffer;
  if (buf.length < 24) head = Buffer.from([0x60 + buf.length]);
  else if (buf.length < 256) head = Buffer.from([0x78, buf.length]);
  else {
    head = Buffer.alloc(3);
    head[0] = 0x79;
    head.writeUInt16BE(buf.length, 1);
  }
  return Buffer.concat([head, buf]).toString("hex");
}

/**
 * Issue a fresh server challenge, then call the evidence handler with a
 * signed payment bound to it (matching to/sender/amount/memo by default).
 */
async function payWithChallenge(
  cfg: Config,
  db: DelphiDb,
  opts: {
    txHash?: string;
    payerAccount?: string;
    challengeId?: string;
    payerBadge?: string;
    txStatus?: Record<string, unknown>;
    mcp?: Record<string, unknown>;
  } = {},
) {
  const chal = issueX402Challenge(db, cfg);
  const payerAccount = opts.payerAccount ?? PAYER;
  const txStatus = {
    status: "finalized",
    outcome: "success",
    to: chal.payTo,
    sender: payerAccount,
    amount: chal.amountMicroCcd,
    memo: encodeCborTextMemo(chal.expectedMemo),
    ...opts.txStatus,
  };
  const reqHeader = xPaymentHeader({
    txHash: opts.txHash ?? TX,
    payerAccount,
    challengeId: opts.challengeId ?? chal.challengeId,
    ...(opts.payerBadge ? { payerBadge: opts.payerBadge } : {}),
  });
  return handleX402EvidenceRequest({
    reqHeader,
    cfg,
    db,
    mcpClient: mockMcp({
      checkTxStatus: async () => txStatus,
      ...opts.mcp,
    }),
    resourceUrl: "https://x.test/r",
  });
}

describe("agent card serving", () => {
  it("serves a generated draft with byte-exact sha256 and no secrets", () => {
    const cfg = testCfg(tmpDir());
    const card = getServedAgentCard(cfg);
    expect(card.source).toBe("generated_draft");
    expect(card.sha256).toBe(sha256Hex(card.raw));
    const parsed = JSON.parse(card.raw) as Record<string, unknown>;
    expect(parsed.type).toBe(
      "https://eips.ethereum.org/EIPS/eip-8004#registration-v1",
    );
    expect(parsed.name).toBe("CG Research Evidence Agent");
    expect(parsed.x402Support).toBe(true);
    expect(
      (parsed.provider as Record<string, string>).organization,
    ).toBe("Creative Grace Studios");
    // Concordium badge extension populated from config
    const caps = parsed.capabilities as {
      extensions: { params?: { badge?: string } }[];
    };
    expect(caps.extensions[0].params?.badge).toBe("badgetoken123");
    // zero secret leakage
    expect(card.raw).not.toContain(cfg.delphiWallet);
    expect(card.raw).not.toMatch(/0x[a-fA-F0-9]{40}/);
    expect(card.raw.toLowerCase()).not.toMatch(
      /api[_-]?key|secret|webhook/,
    );
  });

  it("serves cfg.concordiumCardPath bytes verbatim when set", () => {
    const dir = tmpDir();
    const cfg = testCfg(dir);
    const external = join(dir, "deployed-card.json");
    const rawJson = '{"deployed":true, "tokenId": "1851" , "spaced":  [ 9 ]}';
    writeFileSync(external, rawJson, "utf8");
    cfg.concordiumCardPath = external;
    // A different anchored file in dataDir must NOT take precedence.
    saveAgentCard(dir, '{"dataDir":"card"}');
    const card = getServedAgentCard(cfg);
    expect(card.source).toBe("anchored_file");
    expect(card.raw).toBe(rawJson);
    expect(card.sha256).toBe(sha256Hex(rawJson));
    // Falls back to dataDir card when concordiumCardPath is missing on disk.
    cfg.concordiumCardPath = join(dir, "nonexistent.json");
    expect(getServedAgentCard(cfg).raw).toBe('{"dataDir":"card"}');
  });

  it("serves anchored file bytes verbatim (no re-serialization)", () => {
    const dir = tmpDir();
    const cfg = testCfg(dir);
    // Weird whitespace + unicode that re-serialization would destroy.
    const rawJson = '{  "name":"Cité ✓ Agent",\r\n\t"weird": [1,  2 ]}';
    const saved = saveAgentCard(dir, rawJson);
    expect(saved.path).toBe(agentCardPath(dir));
    const card = getServedAgentCard(cfg);
    expect(card.source).toBe("anchored_file");
    expect(card.raw).toBe(rawJson);
    const expected = createHash("sha256")
      .update(readFileSync(saved.path))
      .digest("hex");
    expect(card.sha256).toBe(expected);
    expect(card.sha256).toBe(saved.sha256);
  });

  it("defaultCardInput carries the three skills and operator identity", () => {
    const input = defaultCardInput(testCfg(tmpDir()));
    const skills = input.skills as { id: string }[];
    expect(skills.map((s) => s.id)).toEqual([
      "primary-source-evidence-mining",
      "x402-verified-intelligence",
      "eu-ai-act-audit-trail",
    ]);
    expect(
      (input.provider as Record<string, string>).organization,
    ).toBe("Creative Grace Studios");
  });
});

describe("ConcordiumMcpClient", () => {
  function mockFetch(body: unknown, init?: { sse?: boolean; status?: number }) {
    const calls: { url: string; init?: RequestInit }[] = [];
    const text = init?.sse
      ? `event: message\ndata: ${typeof body === "string" ? body : JSON.stringify(body)}\n\n`
      : typeof body === "string"
        ? body
        : JSON.stringify(body);
    const f = (async (url: string | URL | Request, i?: RequestInit) => {
      calls.push({ url: String(url), init: i });
      return new Response(text, {
        status: init?.status ?? 200,
        headers: {
          "Content-Type": init?.sse
            ? "text/event-stream"
            : "application/json",
        },
      });
    }) as unknown as typeof fetch;
    return { f, calls };
  }

  it("posts JSON-RPC tools/call and parses content[0].text JSON", async () => {
    const { f, calls } = mockFetch({
      jsonrpc: "2.0",
      id: 1,
      result: { content: [{ type: "text", text: '{"ok":true,"n":7}' }] },
    });
    const c = new ConcordiumMcpClient({ mcpUrl: "https://mcp.test", fetchImpl: f });
    const out = await c.callMcpTool<{ ok: boolean; n: number }>("my_tool", {
      a: 1,
    });
    expect(out).toEqual({ ok: true, n: 7 });
    expect(calls[0].url).toBe("https://mcp.test/mcp");
    const sent = JSON.parse(String(calls[0].init?.body)) as Record<
      string,
      unknown
    >;
    expect(sent.jsonrpc).toBe("2.0");
    expect(sent.method).toBe("tools/call");
    expect((sent.params as Record<string, unknown>).name).toBe("my_tool");
    expect(calls[0].init?.headers).toMatchObject({
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    });
  });

  it("handles SSE data: frames and returns raw text when not JSON", async () => {
    const sse = mockFetch(
      {
        jsonrpc: "2.0",
        id: 1,
        result: { content: [{ type: "text", text: "plain answer" }] },
      },
      { sse: true },
    );
    const c = new ConcordiumMcpClient({
      mcpUrl: "https://mcp.test",
      fetchImpl: sse.f,
    });
    expect(await c.callMcpTool<string>("t", {})).toBe("plain answer");
  });

  it("throws on isError results and JSON-RPC error fields", async () => {
    const errRes = mockFetch({
      jsonrpc: "2.0",
      id: 1,
      result: {
        isError: true,
        content: [{ type: "text", text: "tool exploded" }],
      },
    });
    const c1 = new ConcordiumMcpClient({
      mcpUrl: "https://mcp.test",
      fetchImpl: errRes.f,
    });
    await expect(c1.callMcpTool("t", {})).rejects.toThrow("tool exploded");

    const rpcErr = mockFetch({
      jsonrpc: "2.0",
      id: 1,
      error: { code: -32601, message: "method not found" },
    });
    const c2 = new ConcordiumMcpClient({
      mcpUrl: "https://mcp.test",
      fetchImpl: rpcErr.f,
    });
    await expect(c2.callMcpTool("t", {})).rejects.toThrow("method not found");
  });

  it("buildAgentCard returns canonical card_json + sha256", async () => {
    const cardJson = '{"type":"registration","name":"X"}';
    const { f } = mockFetch({
      jsonrpc: "2.0",
      id: 1,
      result: {
        content: [
          { type: "text", text: JSON.stringify({ card_json: cardJson }) },
        ],
      },
    });
    const c = new ConcordiumMcpClient({ mcpUrl: "https://mcp.test", fetchImpl: f });
    const built = await c.buildAgentCard({ name: "X" });
    expect(built.rawJson).toBe(cardJson);
    expect(built.sha256Hex).toBe(sha256Hex(cardJson));
  });

  it("buildAgentCard also extracts agent_card_json / json fields", async () => {
    for (const field of ["agent_card_json", "json"] as const) {
      const cardJson = `{"field":"${field}"}`;
      const { f } = mockFetch({
        jsonrpc: "2.0",
        id: 1,
        result: {
          content: [
            {
              type: "text",
              text: JSON.stringify({ [field]: cardJson }),
            },
          ],
        },
      });
      const c = new ConcordiumMcpClient({
        mcpUrl: "https://mcp.test",
        fetchImpl: f,
      });
      const built = await c.buildAgentCard({});
      expect(built.rawJson).toBe(cardJson);
      expect(built.sha256Hex).toBe(sha256Hex(cardJson));
    }
  });

  it("buildRegister forwards { sender, agent_uri, metadata_hash_hex, network }", async () => {
    const { f, calls } = mockFetch({
      jsonrpc: "2.0",
      id: 1,
      result: { content: [{ type: "text", text: '{"tx":"payload"}' }] },
    });
    const c = new ConcordiumMcpClient({ mcpUrl: "https://mcp.test", fetchImpl: f });
    await c.buildRegister({
      sender: "4BvtFmNqRzXyHjKdPsTwGhCaEvUiWnMpQ",
      agent_uri: "https://x.test/card.json",
      metadata_hash_hex: "ab".repeat(32),
      network: "testnet",
    });
    const sent = JSON.parse(String(calls[0].init?.body)) as {
      params: { name: string; arguments: Record<string, unknown> };
    };
    expect(sent.params.name).toBe("build_register");
    expect(sent.params.arguments).toEqual({
      sender: "4BvtFmNqRzXyHjKdPsTwGhCaEvUiWnMpQ",
      agent_uri: "https://x.test/card.json",
      metadata_hash_hex: "ab".repeat(32),
      network: "testnet",
    });
  });

  it("hits the expected REST endpoints for badges and tx status", async () => {
    const { f, calls } = mockFetch({ badge_valid: true, status: "finalized" });
    const c = new ConcordiumMcpClient({
      mcpUrl: "https://mcp.test",
      walletProxyUrl: "https://wp.test",
      fetchImpl: f,
    });
    await c.checkBadge("badgeABC123", "testnet");
    expect(calls[0].url).toBe(
      "https://mcp.test/v1/check-badge/badgeABC123?network=testnet",
    );
    await c.verifyAgentCard("tok 42");
    expect(calls[1].url).toBe(
      "https://mcp.test/v1/verify-agent-card/tok%2042",
    );
    await c.checkTxStatus(TX);
    expect(calls[2].url).toBe(`https://wp.test/v0/submissionStatus/${TX}`);
  });

  it("buildSetAgentUriRest hits /v1/build-set-agent-uri with query params", async () => {
    const { f, calls } = mockFetch({ payload: { tx: "ready" } });
    const c = new ConcordiumMcpClient({
      mcpUrl: "https://mcp.test",
      fetchImpl: f,
    });
    const out = await c.buildSetAgentUriRest("badgeXYZ", {
      metadataHashHex: "ab".repeat(32),
      agentUri: "https://x.test/card.json",
      sender: "4BvtFmNqRzXyHjKdPsTwGhCaEvUiWnMpQ",
      network: "testnet",
    });
    expect(out).toEqual({ payload: { tx: "ready" } });
    const url = new URL(calls[0].url);
    expect(url.origin + url.pathname).toBe(
      "https://mcp.test/v1/build-set-agent-uri/badgeXYZ",
    );
    expect(url.searchParams.get("metadata_hash_hex")).toBe("ab".repeat(32));
    expect(url.searchParams.get("sender")).toBe(
      "4BvtFmNqRzXyHjKdPsTwGhCaEvUiWnMpQ",
    );
    expect(url.searchParams.get("network")).toBe("testnet");
    expect(url.searchParams.get("agent_uri")).toBe("https://x.test/card.json");
  });

  it("exposes the verified contract constants", () => {
    expect(CONCORDIUM_CONTRACTS.testnet.cis8004).toEqual({
      index: 12802,
      subindex: 0,
    });
    expect(CONCORDIUM_CONTRACTS.mainnet.cis8004.index).toBe(10082);
  });
});

describe("audit trail", () => {
  it("syncs judged submissions once, storing only a note commitment", () => {
    const db = tmpDb();
    const secret = "PRIVATE judge note body with evidence rationale";
    const id = seedJudged(db, secret);

    const n1 = syncDelphiJudgedToAudit(db, "badgetoken123");
    expect(n1).toBe(1);
    const n2 = syncDelphiJudgedToAudit(db, "badgetoken123");
    expect(n2).toBe(0); // idempotent

    const trail = getAuditTrail(db);
    expect(trail.chainValid).toBe(true);
    expect(trail.totalEntries).toBe(1);
    const entry = trail.entries[0];
    expect(entry.externalKey).toBe(`delphi_submission:${id}`);
    expect(entry.eventType).toBe("evidence_verdict");
    expect(entry.summary).toContain("council approve");
    expect(entry.summary).toContain("yes");
    expect(entry.summary).toContain("accepted");
    expect(entry.payload.noteCommitmentSha256).toBe(
      createHash("sha256").update(secret, "utf8").digest("hex"),
    );
    // the raw note text is NEVER stored anywhere in the audit row
    expect(JSON.stringify(entry)).not.toContain("PRIVATE judge note");
    expect(entry.payload).not.toHaveProperty("note");
    expect(entry.payload.bountyUsd).toBe(1.25);
  });

  it("hash chain verifies and detects tampering", () => {
    const db = tmpDb();
    appendAuditEvent(db, {
      eventType: "e1",
      summary: "first",
      payload: { a: 1 },
    });
    const second = appendAuditEvent(db, {
      eventType: "e2",
      summary: "second",
      payload: { b: 2 },
    });
    const third = appendAuditEvent(db, {
      eventType: "e3",
      summary: "third",
      payload: { c: 3 },
    });

    expect(third.prevHash).toBe(second.entryHash);
    expect(verifyAuditChain(db).chainValid).toBe(true);

    // Tamper directly in SQLite: mutate a covered field of the middle row.
    (db as unknown as { db: import("better-sqlite3").Database }).db
      .prepare(
        "UPDATE concordium_audit_events SET payload_json = ? WHERE id = ?",
      )
      .run('{"b":999}', second.id);

    const v = verifyAuditChain(db);
    expect(v.chainValid).toBe(false);
    expect(v.brokenAtId).toBe(second.id);
  });

  it("computeEntryHash is deterministic", () => {
    expect(computeEntryHash("GENESIS", "t", "e", "{}")).toBe(
      createHash("sha256").update("GENESIS|t|e|{}", "utf8").digest("hex"),
    );
  });
});

describe("x402", () => {
  it("returns the full payment requirements shape", () => {
    const cfg = testCfg(tmpDir());
    const req = buildPaymentRequirements(
      cfg,
      "https://x.test/resource",
    ) as Record<string, unknown>;
    expect(req.x402Version).toBe(1);
    expect(req.scheme).toBe("concordium-ccd-exact");
    expect(req.network).toBe("concordium:testnet");
    expect(req.payTo).toBe(cfg.concordiumOwnerAccount);
    expect(req.agentBadge).toBe("badgetoken123");
    expect(req.verifyBadgeUrl).toBe(
      "https://mcp.test/v1/check-badge/badgetoken123",
    );
  });

  it("parses X-PAYMENT headers strictly", () => {
    expect(parseXPaymentHeader("!!!not-base64!!!").ok).toBe(false);
    expect(
      parseXPaymentHeader(xPaymentHeader({ txHash: "short", payerAccount: PAYER }))
        .ok,
    ).toBe(false);
    // missing challengeId is rejected outright
    expect(
      parseXPaymentHeader(xPaymentHeader({ txHash: TX, payerAccount: PAYER }))
        .ok,
    ).toBe(false);
    const good = parseXPaymentHeader(
      xPaymentHeader({
        txHash: TX,
        payerAccount: PAYER,
        challengeId: "a1b2c3d4e5f6a7b8",
      }),
    );
    expect(good.ok).toBe(true);
    if (good.ok) expect(good.payload.txHash).toBe(TX);
    // base58 alphabet rejects 0, O, I, l
    expect(
      parseXPaymentHeader(
        xPaymentHeader({ txHash: TX, payerAccount: "0OIl" + "a".repeat(20) }),
      ).ok,
    ).toBe(false);
    // payerAccount is optional: the real sender is read from the chain
    const noPayer = parseXPaymentHeader(
      xPaymentHeader({ txHash: TX, challengeId: "a1b2c3d4e5f6a7b8" }),
    );
    expect(noPayer.ok).toBe(true);
    if (noPayer.ok) expect(noPayer.payload.payerAccount).toBeUndefined();
    // ...but when supplied it is still validated
    expect(
      parseXPaymentHeader(
        xPaymentHeader({
          txHash: TX,
          challengeId: "a1b2c3d4e5f6a7b8",
          payerAccount: "bad",
        }),
      ).ok,
    ).toBe(false);
  });

  it("402s without a header, carrying the challenge", async () => {
    const cfg = testCfg(tmpDir());
    const db = tmpDb();
    const r = await handleX402EvidenceRequest({
      cfg,
      db,
      mcpClient: mockMcp(),
      resourceUrl: "https://x.test/r",
    });
    expect(r.status).toBe(402);
    expect(r.body.error).toBe("payment_required");
    const decoded = JSON.parse(
      Buffer.from(r.headers!["X-PAYMENT-REQUIRED"], "base64").toString("utf8"),
    ) as Record<string, unknown>;
    expect(decoded.scheme).toBe("concordium-ccd-exact");
    // fresh one-time challenge embedded
    expect(decoded.challengeId).toMatch(/^[0-9a-f]{24}$/);
    expect(decoded.expectedMemo).toBe(`x402:${decoded.challengeId}`);
  });

  it("400s on a malformed header, 402s on unfinalized tx, 403s on bad badge", async () => {
    const cfg = testCfg(tmpDir());
    const db = tmpDb();
    const bad = await handleX402EvidenceRequest({
      reqHeader: "garbage",
      cfg,
      db,
      mcpClient: mockMcp(),
      resourceUrl: "https://x.test/r",
    });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toBe("invalid_payment_header");

    const pending = await payWithChallenge(cfg, db, {
      txStatus: { status: "received", outcome: undefined, memo: undefined },
    });
    expect(pending.status).toBe(402);
    expect(pending.body.error).toBe("payment_not_finalized");

    const badBadge = await payWithChallenge(cfg, db, {
      txHash: "cd".repeat(32),
      payerBadge: "callerbadge99",
      mcp: { checkBadge: async () => ({ badge_valid: false }) },
    });
    expect(badBadge.status).toBe(403);
    expect(badBadge.body.error).toBe("caller_badge_invalid");
  });

  it("200s on finalized tx + valid badge and writes an audit entry", async () => {
    const cfg = testCfg(tmpDir());
    const db = tmpDb();
    seedJudged(db, "hidden note");
    const r = await payWithChallenge(cfg, db, {
      payerBadge: "callerbadge99",
    });
    expect(r.status).toBe(200);
    const body = r.body as {
      ok: boolean;
      receipt: Record<string, unknown>;
      agent: Record<string, unknown>;
      intelligence: Record<string, unknown>[];
    };
    expect(body.ok).toBe(true);
    expect(body.receipt.txHash).toBe(TX);
    expect(body.receipt.callerBadgeVerified).toBe(true);
    expect(body.agent.cardSha256).toBe(getServedAgentCard(cfg).sha256);
    expect(body.intelligence).toHaveLength(1);
    expect(body.intelligence[0].noteCommitmentSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(body)).not.toContain("hidden note");

    const trail = getAuditTrail(db);
    expect(
      trail.entries.some((e) => e.eventType === "x402_payment_verified"),
    ).toBe(true);
    expect(trail.chainValid).toBe(true);
  });
});

describe("public HTTP surface", () => {
  it("serves all Concordium routes end-to-end with zero secrets", async () => {
    const dir = tmpDir();
    const cfg = testCfg(dir);
    const db = new DelphiDb(join(dir, "t.sqlite"));
    seedJudged(db, "top secret judge note");
    let wantMemo = "";
    const mcp = mockMcp({
      checkTxStatus: async () => ({
        status: "finalized",
        outcome: "success",
        to: "3yZe7dDfGhJkLmNpQrStUvWxYzAbCdEfGh",
        sender: "4BvtFmNqRzXyHjKdPsTwGhCaEvUiWnMpQ",
        amount: "100000",
        memo: encodeCborTextMemo(wantMemo),
      }),
    });

    const server = createUiServer({ cfg, db, mcpClient: mcp, port: 0 });
    await new Promise<void>((r) => server.once("listening", r));
    const port = (server.address() as AddressInfo).port;
    const base = `http://127.0.0.1:${port}`;
    try {
      // agent card: CORS + byte-exact sha256
      const cardRes = await fetch(`${base}/.well-known/agent-card.json`);
      expect(cardRes.status).toBe(200);
      expect(cardRes.headers.get("access-control-allow-origin")).toBe("*");
      const cardText = await cardRes.text();
      expect(cardText).toBe(getServedAgentCard(cfg).raw);
      expect(sha256Hex(cardText)).toBe(getServedAgentCard(cfg).sha256);
      expect(cardText).not.toContain(cfg.delphiWallet);

      // public page - /concordium gets the esm.sh CSP, / does not
      const concRes = await fetch(`${base}/concordium`);
      const html = await concRes.text();
      expect(html).toContain("Concordium");
      expect(html).toContain("audit");
      expect(html).not.toContain(cfg.delphiWallet);
      const concCsp = concRes.headers.get("content-security-policy") ?? "";
      expect(concCsp).toContain("https://esm.sh");
      expect(concCsp).toContain("'wasm-unsafe-eval'");
      expect(concCsp).toContain("chrome-extension:");
      const hubRes = await fetch(`${base}/`);
      expect(hubRes.headers.get("content-security-policy")).not.toContain(
        "esm.sh",
      );

      // pin-payload: sign-ready tx + embedded CIS-8004 schema
      const pin = (await (
        await fetch(`${base}/api/concordium/pin-payload`)
      ).json()) as {
        ok: boolean;
        cardSha256: string;
        payload: Record<string, unknown>;
        schemaBase64: string;
      };
      expect(pin.ok).toBe(true);
      expect(pin.cardSha256).toBe(getServedAgentCard(cfg).sha256);
      expect(pin.payload.contract_address).toMatchObject({ index: 12802 });
      expect(pin.schemaBase64.length).toBeGreaterThan(1000);

      // status
      const status = (await (
        await fetch(`${base}/api/concordium/status`)
      ).json()) as Record<string, unknown>;
      expect(status.cardSha256).toBe(getServedAgentCard(cfg).sha256);
      expect(status.badgeCheck).toMatchObject({ badge_valid: true });
      expect(JSON.stringify(status)).not.toContain(cfg.delphiWallet);

      // audit trail
      const audit = (await (
        await fetch(`${base}/api/concordium/audit`)
      ).json()) as {
        chainValid: boolean;
        totalEntries: number;
        entries: { payload: Record<string, unknown> }[];
      };
      expect(audit.chainValid).toBe(true);
      expect(audit.totalEntries).toBeGreaterThanOrEqual(1);
      expect(JSON.stringify(audit)).not.toContain("top secret judge note");

      // verify-badge
      const vb = (await (
        await fetch(`${base}/api/concordium/verify-badge?id=callerbadge99`)
      ).json()) as Record<string, unknown>;
      expect(vb.badge_valid).toBe(true);
      const vbBad = await fetch(`${base}/api/concordium/verify-badge?id=no!`);
      expect(vbBad.status).toBe(400);

      // x402: 402 challenge, then 200 with a verified challenge-bound payment
      const c402 = await fetch(`${base}/api/concordium/x402/evidence`);
      expect(c402.status).toBe(402);
      expect(c402.headers.get("x-payment-required")).toBeTruthy();
      const c402body = (await c402.json()) as {
        paymentRequirements: {
          challengeId: string;
          expectedMemo: string;
        };
      };
      wantMemo = c402body.paymentRequirements.expectedMemo;
      const c200 = await fetch(`${base}/api/concordium/x402/evidence`, {
        headers: {
          "X-PAYMENT": xPaymentHeader({
            txHash: TX,
            payerAccount: PAYER,
            challengeId: c402body.paymentRequirements.challengeId,
            payerBadge: "callerbadge99",
          }),
        },
      });
      expect(c200.status).toBe(200);
      const paid = (await c200.json()) as { ok: boolean };
      expect(paid.ok).toBe(true);

      // wallet action buttons are wired into the page
      for (const id of ["x402Btn", "x402PayBtn", "anchorBtn"]) {
        expect(html).toContain(`id="${id}"`);
      }

      // hub data still intact

      const hacks = (await (
        await fetch(`${base}/api/hackathons`)
      ).json()) as unknown[];
      expect(hacks).toHaveLength(4);
    } finally {
      server.close();
    }
  });

  it("returns onChainReceipts newest-first with static identity proofs last", async () => {
    const dir = tmpDir();
    const cfg = testCfg(dir);
    cfg.concordiumAgentBadge = "JyP9V11Lg7nmAr7pd1FjR";
    const db = new DelphiDb(join(dir, "t.sqlite"));
    appendAuditEvent(db, {
      externalKey: `x402_tx:${TX}`,
      eventType: "x402_payment_verified",
      agentBadge: cfg.concordiumAgentBadge,
      summary: "x402 CCD payment verified",
      payload: {
        txHash: TX,
        payerAccount: PAYER,
        challengeId: "a1b2c3d4e5f6a7b8",
        amountMicroCcd: "100000",
        explorerUrl: `https://ccdexplorer.io/testnet/transaction/${TX}`,
      },
    });
    appendAuditEvent(db, {
      externalKey: "anchor_tx:" + "cd".repeat(32),
      eventType: "audit_root_anchored",
      agentBadge: cfg.concordiumAgentBadge,
      summary: "audit root anchored",
      payload: {
        txHash: "cd".repeat(32),
        anchoredRootHash: "ef".repeat(32),
        anchoredBy: PAYER,
      },
    });
    const server = createUiServer({ cfg, db, mcpClient: mockMcp(), port: 0 });
    await new Promise<void>((r) => server.once("listening", r));
    const port = (server.address() as AddressInfo).port;
    try {
      const status = (await (
        await fetch(`http://127.0.0.1:${port}/api/concordium/status`)
      ).json()) as {
        onChainReceipts: {
          kind: string;
          amountMicroCcd: string | null;
          payerAccount: string | null;
          challengeId: string | null;
          createdAt: string | null;
        }[];
      };
      const r = status.onChainReceipts;
      // newest dynamic events first (anchor was appended last)
      expect(r[0].kind).toBe("audit_anchor");
      expect(r[1].kind).toBe("x402_payment");
      expect(r[1].amountMicroCcd).toBe("100000");
      expect(r[1].payerAccount).toBe(PAYER);
      expect(r[1].challengeId).toBe("a1b2c3d4e5f6a7b8");
      // static identity proofs appended last, newest then oldest
      expect(r[r.length - 2].kind).toBe("setAgentURI");
      expect(r[r.length - 2].createdAt).toBe("2026-12-07T00:49:49.033Z");
      expect(r[r.length - 1].kind).toBe("register");
      expect(r[r.length - 1].createdAt).toBe("2026-12-07T00:02:53.033Z");
    } finally {
      server.close();
    }
  });

  it("exports the EU AI Act proof bundle with a valid chain and no secrets", async () => {
    const dir = tmpDir();
    const cfg = testCfg(dir);
    const db = new DelphiDb(join(dir, "t.sqlite"));
    seedJudged(db, "top secret judge note");
    const server = createUiServer({ cfg, db, mcpClient: mockMcp(), port: 0 });
    await new Promise<void>((r) => server.once("listening", r));
    const port = (server.address() as AddressInfo).port;
    try {
      const res = await fetch(
        `http://127.0.0.1:${port}/api/concordium/audit/export`,
      );
      expect(res.status).toBe(200);
      expect(res.headers.get("content-disposition")).toContain(
        'attachment; filename="cg-eu-ai-act-audit-proof.json"',
      );
      const body = (await res.json()) as {
        standard: string;
        agent: { agentCardSha256: string; contracts: unknown };
        chain: { valid: boolean; totalEntries: number; latestHash: string };
        entries: unknown[];
      };
      expect(body.standard).toContain("EU AI Act");
      expect(body.chain.valid).toBe(true);
      expect(body.chain.totalEntries).toBeGreaterThanOrEqual(1);
      expect(body.agent.agentCardSha256).toBe(getServedAgentCard(cfg).sha256);
      expect(Array.isArray(body.entries)).toBe(true);
      const raw = JSON.stringify(body);
      expect(raw).not.toContain("top secret judge note");
      expect(raw).not.toContain(cfg.delphiWallet);
    } finally {
      server.close();
    }
  });

  it("pin-payload 400s when the agent badge is unconfigured", async () => {
    const dir = tmpDir();
    const cfg = testCfg(dir);
    delete cfg.concordiumAgentBadge;
    const db = new DelphiDb(join(dir, "t.sqlite"));
    const server = createUiServer({ cfg, db, mcpClient: mockMcp(), port: 0 });
    await new Promise<void>((r) => server.once("listening", r));
    const port = (server.address() as AddressInfo).port;
    try {
      const res = await fetch(
        `http://127.0.0.1:${port}/api/concordium/pin-payload`,
      );
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe(
        "badge_not_configured",
      );
    } finally {
      server.close();
    }
  });
});

describe("strict x402 on-chain verification", () => {
  it("402s with payment_failed on a non-success outcome", async () => {
    const cfg = testCfg(tmpDir());
    const r = await payWithChallenge(cfg, tmpDb(), {
      txStatus: { outcome: "reject" },
    });
    expect(r.status).toBe(402);
    expect(r.body.error).toBe("payment_failed");
    expect(r.body.outcome).toBe("reject");
  });

  it("402s with payment_wrong_recipient when `to` is not the payTo", async () => {
    const cfg = testCfg(tmpDir());
    const r = await payWithChallenge(cfg, tmpDb(), {
      txStatus: { to: PAYER },
    });
    expect(r.status).toBe(402);
    expect(r.body.error).toBe("payment_wrong_recipient");
    expect(r.body.expected).toBe(cfg.concordiumOwnerAccount);
    expect(r.body.actual).toBe(PAYER);
  });

  it("402s with payment_sender_mismatch when tx sender differs", async () => {
    const cfg = testCfg(tmpDir());
    const r = await payWithChallenge(cfg, tmpDb(), {
      txStatus: { sender: cfg.concordiumOwnerAccount },
    });
    expect(r.status).toBe(402);
    expect(r.body.error).toBe("payment_sender_mismatch");
  });

  it("402s with payment_insufficient_amount on underpayment", async () => {
    const cfg = testCfg(tmpDir());
    const r = await payWithChallenge(cfg, tmpDb(), {
      txStatus: { amount: "50000" },
    });
    expect(r.status).toBe(402);
    expect(r.body.error).toBe("payment_insufficient_amount");
    expect(r.body.requiredMicroCcd).toBe("100000");
    expect(r.body.actualMicroCcd).toBe("50000");
  });

  it("402s a finalized non-transfer contract tx with no to/amount (fail-closed)", async () => {
    const cfg = testCfg(tmpDir());
    const r = await payWithChallenge(cfg, tmpDb(), {
      // no to, no amount: a contract update must never pass as payment
      txStatus: { to: undefined, amount: undefined },
    });
    expect(r.status).toBe(402);
    expect(r.body.error).toBe("payment_wrong_recipient");
  });

  it("402s when the tx status is missing outcome", async () => {
    const cfg = testCfg(tmpDir());
    const r = await payWithChallenge(cfg, tmpDb(), {
      txStatus: { outcome: undefined },
    });
    expect(r.status).toBe(402);
    expect(r.body.error).toBe("payment_failed");
    expect(r.body.outcome).toBe("missing");
  });

  it("402s when the tx status is missing sender", async () => {
    const cfg = testCfg(tmpDir());
    const r = await payWithChallenge(cfg, tmpDb(), {
      txStatus: { sender: undefined },
    });
    expect(r.status).toBe(402);
    expect(r.body.error).toBe("payment_sender_mismatch");
  });

  it("402s when the tx status is missing amount", async () => {
    const cfg = testCfg(tmpDir());
    const r = await payWithChallenge(cfg, tmpDb(), {
      txStatus: { amount: undefined },
    });
    expect(r.status).toBe(402);
    expect(r.body.error).toBe("payment_insufficient_amount");
    expect(r.body.actualMicroCcd).toBe(null);
  });

  it("402s when the on-chain memo does not match the challenge", async () => {
    const cfg = testCfg(tmpDir());
    const r = await payWithChallenge(cfg, tmpDb(), {
      txStatus: { memo: encodeCborTextMemo("x402:attacker-supplied-memo") },
    });
    expect(r.status).toBe(402);
    expect(r.body.error).toBe("payment_memo_mismatch");
    expect(String(r.body.expectedMemo)).toMatch(/^x402:[0-9a-f]{24}$/);
  });

  it("402s with invalid_challenge for an unknown challengeId", async () => {
    const cfg = testCfg(tmpDir());
    const r = await payWithChallenge(cfg, tmpDb(), {
      challengeId: "deadbeefdeadbeef12345678",
    });
    expect(r.status).toBe(402);
    expect(r.body.error).toBe("invalid_challenge");
  });

  it("200s with explorerUrl on a fully verified wallet-proxy tx", async () => {
    const cfg = testCfg(tmpDir());
    const db = tmpDb();
    seedJudged(db, "note");
    const r = await payWithChallenge(cfg, db);
    expect(r.status).toBe(200);
    const body = r.body as {
      receipt: { explorerUrl: string; challengeId: string };
    };
    expect(body.receipt.explorerUrl).toBe(
      `https://ccdexplorer.io/testnet/transaction/${TX}`,
    );
    expect(body.receipt.challengeId).toMatch(/^[0-9a-f]{24}$/);
  });

  it("accepts a manual txHash-only X-PAYMENT and records the on-chain sender as payer", async () => {
    const cfg = testCfg(tmpDir());
    const db = tmpDb();
    const chal = issueX402Challenge(db, cfg);
    const onChainSender = "3AbCdEfGhJkLmNpQrStUvWxYzAbCdEf";
    const r = await handleX402EvidenceRequest({
      reqHeader: xPaymentHeader({
        txHash: TX,
        challengeId: chal.challengeId,
      }),
      cfg,
      db,
      mcpClient: mockMcp({
        checkTxStatus: async () => ({
          status: "finalized",
          outcome: "success",
          to: chal.payTo,
          sender: onChainSender,
          amount: chal.amountMicroCcd,
          memo: encodeCborTextMemo(chal.expectedMemo),
        }),
      }),
      resourceUrl: "https://x.test/r",
    });
    expect(r.status).toBe(200);
    const body = r.body as { receipt: { payerAccount: string } };
    expect(body.receipt.payerAccount).toBe(onChainSender);
    const trail = getAuditTrail(db);
    const ev = trail.entries.find((e) => e.eventType === "x402_payment_verified");
    expect(ev?.payload.payerAccount).toBe(onChainSender);
  });

  it("still 402s a supplied payerAccount that contradicts the on-chain sender", async () => {
    const cfg = testCfg(tmpDir());
    const db = tmpDb();
    const chal = issueX402Challenge(db, cfg);
    const r = await handleX402EvidenceRequest({
      reqHeader: xPaymentHeader({
        txHash: TX,
        challengeId: chal.challengeId,
        payerAccount: "4BvtFmNqRzXyHjKdPsTwGhCaEvUiWnMpQ",
      }),
      cfg,
      db,
      mcpClient: mockMcp({
        checkTxStatus: async () => ({
          status: "finalized",
          outcome: "success",
          to: chal.payTo,
          sender: "3AbCdEfGhJkLmNpQrStUvWxYzAbCdEf",
          amount: chal.amountMicroCcd,
          memo: encodeCborTextMemo(chal.expectedMemo),
        }),
      }),
      resourceUrl: "https://x.test/r",
    });
    expect(r.status).toBe(402);
    expect(r.body.error).toBe("payment_sender_mismatch");
  });

  it("402s a manual payment whose chain tx reports no sender", async () => {
    const cfg = testCfg(tmpDir());
    const db = tmpDb();
    const chal = issueX402Challenge(db, cfg);
    const r = await handleX402EvidenceRequest({
      reqHeader: xPaymentHeader({
        txHash: TX,
        challengeId: chal.challengeId,
      }),
      cfg,
      db,
      mcpClient: mockMcp({
        checkTxStatus: async () => ({
          status: "finalized",
          outcome: "success",
          to: chal.payTo,
          amount: chal.amountMicroCcd,
          memo: encodeCborTextMemo(chal.expectedMemo),
        }),
      }),
      resourceUrl: "https://x.test/r",
    });
    expect(r.status).toBe(402);
    expect(r.body.error).toBe("payment_sender_mismatch");
  });
});

describe("x402 anti-replay", () => {
  it("402s replaying the same txHash with a fresh challenge", async () => {
    const cfg = testCfg(tmpDir());
    const db = tmpDb();
    const first = await payWithChallenge(cfg, db);
    expect(first.status).toBe(200);
    const replay = await payWithChallenge(cfg, db);
    expect(replay.status).toBe(402);
    expect(replay.body.error).toBe("payment_already_used");
  });

  it("402s replaying a txHash already in the audit trail (historic receipt)", async () => {
    const cfg = testCfg(tmpDir());
    const db = tmpDb();
    appendAuditEvent(db, {
      externalKey: `x402_tx:${TX}`,
      eventType: "x402_payment_verified",
      summary: "historic payment verified",
      payload: { txHash: TX },
    });
    const r = await payWithChallenge(cfg, db);
    expect(r.status).toBe(402);
    expect(r.body.error).toBe("payment_already_used");
  });

  it("402s reusing a consumed challengeId with a different txHash", async () => {
    const cfg = testCfg(tmpDir());
    const db = tmpDb();
    const chal = issueX402Challenge(db, cfg);
    const ok = await payWithChallenge(cfg, db, {
      challengeId: chal.challengeId,
      txStatus: { memo: encodeCborTextMemo(chal.expectedMemo) },
    });
    expect(ok.status).toBe(200);
    const TX2 = "cd".repeat(32);
    const r = await payWithChallenge(cfg, db, {
      challengeId: chal.challengeId,
      txHash: TX2,
      txStatus: { memo: encodeCborTextMemo(chal.expectedMemo) },
    });
    expect(r.status).toBe(402);
    expect(r.body.error).toBe("challenge_already_used");
  });

  it("402s an expired challenge", async () => {
    const cfg = testCfg(tmpDir());
    const db = tmpDb();
    const chal = issueX402Challenge(db, cfg);
    const raw = (db as unknown as { db: Database.Database }).db;
    raw
      .prepare(
        "UPDATE x402_challenges SET expires_at = ? WHERE challenge_id = ?",
      )
      .run(new Date(Date.now() - 60_000).toISOString(), chal.challengeId);
    const r = await payWithChallenge(cfg, db, {
      challengeId: chal.challengeId,
      txStatus: { memo: encodeCborTextMemo(chal.expectedMemo) },
    });
    expect(r.status).toBe(402);
    expect(r.body.error).toBe("challenge_expired");
  });
});

describe("decodeCborTextMemo", () => {
  it("decodes the real live testnet x402 memo hex", () => {
    // captured from the live 0.1 CCD testnet payment tx 818fa3c3...
    const liveHex =
      "7834783430323a63672d72657365617263683a4a7950395631314c67376e6d417237706431466a523a31373936363633393739363933";
    expect(decodeCborTextMemo(liveHex)).toBe(
      "x402:cg-research:JyP9V11Lg7nmAr7pd1FjR:1796663979693",
    );
  });

  it("round-trips our own encoder across header sizes and rejects junk", () => {
    expect(decodeCborTextMemo(encodeCborTextMemo("short"))).toBe("short");
    const long = "x402:" + "a".repeat(120);
    expect(decodeCborTextMemo(encodeCborTextMemo(long))).toBe(long);
    const longer = "x402:" + "b".repeat(300);
    expect(decodeCborTextMemo(encodeCborTextMemo(longer))).toBe(longer);
    expect(decodeCborTextMemo("")).toBe(null);
    expect(decodeCborTextMemo("abc")).toBe(null); // odd length
    expect(decodeCborTextMemo("zz")).toBe(null); // not hex
    expect(decodeCborTextMemo("4101")).toBe(null); // major type 1, not text
    expect(decodeCborTextMemo("78")).toBe(null); // truncated header
  });
});

describe("x402 verify-receipt proof endpoint", () => {
  it("returns read-only proof for a redeemed receipt with no intelligence", async () => {
    const { server, base, db, cfg } = await startConcordiumServer(
      tmpDir(),
      mockMcp(),
    );
    try {
      appendAuditEvent(db, {
        externalKey: `x402_tx:${TX}`,
        eventType: "x402_payment_verified",
        summary: "x402 payment verified",
        payload: { txHash: TX },
      });
      const res = await fetch(
        `${base}/api/concordium/x402/verify-receipt?txHash=${TX}`,
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as Record<string, unknown>;
      expect(body.ok).toBe(true);
      expect(body.canUnlock).toBe(false);
      expect(body.redeemed).toBe(true);
      expect(body.recipientMatchesOwner).toBe(true);
      expect(body.amountSufficient).toBe(true);
      expect(body.intelligence).toBeUndefined();
      expect(body.explorerUrl).toBe(
        `https://ccdexplorer.io/testnet/transaction/${TX}`,
      );

      const bad = await fetch(
        `${base}/api/concordium/x402/verify-receipt?txHash=nope`,
      );
      expect(bad.status).toBe(400);
    } finally {
      server.close();
    }
  });

  it("verifyX402ReceiptProof marks an unredeemed tx redeemed:false", async () => {
    const cfg = testCfg(tmpDir());
    const db = tmpDb();
    const TX3 = "ef".repeat(32);
    const r = await verifyX402ReceiptProof({
      txHash: TX3,
      cfg,
      db,
      mcpClient: mockMcp(),
    });
    expect(r.status).toBe(200);
    expect(r.body.canUnlock).toBe(false);
    expect(r.body.redeemed).toBe(false);
  });
});

async function startConcordiumServer(dir: string, mcp: ConcordiumMcpClient) {
  const cfg = testCfg(dir);
  const db = new DelphiDb(join(dir, "t.sqlite"));
  const server = createUiServer({ cfg, db, mcpClient: mcp, port: 0 });
  await new Promise<void>((r) => server.once("listening", r));
  const port = (server.address() as AddressInfo).port;
  return { cfg, db, server, base: `http://127.0.0.1:${port}` };
}

const postAnchor = (base: string, body: unknown) =>
  fetch(`${base}/api/concordium/audit/anchor`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

describe("audit root anchor endpoint", () => {
  it("400s on invalid txHash / rootHash / anchoredBy", async () => {
    const { server, base } = await startConcordiumServer(
      tmpDir(),
      mockMcp(),
    );
    try {
      let res = await postAnchor(base, {
        txHash: "nope",
        rootHash: "ab".repeat(32),
        anchoredBy: PAYER,
      });
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe(
        "invalid_txHash",
      );

      res = await postAnchor(base, {
        txHash: TX,
        rootHash: "nope",
        anchoredBy: PAYER,
      });
      expect(((await res.json()) as { error: string }).error).toBe(
        "invalid_rootHash",
      );

      res = await postAnchor(base, {
        txHash: TX,
        rootHash: "ab".repeat(32),
        anchoredBy: "!!!",
      });
      expect(((await res.json()) as { error: string }).error).toBe(
        "invalid_anchoredBy",
      );
    } finally {
      server.close();
    }
  });

  it("400s with unknown_audit_root when the hash is not in the chain", async () => {
    const { server, base } = await startConcordiumServer(
      tmpDir(),
      mockMcp(),
    );
    try {
      const res = await postAnchor(base, {
        txHash: TX,
        rootHash: "cd".repeat(32),
        anchoredBy: PAYER,
      });
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe(
        "unknown_audit_root",
      );
    } finally {
      server.close();
    }
  });

  it("402s with anchor_tx_not_finalized while the tx is pending", async () => {
    const { server, base, db } = await startConcordiumServer(
      tmpDir(),
      mockMcp({ checkTxStatus: async () => ({ status: "received" }) }),
    );
    try {
      const entry = appendAuditEvent(db, {
        eventType: "sync",
        summary: "seed root",
        payload: {},
      });
      const res = await postAnchor(base, {
        txHash: TX,
        rootHash: entry.entryHash,
        anchoredBy: PAYER,
      });
      expect(res.status).toBe(402);
      expect(((await res.json()) as { error: string }).error).toBe(
        "anchor_tx_not_finalized",
      );
    } finally {
      server.close();
    }
  });

  it("402s fail-closed when the anchor tx is missing outcome or sender", async () => {
    const { server, base, db } = await startConcordiumServer(
      tmpDir(),
      mockMcp({
        checkTxStatus: async () => ({
          status: "finalized",
          sender: PAYER,
          // no outcome: must fail closed, not pass silently
        }),
      }),
    );
    try {
      const root = appendAuditEvent(db, {
        eventType: "sync",
        summary: "seed root",
        payload: {},
      }).entryHash;
      const res = await postAnchor(base, {
        txHash: TX,
        rootHash: root,
        anchoredBy: PAYER,
      });
      expect(res.status).toBe(402);
      expect(((await res.json()) as { error: string }).error).toBe(
        "anchor_tx_failed",
      );
    } finally {
      server.close();
    }

    const s2 = await startConcordiumServer(
      tmpDir(),
      mockMcp({
        checkTxStatus: async () => ({
          status: "finalized",
          outcome: "success",
          // no sender
        }),
      }),
    );
    try {
      const root = appendAuditEvent(s2.db, {
        eventType: "sync",
        summary: "seed root",
        payload: {},
      }).entryHash;
      const res = await postAnchor(s2.base, {
        txHash: TX,
        rootHash: root,
        anchoredBy: PAYER,
      });
      expect(res.status).toBe(402);
      expect(((await res.json()) as { error: string }).error).toBe(
        "anchor_sender_mismatch",
      );
    } finally {
      s2.server.close();
    }
  });

  it("records a verified anchor idempotently and exposes it via audit + status", async () => {
    const { server, base, db } = await startConcordiumServer(
      tmpDir(),
      mockMcp({
        checkTxStatus: async () => ({
          status: "finalized",
          outcome: "success",
          sender: PAYER,
        }),
      }),
    );
    try {
      const root = appendAuditEvent(db, {
        eventType: "sync",
        summary: "seed root",
        payload: {},
      }).entryHash;
      const body = {
        txHash: TX,
        rootHash: root,
        totalEntries: 1,
        anchoredBy: PAYER,
      };

      const res = await postAnchor(base, body);
      expect(res.status).toBe(200);
      const ok = (await res.json()) as { ok: boolean; explorerUrl: string };
      expect(ok.ok).toBe(true);
      expect(ok.explorerUrl).toBe(
        `https://ccdexplorer.io/testnet/transaction/${TX}`,
      );

      const before = getAuditTrail(db).totalEntries;
      const again = await postAnchor(base, body);
      expect(again.status).toBe(200);
      expect(getAuditTrail(db).totalEntries).toBe(before);

      const anchor = getLatestAuditEventByType(db, "audit_root_anchored");
      expect(anchor?.payload.anchoredRootHash).toBe(root);

      const audit = (await (
        await fetch(`${base}/api/concordium/audit`)
      ).json()) as {
        latestAnchor: { payload: { txHash: string } } | null;
      };
      expect(audit.latestAnchor?.payload.txHash).toBe(TX);

      const status = (await (
        await fetch(`${base}/api/concordium/status`)
      ).json()) as {
        latestAuditAnchor: { txHash: string; anchoredRootHash: string } | null;
        x402PriceMicroCcd: string;
      };
      expect(status.latestAuditAnchor?.txHash).toBe(TX);
      expect(status.latestAuditAnchor?.anchoredRootHash).toBe(root);
      expect(status.x402PriceMicroCcd).toBe("100000");
    } finally {
      server.close();
    }
  });
});

describe("counterparty trust policy", () => {
  it("returns ALLOW for a fully verified active agent", () => {
    const p = evaluateCounterpartyPolicy({
      badge_valid: true,
      on_chain: { status: "Active" },
      checks: { badge_present: true, hash_matches_on_chain: true },
    });
    expect(p.decision).toBe("ALLOW");
    expect(p.reasons).toContain("Active CIS-8004 agent");
  });

  it("returns REVIEW for an active agent with failing checks", () => {
    const p = evaluateCounterpartyPolicy({
      badge_valid: false,
      on_chain: { status: "Active" },
      checks: {
        badge_present: true,
        hash_matches_on_chain: false,
        badge_embedding: "extension",
      },
    });
    expect(p.decision).toBe("REVIEW");
    expect(p.reasons).toContain("hash_matches_on_chain");
    // non-boolean check fields are never reported as failures
    expect(p.reasons).not.toContain("badge_embedding");
  });

  it("returns BLOCK for a non-active or unknown agent", () => {
    expect(evaluateCounterpartyPolicy({ badge_valid: false }).decision).toBe(
      "BLOCK",
    );
  });

  it("renders object-shaped issues as readable reasons", () => {
    const p = evaluateCounterpartyPolicy({
      badge_valid: false,
      issues: [
        { code: "card_fetch_failed", message: "HTTP 502 fetching card" },
        { reason: "untrusted" },
        "plain string issue",
      ],
    });
    expect(p.decision).toBe("BLOCK");
    expect(p.reasons).toContain("card_fetch_failed: HTTP 502 fetching card");
    expect(p.reasons).toContain("untrusted");
    expect(p.reasons).toContain("plain string issue");
    expect(p.reasons.join(" ")).not.toContain("[object Object]");
  });

  it("returns ALLOW when an account lookup holds verified agents", () => {
    const p = evaluateCounterpartyPolicy({
      account: "3sMinES7P6Vh87WbaaM3UgWVuMgQpiLTPyb1ntcF8nUfvPeBzy",
      agent_count: 1,
      summary: { valid: 1, invalid: 0 },
      agents: [
        {
          badge_valid: true,
          on_chain: { status: "Active" },
          checks: { badge_present: true, hash_matches_on_chain: true },
        },
      ],
    });
    expect(p.decision).toBe("ALLOW");
    expect(p.reasons[0]).toContain("1 verified CIS-8004 agent");
  });

  it("returns BLOCK when an account lookup finds no agents", () => {
    const p = evaluateCounterpartyPolicy({
      account: "3v1JUB1R1JLFtcKvHqD9QFqe2NXeBF53tp69FLPHYipTjNgLrV",
      agent_count: 0,
      agents: [],
    });
    expect(p.decision).toBe("BLOCK");
    expect(p.reasons[0]).toContain("No registered CIS-8004 agents");
  });

  it("attaches policy verdicts via /api/concordium/verify-badge", async () => {
    const mcp = mockMcp({
      checkBadge: async (id: string) => {
        if (id === "allowbadge01")
          return {
            badge_valid: true,
            on_chain: { status: "Active" },
            checks: { badge_present: true, hash_matches_on_chain: true },
          };
        if (id === "reviewbadge1")
          return {
            badge_valid: false,
            on_chain: { status: "Active" },
            checks: { badge_present: true, hash_matches_on_chain: false },
          };
        return { badge_valid: false };
      },
    });
    const { server, base } = await startConcordiumServer(tmpDir(), mcp);
    try {
      for (const [id, decision] of [
        ["allowbadge01", "ALLOW"],
        ["reviewbadge1", "REVIEW"],
        ["blockbadge01", "BLOCK"],
      ] as const) {
        const v = (await (
          await fetch(
            `${base}/api/concordium/verify-badge?id=${id}`,
          )
        ).json()) as { policy: { decision: string } };
        expect(v.policy.decision).toBe(decision);
      }
    } finally {
      server.close();
    }
  });
});

describe("creative grace assets route", () => {
  it("serves shared shell assets and rejects traversal", async () => {
    const { server, base } = await startConcordiumServer(tmpDir(), mockMcp());
    try {
      const css = await fetch(`${base}/assets/cg-shell.css`);
      expect(css.status).toBe(200);
      expect(css.headers.get("content-type")).toBe("text/css; charset=utf-8");

      const js = await fetch(`${base}/assets/cg-shell.js`);
      expect(js.status).toBe(200);
      expect(js.headers.get("content-type")).toBe(
        "application/javascript; charset=utf-8",
      );

      const wordmark = await fetch(`${base}/assets/creative-grace-script.svg`);
      expect(wordmark.status).toBe(200);
      expect(wordmark.headers.get("content-type")).toBe("image/svg+xml");

      const fav = await fetch(`${base}/favicon.svg`);
      expect(fav.status).toBe(200);
      expect(fav.headers.get("content-type")).toBe("image/svg+xml");

      const trav = await fetch(`${base}/assets/../package.json`);
      expect(trav.status).toBe(404);
    } finally {
      server.close();
    }
  });
});

describe("conditional GET caching (ETag / 304)", () => {
  it("304s matching If-None-Match and 200s with a fresh ETag after new audit events", async () => {
    const { server, base, db } = await startConcordiumServer(
      tmpDir(),
      mockMcp(),
    );
    try {
      // /api/concordium/audit
      const a1 = await fetch(`${base}/api/concordium/audit`);
      expect(a1.status).toBe(200);
      const aTag = a1.headers.get("etag");
      expect(aTag).toMatch(/^W\/"audit-/);

      const a2 = await fetch(`${base}/api/concordium/audit`, {
        headers: { "if-none-match": aTag! },
      });
      expect(a2.status).toBe(304);
      expect(await a2.text()).toBe("");
      expect(a2.headers.get("cache-control")).toContain("no-store");
      expect(a2.headers.get("etag")).toBe(aTag);

      appendAuditEvent(db, {
        eventType: "etag_probe",
        summary: "etag probe event",
        payload: { probe: true },
      });
      const a3 = await fetch(`${base}/api/concordium/audit`, {
        headers: { "if-none-match": aTag! },
      });
      expect(a3.status).toBe(200);
      const aTag2 = a3.headers.get("etag");
      expect(aTag2).not.toBe(aTag);
      const a3b = await fetch(`${base}/api/concordium/audit`, {
        headers: { "if-none-match": aTag2! },
      });
      expect(a3b.status).toBe(304);

      // /api/concordium/status
      const s1 = await fetch(`${base}/api/concordium/status`);
      expect(s1.status).toBe(200);
      const sTag = s1.headers.get("etag");
      expect(sTag).toMatch(/^W\/"status-/);
      const s2 = await fetch(`${base}/api/concordium/status`, {
        headers: { "if-none-match": sTag! },
      });
      expect(s2.status).toBe(304);
      expect(await s2.text()).toBe("");
    } finally {
      server.close();
    }
  });
});

describe("on-chain receipts in status", () => {
  it("grows onChainReceiptsCount as x402 payments and anchors are recorded", async () => {
    const { server, base, db } = await startConcordiumServer(
      tmpDir(),
      mockMcp(),
    );
    try {
      const s1 = (await (
        await fetch(`${base}/api/concordium/status`)
      ).json()) as {
        onChainReceipts: { kind: string; txHash: unknown }[];
        onChainReceiptsCount: number;
      };
      expect(Array.isArray(s1.onChainReceipts)).toBe(true);
      const n0 = s1.onChainReceiptsCount;
      expect(n0).toBe(s1.onChainReceipts.length);
      const et1 = (await fetch(`${base}/api/concordium/status`)).headers.get(
        "etag",
      );

      appendAuditEvent(db, {
        eventType: "x402_payment_verified",
        summary: "x402 payment verified",
        payload: { txHash: "aa".repeat(32) },
      });
      const s2 = (await (
        await fetch(`${base}/api/concordium/status`)
      ).json()) as { onChainReceiptsCount: number };
      expect(s2.onChainReceiptsCount).toBe(n0 + 1);

      appendAuditEvent(db, {
        eventType: "audit_root_anchored",
        summary: "audit root anchored",
        payload: { txHash: "bb".repeat(32) },
      });
      const s3 = (await (
        await fetch(`${base}/api/concordium/status`)
      ).json()) as {
        onChainReceipts: { kind: string }[];
        onChainReceiptsCount: number;
      };
      expect(s3.onChainReceiptsCount).toBe(n0 + 2);
      const kinds = s3.onChainReceipts.map((r) => r.kind);
      expect(kinds).toContain("x402_payment");
      expect(kinds).toContain("audit_anchor");
      // a new receipt busts the status ETag
      const et2 = (await fetch(`${base}/api/concordium/status`)).headers.get(
        "etag",
      );
      expect(et2).not.toBe(et1);
    } finally {
      server.close();
    }
  });
});
