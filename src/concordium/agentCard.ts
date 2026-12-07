/**
 * ERC-8004 + A2A v1.0 Agent Card for the CG Research Evidence Agent.
 * Once `concordium-agent-card.json` is anchored on disk (built via the
 * Concordium MCP `build_agent_card` tool), its exact bytes are served and
 * hashed — never re-serialized.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Config } from "../config/env.js";
import { CONCORDIUM_CONTRACTS } from "./mcpClient.js";

export const AGENT_NAME = "CG Research Evidence Agent";
export const OPERATOR_ORG = "Creative Grace Studios";
export const OPERATOR_URL = "https://hackathon.creativegrace.tech";

export const AGENT_SKILLS = [
  {
    id: "primary-source-evidence-mining",
    name: "Primary Source Evidence Mining",
    description:
      "Primary-source evidence discovery & verification for live prediction markets.",
    tags: ["evidence", "verification", "prediction-markets"],
  },
  {
    id: "x402-verified-intelligence",
    name: "x402 Verified Intelligence",
    description:
      "Pay-per-call verified evidence intelligence gated by Concordium x402 & badge checks.",
    tags: ["x402", "micropayments", "intelligence"],
  },
  {
    id: "eu-ai-act-audit-trail",
    name: "EU AI Act Audit Trail",
    description:
      "Tamper-evident SHA-256 hash-chained accountability log of autonomous agent actions.",
    tags: ["audit", "accountability", "eu-ai-act"],
  },
] as const;

export function agentCardPath(dataDir: string): string {
  return join(dataDir, "concordium-agent-card.json");
}

export function sha256Hex(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

/** Structured input for Concordium's `build_agent_card` MCP tool. */
export function defaultCardInput(cfg: Config): Record<string, unknown> {
  return {
    name: AGENT_NAME,
    description:
      "Autonomous primary-source evidence mining agent for live prediction " +
      "markets, with Concordium identity, x402 micropayments and a " +
      "tamper-evident EU AI Act audit trail.",
    version: "1.0.0",
    provider: { organization: OPERATOR_ORG, url: OPERATOR_URL },
    owner_account: cfg.concordiumOwnerAccount,
    token_id: cfg.concordiumAgentTokenId,
    agent_uri: cfg.concordiumAgentUri,
    network: cfg.concordiumNetwork,
    skills: AGENT_SKILLS.map((s) => ({
      id: s.id,
      name: s.name,
      description: s.description,
      tags: [...s.tags],
    })),
  };
}

export interface ServedAgentCard {
  /** Exact bytes served at /.well-known/agent-card.json, as UTF-8. */
  raw: string;
  /** SHA-256 hex over the exact served bytes. */
  sha256: string;
  source: "anchored_file" | "generated_draft";
}

/**
 * The card served publicly. If an anchored card file exists we serve its
 * exact raw bytes so the published SHA-256 matches byte-for-byte; otherwise
 * a clean draft card is generated.
 */
export function getServedAgentCard(cfg: Config): ServedAgentCard {
  const path =
    cfg.concordiumCardPath && existsSync(cfg.concordiumCardPath)
      ? cfg.concordiumCardPath
      : agentCardPath(cfg.dataDir);
  if (existsSync(path)) {
    const bytes = readFileSync(path);
    return {
      raw: bytes.toString("utf8"),
      sha256: sha256Hex(bytes),
      source: "anchored_file",
    };
  }
  const raw = JSON.stringify(buildDraftCard(cfg), null, 2);
  return { raw, sha256: sha256Hex(raw), source: "generated_draft" };
}

/** Persist the canonical card returned by Concordium's build_agent_card. */
export function saveAgentCard(
  dataDir: string,
  rawJson: string,
): { path: string; sha256: string } {
  const path = agentCardPath(dataDir);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, rawJson, "utf8");
  return { path, sha256: sha256Hex(rawJson) };
}

function buildDraftCard(cfg: Config): Record<string, unknown> {
  const contracts =
    CONCORDIUM_CONTRACTS[cfg.concordiumNetwork] ?? CONCORDIUM_CONTRACTS.testnet;
  const badge = cfg.concordiumAgentBadge;

  const capabilities: Record<string, unknown> = {
    streaming: false,
    pushNotifications: false,
    extensions: [
      ...(badge
        ? [
            {
              uri: "https://docs.concordium.com/a2a-extensions/concordium-badge/v1",
              description: "Verified by Concordium identity badge",
              params: { badge, network: cfg.concordiumNetwork },
            },
          ]
        : []),
    ],
  };

  return {
    type: "https://eips.ethereum.org/EIPS/eip-8004#registration-v1",
    name: AGENT_NAME,
    description:
      "Autonomous primary-source evidence mining agent for live prediction " +
      "markets. Verified by Concordium, payable via x402 CCD micropayments, " +
      "audited via a tamper-evident EU AI Act hash-chained log.",
    version: "1.0.0",
    provider: { organization: OPERATOR_ORG, url: OPERATOR_URL },
    supportedInterfaces: [
      {
        protocol: "a2a",
        version: "1.0",
        url: `${OPERATOR_URL}/concordium`,
      },
    ],
    capabilities,
    defaultInputModes: ["application/json"],
    defaultOutputModes: ["application/json"],
    skills: AGENT_SKILLS.map((s) => ({
      id: s.id,
      name: s.name,
      description: s.description,
      tags: [...s.tags],
    })),
    services: [
      {
        name: "A2A Agent Endpoint",
        endpoint: `${OPERATOR_URL}/concordium`,
        version: "1.0.0",
      },
      {
        name: "x402 Verified Evidence Intelligence",
        endpoint: `${OPERATOR_URL}/api/concordium/x402/evidence`,
        version: "1.0.0",
      },
      {
        name: "EU AI Act Audit Trail",
        endpoint: `${OPERATOR_URL}/api/concordium/audit`,
        version: "1.0.0",
      },
    ],
    x402Support: true,
    active: true,
    registrations: [
      {
        agentRegistry: `concordium:${cfg.concordiumNetwork}:cis8004`,
        contractIndex: contracts.cis8004.index,
        contractSubindex: contracts.cis8004.subindex,
        agentUri: cfg.concordiumAgentUri,
      },
    ],
  };
}
