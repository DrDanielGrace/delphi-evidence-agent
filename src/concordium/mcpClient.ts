/**
 * Concordium Agent Registry MCP client — JSON-RPC 2.0 `tools/call` over POST
 * plus the registry's public REST verification endpoints. Uses Node's
 * built-in fetch; an alternate fetchImpl can be injected for tests.
 */
import { createHash } from "node:crypto";

export const CONCORDIUM_CONTRACTS = {
  testnet: {
    cis8004: { index: 12802, subindex: 0 },
    cis8: { index: 12801, subindex: 0 },
    explorerBase: "https://ccdexplorer.io/testnet",
  },
  mainnet: {
    cis8004: { index: 10082, subindex: 0 },
    cis8: { index: 10081, subindex: 0 },
    explorerBase: "https://ccdexplorer.io/mainnet",
  },
  devnet: {
    cis8004: { index: 12802, subindex: 0 },
    cis8: { index: 12801, subindex: 0 },
    explorerBase: "https://ccdexplorer.io/testnet",
  },
} as const;

export type ConcordiumNetwork = keyof typeof CONCORDIUM_CONTRACTS;

export interface AgentCardBuildResult {
  /** Exact canonical card JSON string returned by the tool. */
  rawJson: string;
  /** SHA-256 hex digest of rawJson's UTF-8 bytes. */
  sha256Hex: string;
  /** Full decoded tool result. */
  rawResult: Record<string, unknown>;
}

export class ConcordiumMcpClient {
  private readonly mcpUrl: string;
  private readonly walletProxyUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(opts: {
    mcpUrl?: string;
    walletProxyUrl?: string;
    fetchImpl?: typeof fetch;
    timeoutMs?: number;
  } = {}) {
    this.mcpUrl = (
      opts.mcpUrl ?? "https://agent-registry-mcp.concordium.com"
    ).replace(/\/+$/, "");
    this.walletProxyUrl = (
      opts.walletProxyUrl ?? "https://wallet-proxy.testnet.concordium.com"
    ).replace(/\/+$/, "");
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.timeoutMs = opts.timeoutMs ?? 15_000;
  }

  /** Invoke a Concordium MCP tool via JSON-RPC 2.0. */
  async callMcpTool<T>(
    name: string,
    args: Record<string, unknown>,
  ): Promise<T> {
    const res = await this.fetchImpl(`${this.mcpUrl}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const text = await res.text();
    if (!res.ok) {
      throw new Error(
        `Concordium MCP HTTP ${res.status} calling tool "${name}": ${text.slice(0, 300)}`,
      );
    }

    const rpc = parseJsonOrSse(text, `tool "${name}"`);
    if (rpc.error) {
      const e = rpc.error as { code?: number; message?: string };
      throw new Error(
        `Concordium MCP tool "${name}" JSON-RPC error ${e.code ?? "?"}: ${e.message ?? JSON.stringify(rpc.error)}`,
      );
    }
    const result = rpc.result as Record<string, unknown> | undefined;
    if (!result) {
      throw new Error(`Concordium MCP tool "${name}" returned no result`);
    }
    if (result.isError) {
      const msg = extractContentText(result) ?? JSON.stringify(result);
      throw new Error(`Concordium MCP tool "${name}" failed: ${msg}`);
    }

    const contentText = extractContentText(result);
    if (contentText === undefined) {
      // Tool returned a structured result without a content array.
      return result as T;
    }
    try {
      return JSON.parse(contentText) as T;
    } catch {
      return contentText as T;
    }
  }

  getContractInfo(network: string): Promise<unknown> {
    return this.callMcpTool("contract_info", { network });
  }

  /** Build the canonical ERC-8004 agent card via the MCP tool. */
  async buildAgentCard(
    args: Record<string, unknown>,
  ): Promise<AgentCardBuildResult> {
    const res = await this.callMcpTool<unknown>("build_agent_card", args);
    let rawJson: string;
    if (typeof res === "string") {
      rawJson = res;
    } else if (res && typeof res === "object") {
      const o = res as Record<string, unknown>;
      if (typeof o.card_json === "string") rawJson = o.card_json;
      else if (typeof o.agent_card_json === "string")
        rawJson = o.agent_card_json;
      else if (typeof o.card === "string") rawJson = o.card;
      else if (typeof o.json === "string") rawJson = o.json;
      else if (o.card && typeof o.card === "object")
        rawJson = JSON.stringify(o.card);
      else rawJson = JSON.stringify(res);
    } else {
      rawJson = JSON.stringify(res);
    }
    const sha256Hex = createHash("sha256").update(rawJson, "utf8").digest("hex");
    const rawResult = (
      res && typeof res === "object" ? res : { value: res }
    ) as Record<string, unknown>;
    return { rawJson, sha256Hex, rawResult };
  }

  buildRegister(args: Record<string, unknown>): Promise<unknown> {
    return this.callMcpTool("build_register", args);
  }

  buildSetAgentUri(args: Record<string, unknown>): Promise<unknown> {
    return this.callMcpTool("build_set_agent_uri", args);
  }

  // ---- public REST endpoints ----

  private async getJson(url: string): Promise<Record<string, unknown>> {
    const res = await this.fetchImpl(url, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const text = await res.text();
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      body = { raw: text };
    }
    if (!res.ok) {
      throw new Error(
        `Concordium registry HTTP ${res.status} for ${url}: ${text.slice(0, 300)}`,
      );
    }
    return (body && typeof body === "object" ? body : { value: body }) as Record<
      string,
      unknown
    >;
  }

  checkBadge(id: string, network?: string): Promise<Record<string, unknown>> {
    return this.getJson(
      `${this.mcpUrl}/v1/check-badge/${encodeURIComponent(id)}${network ? `?network=${encodeURIComponent(network)}` : ""}`,
    );
  }

  verifyAgentCard(
    badge: string,
    network?: string,
  ): Promise<Record<string, unknown>> {
    return this.getJson(
      `${this.mcpUrl}/v1/verify-agent-card/${encodeURIComponent(badge)}${network ? `?network=${encodeURIComponent(network)}` : ""}`,
    );
  }

  /** REST variant of build_set_agent_uri — returns the sign-ready tx payload. */
  buildSetAgentUriRest(
    badge: string,
    opts: {
      metadataHashHex: string;
      agentUri?: string;
      sender?: string;
      network?: string;
    },
  ): Promise<Record<string, unknown>> {
    const qs = new URLSearchParams({ metadata_hash_hex: opts.metadataHashHex });
    if (opts.agentUri) qs.set("agent_uri", opts.agentUri);
    if (opts.sender) qs.set("sender", opts.sender);
    if (opts.network) qs.set("network", opts.network);
    return this.getJson(
      `${this.mcpUrl}/v1/build-set-agent-uri/${encodeURIComponent(badge)}?${qs.toString()}`,
    );
  }

  getBadgeJson(
    badge: string,
    network?: string,
  ): Promise<Record<string, unknown>> {
    return this.getJson(
      `${this.mcpUrl}/v1/get-badge-JSON/${encodeURIComponent(badge)}${network ? `?network=${encodeURIComponent(network)}` : ""}`,
    );
  }

  /** Wallet-proxy submission status for a transaction hash. */
  checkTxStatus(txHash: string): Promise<Record<string, unknown>> {
    return this.getJson(
      `${this.walletProxyUrl}/v0/submissionStatus/${encodeURIComponent(txHash)}`,
    );
  }
}

/** Parse a response body that is either plain JSON or SSE `data:` frames. */
function parseJsonOrSse(
  text: string,
  context: string,
): Record<string, unknown> {
  const trimmed = text.trim();
  try {
    return JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    // Not plain JSON — fall through to SSE handling.
  }
  // SSE: take the last `data:` frame (the result message).
  let last: string | undefined;
  for (const line of trimmed.split(/\r?\n/)) {
    if (line.startsWith("data:")) last = line.slice(5).trim();
  }
  if (!last) {
    throw new Error(
      `Concordium MCP ${context}: unparseable response: ${trimmed.slice(0, 200)}`,
    );
  }
  return JSON.parse(last) as Record<string, unknown>;
}

function extractContentText(
  result: Record<string, unknown>,
): string | undefined {
  const content = result.content;
  if (!Array.isArray(content) || content.length === 0) return undefined;
  const first = content[0] as { type?: string; text?: string };
  return typeof first?.text === "string" ? first.text : undefined;
}
