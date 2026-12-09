/**
 * EU AI Act tamper-evident audit trail. Every event is SHA-256 hash-chained
 * to its predecessor inside a single SQLite transaction, so any later edit
 * or deletion of a row is detectable by re-verifying the chain.
 *
 * IMPORTANT: only sanitized public fields are ever stored — Delphi
 * submission `note` bodies are reduced to a SHA-256 commitment.
 */
import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import type { Config } from "../config/env.js";
import type { DelphiDb } from "../db/sqlite.js";
import type { ConcordiumMcpClient } from "./mcpClient.js";

const GENESIS = "GENESIS";

export interface AuditEntry {
  id: number;
  externalKey: string | null;
  createdAt: string;
  eventType: string;
  agentBadge: string | null;
  summary: string;
  payload: Record<string, unknown>;
  prevHash: string;
  entryHash: string;
}

export interface AuditTrailResult {
  chainValid: boolean;
  brokenAtId: number | null;
  totalEntries: number;
  latestHash: string | null;
  entries: AuditEntry[];
}

/** Access the underlying better-sqlite3 handle inside DelphiDb. */
function rawDb(db: DelphiDb): Database.Database {
  return (db as unknown as { db: Database.Database }).db;
}

function ensureAuditSchema(raw: Database.Database): void {
  raw.exec(`
    CREATE TABLE IF NOT EXISTS concordium_audit_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      external_key TEXT UNIQUE,
      created_at TEXT NOT NULL,
      event_type TEXT NOT NULL,
      agent_badge TEXT,
      summary TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      prev_hash TEXT NOT NULL,
      entry_hash TEXT NOT NULL
    );
  `);
}

export function computeEntryHash(
  prevHash: string,
  createdAt: string,
  eventType: string,
  payloadJson: string,
): string {
  return createHash("sha256")
    .update(`${prevHash}|${createdAt}|${eventType}|${payloadJson}`, "utf8")
    .digest("hex");
}

export interface AppendAuditInput {
  externalKey?: string;
  eventType: string;
  agentBadge?: string | null;
  summary: string;
  payload: Record<string, unknown>;
  createdAt?: string;
}

/**
 * Append a hash-chained event. Runs in a transaction so the prev_hash link
 * is atomic; `externalKey` dedupes retries idempotently.
 */
export function appendAuditEvent(
  db: DelphiDb,
  input: AppendAuditInput,
): AuditEntry {
  const raw = rawDb(db);
  ensureAuditSchema(raw);

  const tx = raw.transaction((): AuditEntry => {
    if (input.externalKey) {
      const existing = raw
        .prepare(
          "SELECT * FROM concordium_audit_events WHERE external_key = ?",
        )
        .get(input.externalKey) as Record<string, unknown> | undefined;
      if (existing) return rowToEntry(existing);
    }
    const last = raw
      .prepare(
        "SELECT entry_hash FROM concordium_audit_events ORDER BY id DESC LIMIT 1",
      )
      .get() as { entry_hash: string } | undefined;
    const prevHash = last?.entry_hash ?? GENESIS;
    const createdAt = input.createdAt ?? new Date().toISOString();
    const payloadJson = JSON.stringify(input.payload);
    const entryHash = computeEntryHash(
      prevHash,
      createdAt,
      input.eventType,
      payloadJson,
    );
    const res = raw
      .prepare(
        `INSERT INTO concordium_audit_events
         (external_key, created_at, event_type, agent_badge, summary, payload_json, prev_hash, entry_hash)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.externalKey ?? null,
        createdAt,
        input.eventType,
        input.agentBadge ?? null,
        input.summary,
        payloadJson,
        prevHash,
        entryHash,
      );
    const row = raw
      .prepare("SELECT * FROM concordium_audit_events WHERE id = ?")
      .get(Number(res.lastInsertRowid)) as Record<string, unknown>;
    return rowToEntry(row);
  });
  return tx();
}

interface JudgedRow {
  id: number;
  direction: string | null;
  verdict: string | null;
  bounty_amount: string | null;
  judged_at: string | null;
  source_type: string | null;
  source_language: string | null;
  note: string | null;
  question: string | null;
}

/**
 * Mirror judged Delphi submissions into the audit trail (idempotent via
 * external_key). Returns how many new audit rows were inserted.
 */
export function syncDelphiJudgedToAudit(
  db: DelphiDb,
  agentBadge?: string | null,
): number {
  const raw = rawDb(db);
  ensureAuditSchema(raw);
  const rows = raw
    .prepare(
      `SELECT * FROM (
         SELECT s.id, s.direction, s.verdict, s.bounty_amount, s.judged_at,
                s.source_type, s.source_language, s.note, m.question
         FROM submissions s
         LEFT JOIN markets m ON m.address = s.market_address
         WHERE s.verdict IS NOT NULL
         ORDER BY s.id DESC LIMIT 100
       ) ORDER BY id ASC`,
    )
    .all() as JudgedRow[];

  const existsStmt = raw.prepare(
    "SELECT 1 AS x FROM concordium_audit_events WHERE external_key = ?",
  );
  let inserted = 0;
  for (const row of rows) {
    const externalKey = `delphi_submission:${row.id}`;
    if (existsStmt.get(externalKey)) continue;
    const question = truncate(row.question ?? "Unknown market", 120);
    const direction = row.direction ?? "?";
    const verdict = row.verdict ?? "?";
    // submissions.bounty_amount is stored in micro-USDC (1e6 per USD).
    const bounty =
      row.bounty_amount != null ? Number(row.bounty_amount) / 1e6 : null;
    appendAuditEvent(db, {
      externalKey,
      eventType: "evidence_verdict",
      agentBadge,
      summary: `${question} · ${direction} · ${verdict}`,
      payload: {
        submissionId: row.id,
        marketQuestion: question,
        direction: row.direction,
        sourceType: row.source_type,
        sourceLanguage: row.source_language,
        verdict: row.verdict,
        bountyUsd: bounty != null && Number.isFinite(bounty) ? bounty : null,
        judgedAt: row.judged_at,
        noteCommitmentSha256: createHash("sha256")
          .update(row.note ?? "", "utf8")
          .digest("hex"),
      },
      createdAt: row.judged_at ?? undefined,
    });
    inserted++;
  }
  return inserted;
}

/** Recompute and check the whole hash chain from the first entry. */
export function verifyAuditChain(db: DelphiDb): {
  chainValid: boolean;
  brokenAtId: number | null;
  totalEntries: number;
  latestHash: string | null;
} {
  const raw = rawDb(db);
  ensureAuditSchema(raw);
  const rows = raw
    .prepare("SELECT * FROM concordium_audit_events ORDER BY id ASC")
    .all() as Record<string, unknown>[];

  let prevHash = GENESIS;
  for (const row of rows) {
    const storedPrev = row.prev_hash as string;
    const entryHash = row.entry_hash as string;
    const recomputed = computeEntryHash(
      storedPrev,
      row.created_at as string,
      row.event_type as string,
      row.payload_json as string,
    );
    if (storedPrev !== prevHash || recomputed !== entryHash) {
      return {
        chainValid: false,
        brokenAtId: row.id as number,
        totalEntries: rows.length,
        latestHash: rows.length
          ? (rows[rows.length - 1].entry_hash as string)
          : null,
      };
    }
    prevHash = entryHash;
  }
  return {
    chainValid: true,
    brokenAtId: null,
    totalEntries: rows.length,
    latestHash: rows.length
      ? (rows[rows.length - 1].entry_hash as string)
      : null,
  };
}

/** Most recent event of a given type, or null. */
export function getLatestAuditEventByType(
  db: DelphiDb,
  eventType: string,
): AuditEntry | null {
  const raw = rawDb(db);
  ensureAuditSchema(raw);
  const row = raw
    .prepare(
      "SELECT * FROM concordium_audit_events WHERE event_type = ? ORDER BY id DESC LIMIT 1",
    )
    .get(eventType) as Record<string, unknown> | undefined;
  return row ? rowToEntry(row) : null;
}

/** Most recent on-chain receipt events (x402 payments + audit anchors). */
export function getRecentOnChainAuditEvents(
  db: DelphiDb,
  limit = 20,
): AuditEntry[] {
  const raw = rawDb(db);
  ensureAuditSchema(raw);
  const rows = raw
    .prepare(
      "SELECT * FROM concordium_audit_events WHERE event_type IN ('x402_payment_verified','audit_root_anchored') ORDER BY id DESC LIMIT ?",
    )
    .all(limit) as Record<string, unknown>[];
  return rows.map(rowToEntry);
}

/** True when an entry with this entry_hash exists in the chain. */
export function hasAuditEntryHash(db: DelphiDb, entryHash: string): boolean {
  const raw = rawDb(db);
  ensureAuditSchema(raw);
  return Boolean(
    raw
      .prepare(
        "SELECT 1 AS x FROM concordium_audit_events WHERE entry_hash = ? LIMIT 1",
      )
      .get(entryHash.toLowerCase()),
  );
}

export interface AuditAnchorResult {
  status: number;
  body: Record<string, unknown>;
}

/**
 * Verify + record an on-chain audit-root anchor: the caller posts the
 * hash-chained root they memo'd into a real CCD transfer; we confirm the tx
 * finalized on-chain and came from `anchoredBy`, then store it idempotently.
 */
export async function verifyAndRecordAuditAnchor(input: {
  db: DelphiDb;
  cfg: Config;
  mcpClient: ConcordiumMcpClient;
  body: Record<string, unknown>;
}): Promise<AuditAnchorResult> {
  const { db, cfg, mcpClient, body } = input;
  const txHash = typeof body.txHash === "string" ? body.txHash : "";
  const rootHash = typeof body.rootHash === "string" ? body.rootHash : "";
  const anchoredBy = typeof body.anchoredBy === "string" ? body.anchoredBy : "";
  const totalEntries = body.totalEntries;

  if (!/^[0-9a-fA-F]{64}$/.test(txHash)) {
    return { status: 400, body: { error: "invalid_txHash" } };
  }
  if (!/^[0-9a-fA-F]{64}$/.test(rootHash)) {
    return { status: 400, body: { error: "invalid_rootHash" } };
  }
  if (!/^[1-9A-HJ-NP-Za-km-z]{20,80}$/.test(anchoredBy)) {
    return { status: 400, body: { error: "invalid_anchoredBy" } };
  }

  const root = rootHash.toLowerCase();
  if (!hasAuditEntryHash(db, root)) {
    return { status: 400, body: { error: "unknown_audit_root" } };
  }

  let txStatus: Record<string, unknown>;
  try {
    txStatus = await mcpClient.checkTxStatus(txHash.toLowerCase());
  } catch (err) {
    return {
      status: 402,
      body: {
        error: "anchor_verification_failed",
        message: err instanceof Error ? err.message : String(err),
      },
    };
  }
  const status = typeof txStatus.status === "string" ? txStatus.status : null;
  if (status !== "finalized" && status !== "committed") {
    return {
      status: 402,
      body: { error: "anchor_tx_not_finalized", txStatus: status ?? "unknown" },
    };
  }
  if (txStatus.outcome !== "success") {
    return {
      status: 402,
      body: {
        error: "anchor_tx_failed",
        outcome: txStatus.outcome ?? "missing",
      },
    };
  }
  if (typeof txStatus.sender !== "string" || txStatus.sender !== anchoredBy) {
    return { status: 402, body: { error: "anchor_sender_mismatch" } };
  }

  const tx = txHash.toLowerCase();
  const explorerUrl = `https://ccdexplorer.io/${cfg.concordiumNetwork}/transaction/${tx}`;
  const entry = appendAuditEvent(db, {
    externalKey: `audit_anchor:${tx}`,
    eventType: "audit_root_anchored",
    agentBadge: cfg.concordiumAgentBadge,
    summary: `EU AI Act audit root anchored on-chain · ${root.slice(0, 12)}…`,
    payload: {
      txHash: tx,
      anchoredRootHash: root,
      anchoredEntries: Number(totalEntries) || null,
      anchoredBy,
      explorerUrl,
    },
  });
  return { status: 200, body: { ok: true, entry, explorerUrl } };
}

/** Verify the chain and return the most recent `limit` entries (DESC). */
export function getAuditTrail(db: DelphiDb, limit = 50): AuditTrailResult {
  const raw = rawDb(db);
  ensureAuditSchema(raw);
  const chain = verifyAuditChain(db);
  const rows = raw
    .prepare("SELECT * FROM concordium_audit_events ORDER BY id DESC LIMIT ?")
    .all(limit) as Record<string, unknown>[];
  return { ...chain, entries: rows.map(rowToEntry) };
}

function rowToEntry(row: Record<string, unknown>): AuditEntry {
  let payload: Record<string, unknown> = {};
  try {
    payload = JSON.parse(row.payload_json as string) as Record<string, unknown>;
  } catch {
    payload = {};
  }
  return {
    id: row.id as number,
    externalKey: (row.external_key as string) ?? null,
    createdAt: row.created_at as string,
    eventType: row.event_type as string,
    agentBadge: (row.agent_badge as string) ?? null,
    summary: row.summary as string,
    payload,
    prevHash: row.prev_hash as string,
    entryHash: row.entry_hash as string,
  };
}

function truncate(s: string, max: number): string {
  return s.length > max ? s.slice(0, max - 1) + "…" : s;
}
