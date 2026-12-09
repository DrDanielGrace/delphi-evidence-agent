/**
 * x402 payment protocol over Concordium CCD. Public endpoint issues a
 * one-time HTTP 402 challenge (server-issued challengeId + expected on-chain
 * memo); callers retry with an X-PAYMENT header carrying a base64 JSON proof
 * { txHash, payerAccount, challengeId, payerBadge? } which is verified
 * against the Concordium wallet proxy (finalized tx, recipient, sender,
 * amount, on-chain memo binding) and registry (caller badge). Each
 * transaction hash and each challenge can be redeemed exactly once.
 */
import { createHash, randomBytes } from "node:crypto";
import type Database from "better-sqlite3";
import type { Config } from "../config/env.js";
import type { DelphiDb } from "../db/sqlite.js";
import { getServedAgentCard, AGENT_NAME, OPERATOR_ORG } from "./agentCard.js";
import { appendAuditEvent } from "./auditTrail.js";
import type { ConcordiumMcpClient } from "./mcpClient.js";

function rawDb(db: DelphiDb): Database.Database {
  return (db as unknown as { db: Database.Database }).db;
}

/** Decode an RFC 8949 major-type-3 CBOR text string from a hex memo. */
export function decodeCborTextMemo(hex: string): string | null {
  if (typeof hex !== "string" || hex.length === 0 || hex.length % 2 !== 0)
    return null;
  if (!/^[0-9a-fA-F]+$/.test(hex)) return null;
  const buf = Buffer.from(hex, "hex");
  if (buf.length === 0) return null;
  const b0 = buf[0];
  let len: number;
  let offset: number;
  if (b0 >= 0x60 && b0 <= 0x77) {
    len = b0 - 0x60;
    offset = 1;
  } else if (b0 === 0x78 && buf.length >= 2) {
    len = buf[1];
    offset = 2;
  } else if (b0 === 0x79 && buf.length >= 3) {
    len = buf.readUInt16BE(1);
    offset = 3;
  } else {
    return null;
  }
  if (buf.length < offset + len) return null;
  return buf.subarray(offset, offset + len).toString("utf8");
}

function ensureX402Schema(raw: Database.Database): void {
  raw.exec(`
    CREATE TABLE IF NOT EXISTS x402_challenges (
      challenge_id TEXT PRIMARY KEY,
      expected_memo TEXT NOT NULL,
      pay_to TEXT NOT NULL,
      amount_micro_ccd TEXT NOT NULL,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      consumed_tx_hash TEXT UNIQUE,
      consumed_at TEXT
    )
  `);
}

export interface X402Challenge {
  challengeId: string;
  expectedMemo: string;
  payTo: string;
  amountMicroCcd: string;
  createdAt: string;
  expiresAt: string;
}

export function issueX402Challenge(db: DelphiDb, cfg: Config): X402Challenge {
  const raw = rawDb(db);
  ensureX402Schema(raw);
  const challengeId = randomBytes(12).toString("hex");
  const expectedMemo = `x402:${challengeId}`;
  const payTo = cfg.concordiumOwnerAccount ?? "UNCONFIGURED_TESTNET_ACCOUNT";
  const amountMicroCcd = cfg.concordiumX402PriceMicroCcd;
  const createdAt = new Date().toISOString();
  const expiresAt = new Date(Date.now() + 10 * 60_000).toISOString();
  raw
    .prepare(
      `INSERT INTO x402_challenges
       (challenge_id, expected_memo, pay_to, amount_micro_ccd, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(challengeId, expectedMemo, payTo, amountMicroCcd, createdAt, expiresAt);
  return { challengeId, expectedMemo, payTo, amountMicroCcd, createdAt, expiresAt };
}

/** A tx hash may be redeemed exactly once, across challenges AND audit events. */
export function isTxAlreadyRedeemed(db: DelphiDb, txHash: string): boolean {
  const raw = rawDb(db);
  ensureX402Schema(raw);
  const tx = txHash.toLowerCase();
  const ch = raw
    .prepare("SELECT 1 AS x FROM x402_challenges WHERE consumed_tx_hash = ?")
    .get(tx);
  if (ch) return true;
  try {
    const ev = raw
      .prepare(
        "SELECT 1 AS x FROM concordium_audit_events WHERE external_key = ?",
      )
      .get(`x402_tx:${tx}`);
    if (ev) return true;
  } catch {
    // audit table may not exist yet on a fresh db; not redeemed via audit
  }
  return false;
}

export function buildPaymentRequirements(
  cfg: Config,
  resourceUrl: string,
  challenge?: X402Challenge,
): Record<string, unknown> {
  return {
    x402Version: 1,
    scheme: "concordium-ccd-exact",
    network: `concordium:${cfg.concordiumNetwork}`,
    asset: "CCD",
    amountMicroCcd: cfg.concordiumX402PriceMicroCcd,
    payTo: cfg.concordiumOwnerAccount ?? "UNCONFIGURED_TESTNET_ACCOUNT",
    agentBadge: cfg.concordiumAgentBadge ?? null,
    verifyBadgeUrl: cfg.concordiumAgentBadge
      ? `${cfg.concordiumMcpUrl}/v1/check-badge/${cfg.concordiumAgentBadge}`
      : null,
    resource: resourceUrl,
    challengeId: challenge?.challengeId ?? null,
    expectedMemo: challenge?.expectedMemo ?? null,
    expiresAt: challenge?.expiresAt ?? null,
    zkRequirements: {
      accountableHumanOwner: true,
      requireCallerBadge: false,
    },
    instructions:
      "Send a Concordium testnet CCD TransferWithMemo to payTo carrying the " +
      "CBOR text memo expectedMemo, then retry with header X-PAYMENT set to " +
      "base64(JSON.stringify({ txHash, payerAccount, challengeId, payerBadge? })).",
  };
}

export interface X402PaymentPayload {
  txHash: string;
  payerAccount?: string;
  challengeId: string;
  payerBadge?: string;
}

export function parseXPaymentHeader(
  rawHeader: string,
):
  | { ok: true; payload: X402PaymentPayload }
  | { ok: false; error: string } {
  let json: unknown;
  try {
    json = JSON.parse(Buffer.from(rawHeader, "base64").toString("utf8"));
  } catch {
    return { ok: false, error: "X-PAYMENT is not valid base64-encoded JSON" };
  }
  if (!json || typeof json !== "object" || Array.isArray(json)) {
    return { ok: false, error: "X-PAYMENT payload must be a JSON object" };
  }
  const p = json as Record<string, unknown>;
  if (typeof p.txHash !== "string" || !/^[0-9a-fA-F]{64}$/.test(p.txHash)) {
    return { ok: false, error: "txHash must be a 64-character hex string" };
  }
  if (
    p.payerAccount !== undefined &&
    p.payerAccount !== null &&
    p.payerAccount !== "" &&
    (typeof p.payerAccount !== "string" ||
      !/^[1-9A-HJ-NP-Za-km-z]{20,80}$/.test(p.payerAccount))
  ) {
    return {
      ok: false,
      error: "payerAccount must be a valid Concordium account address",
    };
  }
  if (
    typeof p.challengeId !== "string" ||
    !/^[0-9a-fA-F]{16,64}$/.test(p.challengeId)
  ) {
    return { ok: false, error: "challengeId must be a 16-64 character hex string" };
  }
  if (p.payerBadge !== undefined && typeof p.payerBadge !== "string") {
    return { ok: false, error: "payerBadge must be a string" };
  }
  return {
    ok: true,
    payload: {
      txHash: p.txHash.toLowerCase(),
      payerAccount:
        typeof p.payerAccount === "string" && p.payerAccount !== ""
          ? p.payerAccount
          : undefined,
      challengeId: p.challengeId.toLowerCase(),
      payerBadge: p.payerBadge as string | undefined,
    },
  };
}

export interface X402HandleInput {
  reqHeader?: string | null;
  cfg: Config;
  db: DelphiDb;
  mcpClient: ConcordiumMcpClient;
  resourceUrl: string;
}

export interface X402HandleResult {
  status: number;
  headers?: Record<string, string>;
  body: Record<string, unknown>;
}

export async function handleX402EvidenceRequest(
  input: X402HandleInput,
): Promise<X402HandleResult> {
  const { reqHeader, cfg, db, mcpClient, resourceUrl } = input;
  const raw = rawDb(db);
  ensureX402Schema(raw);

  if (!reqHeader) {
    const challenge = issueX402Challenge(db, cfg);
    const paymentRequirements = buildPaymentRequirements(
      cfg,
      resourceUrl,
      challenge,
    );
    return {
      status: 402,
      headers: {
        "X-PAYMENT-REQUIRED": Buffer.from(
          JSON.stringify(paymentRequirements),
          "utf8",
        ).toString("base64"),
      },
      body: { error: "payment_required", paymentRequirements },
    };
  }

  const parsed = parseXPaymentHeader(reqHeader);
  if (!parsed.ok) {
    return {
      status: 400,
      body: { error: "invalid_payment_header", message: parsed.error },
    };
  }
  const { payload } = parsed;

  // Anti-replay: a tx hash is spendable exactly once, forever.
  if (isTxAlreadyRedeemed(db, payload.txHash)) {
    return {
      status: 402,
      body: {
        error: "payment_already_used",
        txHash: payload.txHash,
        message:
          "This transaction has already been redeemed. Send a fresh 0.1 CCD payment with a new challenge to unlock evidence.",
      },
    };
  }

  // Challenge binding: must be a live, unused, unexpired server-issued id.
  const row = raw
    .prepare("SELECT * FROM x402_challenges WHERE challenge_id = ?")
    .get(payload.challengeId) as
    | {
        challenge_id: string;
        expected_memo: string;
        pay_to: string;
        amount_micro_ccd: string;
        expires_at: string;
        consumed_tx_hash: string | null;
      }
    | undefined;
  if (!row) {
    return {
      status: 402,
      body: {
        error: "invalid_challenge",
        message:
          "Unknown payment challenge. Request a fresh HTTP 402 challenge first.",
      },
    };
  }
  if (row.consumed_tx_hash != null) {
    return {
      status: 402,
      body: {
        error: "challenge_already_used",
        message:
          "This payment challenge was already redeemed. Request a fresh HTTP 402 challenge.",
      },
    };
  }
  if (Date.parse(row.expires_at) < Date.now()) {
    return {
      status: 402,
      body: {
        error: "challenge_expired",
        message:
          "Payment challenge expired. Request a fresh HTTP 402 challenge.",
      },
    };
  }

  // Verify the CCD transfer reached finality on-chain.
  let txStatus: Record<string, unknown>;
  try {
    txStatus = await mcpClient.checkTxStatus(payload.txHash);
  } catch (err) {
    return {
      status: 402,
      body: {
        error: "payment_verification_failed",
        message: err instanceof Error ? err.message : String(err),
      },
    };
  }
  const status = typeof txStatus.status === "string" ? txStatus.status : null;
  if (status !== "finalized" && status !== "committed") {
    return {
      status: 402,
      body: {
        error: "payment_not_finalized",
        txStatus: status ?? "unknown",
      },
    };
  }
  // Strict on-chain verification: outcome, recipient, sender, amount, memo.
  // Fail-closed: a missing field is a failed check, not a skipped one.
  if (txStatus.outcome !== "success") {
    return {
      status: 402,
      body: { error: "payment_failed", outcome: txStatus.outcome ?? "missing" },
    };
  }
  if (typeof txStatus.to !== "string" || txStatus.to !== row.pay_to) {
    return {
      status: 402,
      body: {
        error: "payment_wrong_recipient",
        expected: row.pay_to,
        actual: txStatus.to ?? null,
      },
    };
  }
  // Sender always comes from the chain, never from the caller. payerAccount is
  // optional; when supplied it must match the on-chain sender.
  if (typeof txStatus.sender !== "string" || txStatus.sender.length < 20) {
    return {
      status: 402,
      body: {
        error: "payment_sender_mismatch",
        expected: payload.payerAccount ?? null,
        actual: txStatus.sender ?? null,
      },
    };
  }
  if (payload.payerAccount && txStatus.sender !== payload.payerAccount) {
    return {
      status: 402,
      body: {
        error: "payment_sender_mismatch",
        expected: payload.payerAccount,
        actual: txStatus.sender,
      },
    };
  }
  const verifiedPayer = txStatus.sender;
  if (
    (typeof txStatus.amount !== "string" &&
      typeof txStatus.amount !== "number") ||
    !/^\d+$/.test(String(txStatus.amount)) ||
    BigInt(txStatus.amount) < BigInt(row.amount_micro_ccd)
  ) {
    return {
      status: 402,
      body: {
        error: "payment_insufficient_amount",
        requiredMicroCcd: row.amount_micro_ccd,
        actualMicroCcd:
          typeof txStatus.amount === "string" ||
          typeof txStatus.amount === "number"
            ? String(txStatus.amount)
            : null,
      },
    };
  }
  const decodedMemo =
    typeof txStatus.memo === "string"
      ? decodeCborTextMemo(txStatus.memo)
      : null;
  if (decodedMemo !== row.expected_memo) {
    return {
      status: 402,
      body: {
        error: "payment_memo_mismatch",
        expectedMemo: row.expected_memo,
        actualMemo: decodedMemo,
      },
    };
  }

  // Optional caller badge check (agent-to-agent trust).
  let callerBadgeVerified = false;
  if (payload.payerBadge) {
    let badgeCheck: Record<string, unknown>;
    try {
      badgeCheck = await mcpClient.checkBadge(
        payload.payerBadge,
        cfg.concordiumNetwork,
      );
    } catch (err) {
      return {
        status: 403,
        body: {
          error: "caller_badge_check_failed",
          message: err instanceof Error ? err.message : String(err),
        },
      };
    }
    if (badgeCheck.badge_valid !== true) {
      return {
        status: 403,
        body: { error: "caller_badge_invalid", badgeCheck },
      };
    }
    callerBadgeVerified = true;
  }

  // Atomic one-time consume: challenge row + UNIQUE(consumed_tx_hash).
  try {
    const res = raw
      .prepare(
        `UPDATE x402_challenges
         SET consumed_tx_hash = ?, consumed_at = ?
         WHERE challenge_id = ? AND consumed_tx_hash IS NULL`,
      )
      .run(payload.txHash, new Date().toISOString(), payload.challengeId);
    if (res.changes !== 1) {
      return {
        status: 402,
        body: {
          error: "payment_already_used",
          txHash: payload.txHash,
          message:
            "This transaction or challenge has already been redeemed.",
        },
      };
    }
  } catch {
    return {
      status: 402,
      body: {
        error: "payment_already_used",
        txHash: payload.txHash,
        message: "This transaction or challenge has already been redeemed.",
      },
    };
  }

  const verifiedAt = new Date().toISOString();
  const explorerUrl = `https://ccdexplorer.io/${cfg.concordiumNetwork}/transaction/${payload.txHash}`;
  appendAuditEvent(db, {
    externalKey: `x402_tx:${payload.txHash}`,
    eventType: "x402_payment_verified",
    agentBadge: cfg.concordiumAgentBadge,
    summary: `x402 CCD payment verified · ${payload.txHash.slice(0, 12)}…`,
    payload: {
      txHash: payload.txHash,
      payerAccount: verifiedPayer,
      payerBadge: payload.payerBadge ?? null,
      challengeId: payload.challengeId,
      amountMicroCcd: row.amount_micro_ccd,
      explorerUrl,
    },
  });

  const card = getServedAgentCard(cfg);
  return {
    status: 200,
    body: {
      ok: true,
      receipt: {
        txHash: payload.txHash,
        challengeId: payload.challengeId,
        amountMicroCcd: row.amount_micro_ccd,
        payTo: row.pay_to,
        payerAccount: verifiedPayer,
        network: `concordium:${cfg.concordiumNetwork}`,
        verifiedAt,
        callerBadgeVerified,
        explorerUrl,
      },
      agent: {
        name: AGENT_NAME,
        provider: OPERATOR_ORG,
        badge: cfg.concordiumAgentBadge ?? null,
        cardSha256: card.sha256,
      },
      intelligence: latestPublicVerdicts(db, 10),
    },
  };
}

/**
 * Read-only on-chain proof for a previously redeemed receipt. Returns public
 * chain facts only; it can NEVER unlock evidence (canUnlock is always false).
 */
export async function verifyX402ReceiptProof(input: {
  txHash: string;
  cfg: Config;
  db: DelphiDb;
  mcpClient: ConcordiumMcpClient;
}): Promise<X402HandleResult> {
  const { txHash, cfg, db, mcpClient } = input;
  if (typeof txHash !== "string" || !/^[0-9a-fA-F]{64}$/.test(txHash)) {
    return { status: 400, body: { error: "invalid_txHash" } };
  }
  const tx = txHash.toLowerCase();
  let txStatus: Record<string, unknown>;
  try {
    txStatus = await mcpClient.checkTxStatus(tx);
  } catch (err) {
    return {
      status: 502,
      body: {
        error: "chain_lookup_failed",
        message: err instanceof Error ? err.message : String(err),
      },
    };
  }
  const memoText =
    typeof txStatus.memo === "string"
      ? decodeCborTextMemo(txStatus.memo)
      : null;
  const redeemed = isTxAlreadyRedeemed(db, tx);
  const recipientMatchesOwner = Boolean(
    typeof txStatus.to === "string" &&
      cfg.concordiumOwnerAccount &&
      txStatus.to === cfg.concordiumOwnerAccount,
  );
  const amountSufficient = Boolean(
    (typeof txStatus.amount === "string" ||
      typeof txStatus.amount === "number") &&
      /^\d+$/.test(String(txStatus.amount)) &&
      BigInt(txStatus.amount) >= BigInt(cfg.concordiumX402PriceMicroCcd),
  );
  return {
    status: 200,
    body: {
      ok: true,
      canUnlock: false,
      txHash: tx,
      redeemed,
      memoText,
      recipientMatchesOwner,
      amountSufficient,
      txStatus: {
        status: txStatus.status ?? null,
        outcome: txStatus.outcome ?? null,
        to: txStatus.to ?? null,
        sender: txStatus.sender ?? null,
        amountMicroCcd: txStatus.amount ?? null,
      },
      network: `concordium:${cfg.concordiumNetwork}`,
      verifiedAt: new Date().toISOString(),
      explorerUrl: `https://ccdexplorer.io/${cfg.concordiumNetwork}/transaction/${tx}`,
    },
  };
}

/** Latest judged submissions reduced to public fields only — never raw notes. */
function latestPublicVerdicts(
  db: DelphiDb,
  limit: number,
): Record<string, unknown>[] {
  const raw = (db as unknown as { db: Database.Database }).db;
  const rows = raw
    .prepare(
      `SELECT s.id, s.direction, s.verdict, s.source_type, s.note,
              s.judged_at, s.updated_at, m.question
       FROM submissions s
       LEFT JOIN markets m ON m.address = s.market_address
       WHERE s.verdict IS NOT NULL
       ORDER BY s.id DESC LIMIT ?`,
    )
    .all(limit) as {
    id: number;
    direction: string | null;
    verdict: string | null;
    source_type: string | null;
    note: string | null;
    judged_at: string | null;
    updated_at: string | null;
    question: string | null;
  }[];
  return rows.map((r) => ({
    question:
      r.question && r.question.length > 120
        ? r.question.slice(0, 119) + "…"
        : (r.question ?? null),
    direction: r.direction,
    verdict: r.verdict,
    sourceType: r.source_type,
    noteCommitmentSha256: createHash("sha256")
      .update(r.note ?? "", "utf8")
      .digest("hex"),
    timestamp: r.judged_at ?? r.updated_at,
  }));
}
