/**
 * Concordium Trusted Agents CLI:
 *   card             build + anchor the canonical ERC-8004 agent card
 *   check            verify a badge / account against the live registry
 *   register-payload produce the sign-ready CIS-8004 registration payload
 */
import { getConfig, type Config } from "../config/env.js";
import {
  CONCORDIUM_CONTRACTS,
  ConcordiumMcpClient,
} from "../concordium/mcpClient.js";
import {
  defaultCardInput,
  getServedAgentCard,
  saveAgentCard,
} from "../concordium/agentCard.js";

interface ParsedArgs {
  positional: string[];
  flags: Record<string, string>;
}

function parseArgs(argv: string[]): ParsedArgs {
  const positional: string[] = [];
  const flags: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = "true";
      }
    } else {
      positional.push(a);
    }
  }
  return { positional, flags };
}

function client(cfg: Config): ConcordiumMcpClient {
  return new ConcordiumMcpClient({
    mcpUrl: cfg.concordiumMcpUrl,
    walletProxyUrl: cfg.concordiumWalletProxyUrl,
  });
}

function usage(): never {
  console.error(`Usage:
  tsx src/cli/concordium.ts card --owner <account> [--token-id <id>] [--network testnet|mainnet]
  tsx src/cli/concordium.ts check <badge-or-account> [--network testnet|mainnet]
  tsx src/cli/concordium.ts register-payload --owner <account> [--network testnet|mainnet]`);
  process.exit(1);
}

function networkFlag(
  flags: Record<string, string>,
  cfg: Config,
): "testnet" | "mainnet" | "devnet" {
  const n = flags.network;
  return n === "testnet" || n === "mainnet" || n === "devnet"
    ? n
    : cfg.concordiumNetwork;
}

async function cmdCard(
  cfg: Config,
  flags: Record<string, string>,
): Promise<void> {
  const owner = flags.owner ?? cfg.concordiumOwnerAccount;
  if (!owner) {
    console.error("Missing --owner <account> (or CONCORDIUM_OWNER_ACCOUNT).");
    process.exit(1);
  }
  const network = networkFlag(flags, cfg);
  const input = {
    ...defaultCardInput(cfg),
    owner_account: owner,
    token_id: flags["token-id"] ?? cfg.concordiumAgentTokenId,
    network,
  };
  console.log(`[concordium] building agent card via MCP (${network})…`);
  const mcp = client(cfg);
  const built = await mcp.buildAgentCard(input);
  const saved = saveAgentCard(cfg.dataDir, built.rawJson);
  console.log(`[concordium] card written: ${saved.path}`);
  console.log(`[concordium] sha256:      ${saved.sha256}`);
  console.log(`[concordium] tool sha256: ${built.sha256Hex}`);
  console.log(`\nNext steps:`);
  console.log(
    `  1. Serve the card publicly — it is live at /.well-known/agent-card.json`,
  );
  console.log(
    `  2. Register on-chain: npm run concordium:register-payload -- --owner ${owner} --network ${network}`,
  );
  console.log(`  3. Sign the payload at https://agent-registry.concordium.com/`);
}

async function cmdCheck(
  cfg: Config,
  positional: string[],
  flags: Record<string, string>,
): Promise<void> {
  const target = positional[1];
  if (!target) usage();
  const network = networkFlag(flags, cfg);
  const mcp = client(cfg);
  console.log(`[concordium] checking "${target}" on ${network}…`);
  const badge = await mcp.checkBadge(target, network);
  console.log(JSON.stringify(badge, null, 2));
  // verify-agent-card expects a Base58 CIS-2 badge token address (<40 chars),
  // not a 50-char account address or a decimal token_id.
  if (target.length < 40) {
    try {
      const verified = await mcp.verifyAgentCard(target, network);
      console.log(`\n[concordium] agent card verification:`);
      console.log(JSON.stringify(verified, null, 2));
    } catch (err) {
      console.log(
        `\n[concordium] agent card verification unavailable: ${err instanceof Error ? err.message : err}`,
      );
    }
  }
  const contracts = CONCORDIUM_CONTRACTS[network];
  console.log(
    `\n[concordium] explorer: ${contracts.explorerBase} (registry <${contracts.cis8004.index},${contracts.cis8004.subindex}>)`,
  );
}

async function cmdRegisterPayload(
  cfg: Config,
  flags: Record<string, string>,
): Promise<void> {
  const owner = flags.owner ?? cfg.concordiumOwnerAccount;
  if (!owner) {
    console.error("Missing --owner <account> (or CONCORDIUM_OWNER_ACCOUNT).");
    process.exit(1);
  }
  const network = networkFlag(flags, cfg);
  const card = getServedAgentCard(cfg);
  console.log(`[concordium] served card sha256: ${card.sha256} (${card.source})`);
  const mcp = client(cfg);
  const payload = await mcp.buildRegister({
    sender: owner,
    agent_uri: cfg.concordiumAgentUri,
    metadata_hash_hex: card.sha256,
    network,
  });
  console.log(`[concordium] sign-ready register payload:`);
  console.log(JSON.stringify(payload, null, 2));
  console.log(`\nNext steps:`);
  console.log(`  1. Open https://agent-registry.concordium.com/`);
  console.log(`  2. Connect the owner wallet and submit the payload above.`);
  console.log(
    `  3. Confirm on CCDScan: ${CONCORDIUM_CONTRACTS[network].explorerBase}`,
  );
}

async function main(): Promise<void> {
  const { positional, flags } = parseArgs(process.argv.slice(2));
  const cmd = positional[0];
  const cfg = getConfig();
  switch (cmd) {
    case "card":
      return cmdCard(cfg, flags);
    case "check":
      return cmdCheck(cfg, positional, flags);
    case "register-payload":
      return cmdRegisterPayload(cfg, flags);
    default:
      usage();
  }
}

main().catch((err) => {
  console.error(`[concordium] failed:`, err instanceof Error ? err.message : err);
  process.exit(1);
});
