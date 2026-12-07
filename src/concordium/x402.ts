/**
 * x402 payment protocol over Concordium CCD. Public endpoint issues an HTTP
 * 402 challenge; callers retry with an X-PAYMENT header carrying a base64
 * JSON proof { txHash, payerAccount, payerBadge? } which is verified against
 * the Concordium wallet proxy (finalized tx) and registry (caller badge).
 */
import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import type { Config } from "../config/env.js";
import type { DelphiDb } from "../db/sqlite.js";
import { getServedAgentCard, AGENT_NAME, OPERATOR_ORG } from "./agentCard.js";
import { appendAuditEvent } from "./auditTrail.js";
import type { ConcordiumMcpClient } from "./mcpClient.js";

export function buildPaymentRequirements(
  cfg: Config,
  resourceUrl: string,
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
    zkRequirements: {
      accountableHumanOwner: true,
      requireCallerBadge: false,
    },
    instructions:
      "Send a Concordium testnet CCD transfer to payTo, then retry with " +
      "header X-PAYMENT set to base64(JSON.stringify({ txHash, payerAccount, payerBadge? })).",
  };
}

export interface X402PaymentPayload {
  txHash: string;
  payerAccount: string;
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
    typeof p.payerAccount !== "string" ||
    !/^[1-9A-HJ-NP-Za-km-z]{20,80}$/.test(p.payerAccount)
  ) {
    return {
      ok: false,
      error: "payerAccount must be a valid Concordium account address",
    };
  }
  if (p.payerBadge !== undefined && typeof p.payerBadge !== "string") {
    return { ok: false, error: "payerBadge must be a string" };
  }
  return {
    ok: true,
    payload: {
      txHash: p.txHash.toLowerCase(),
      payerAccount: p.payerAccount,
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
  const paymentRequirements = buildPaymentRequirements(cfg, resourceUrl);

  if (!reqHeader) {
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

  const verifiedAt = new Date().toISOString();
  appendAuditEvent(db, {
    externalKey: `x402_tx:${payload.txHash}`,
    eventType: "x402_payment_verified",
    agentBadge: cfg.concordiumAgentBadge,
    summary: `x402 CCD payment verified · ${payload.txHash.slice(0, 12)}…`,
    payload: {
      txHash: payload.txHash,
      payerAccount: payload.payerAccount,
      payerBadge: payload.payerBadge ?? null,
      amountMicroCcd: cfg.concordiumX402PriceMicroCcd,
    },
  });

  const card = getServedAgentCard(cfg);
  return {
    status: 200,
    body: {
      ok: true,
      receipt: {
        txHash: payload.txHash,
        network: `concordium:${cfg.concordiumNetwork}`,
        verifiedAt,
        callerBadgeVerified,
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
