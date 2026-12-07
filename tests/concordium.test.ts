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
  syncDelphiJudgedToAudit,
  verifyAuditChain,
} from "../src/concordium/auditTrail.js";
import {
  buildPaymentRequirements,
  handleX402EvidenceRequest,
  parseXPaymentHeader,
} from "../src/concordium/x402.js";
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
    geminiHardModel: "g",
    groqModel: "g",
    deepseekModel: "d",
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
    checkTxStatus: async () => ({ status: "finalized" }),
    ...overrides,
  } as unknown as ConcordiumMcpClient;
}

const TX = "ab".repeat(32);
const PAYER = "4BvtFmNqRzXyHjKdPsTwGhCaEvUiWnMpQ";

function xPaymentHeader(obj: unknown): string {
  return Buffer.from(JSON.stringify(obj), "utf8").toString("base64");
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
    const good = parseXPaymentHeader(
      xPaymentHeader({ txHash: TX, payerAccount: PAYER }),
    );
    expect(good.ok).toBe(true);
    if (good.ok) expect(good.payload.txHash).toBe(TX);
    // base58 alphabet rejects 0, O, I, l
    expect(
      parseXPaymentHeader(
        xPaymentHeader({ txHash: TX, payerAccount: "0OIl" + "a".repeat(20) }),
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

    const pending = await handleX402EvidenceRequest({
      reqHeader: xPaymentHeader({ txHash: TX, payerAccount: PAYER }),
      cfg,
      db,
      mcpClient: mockMcp({
        checkTxStatus: async () => ({ status: "received" }),
      }),
      resourceUrl: "https://x.test/r",
    });
    expect(pending.status).toBe(402);
    expect(pending.body.error).toBe("payment_not_finalized");

    const badBadge = await handleX402EvidenceRequest({
      reqHeader: xPaymentHeader({
        txHash: TX,
        payerAccount: PAYER,
        payerBadge: "callerbadge99",
      }),
      cfg,
      db,
      mcpClient: mockMcp({
        checkBadge: async () => ({ badge_valid: false }),
      }),
      resourceUrl: "https://x.test/r",
    });
    expect(badBadge.status).toBe(403);
    expect(badBadge.body.error).toBe("caller_badge_invalid");
  });

  it("200s on finalized tx + valid badge and writes an audit entry", async () => {
    const cfg = testCfg(tmpDir());
    const db = tmpDb();
    seedJudged(db, "hidden note");
    const r = await handleX402EvidenceRequest({
      reqHeader: xPaymentHeader({
        txHash: TX,
        payerAccount: PAYER,
        payerBadge: "callerbadge99",
      }),
      cfg,
      db,
      mcpClient: mockMcp(),
      resourceUrl: "https://x.test/r",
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
    const mcp = mockMcp();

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

      // public page
      const html = await (await fetch(`${base}/concordium`)).text();
      expect(html).toContain("Concordium");
      expect(html).toContain("audit");
      expect(html).not.toContain(cfg.delphiWallet);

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

      // x402: 402 challenge, then 200 with a verified payment
      const c402 = await fetch(`${base}/api/concordium/x402/evidence`);
      expect(c402.status).toBe(402);
      expect(c402.headers.get("x-payment-required")).toBeTruthy();
      const c200 = await fetch(`${base}/api/concordium/x402/evidence`, {
        headers: {
          "X-PAYMENT": xPaymentHeader({
            txHash: TX,
            payerAccount: PAYER,
            payerBadge: "callerbadge99",
          }),
        },
      });
      expect(c200.status).toBe(200);
      const paid = (await c200.json()) as { ok: boolean };
      expect(paid.ok).toBe(true);

      // hub data still intact
      const hacks = (await (
        await fetch(`${base}/api/hackathons`)
      ).json()) as unknown[];
      expect(hacks).toHaveLength(4);
    } finally {
      server.close();
    }
  });
});
