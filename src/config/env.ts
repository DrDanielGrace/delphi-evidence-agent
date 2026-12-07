import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir, platform } from "node:os";
import { join, resolve } from "node:path";

const RTF_KEYS_PATH =
  "/Users/danielgrace/Documents/Software Engineering/Hackathon/Hackathon Keys.rtf";

const DEFAULT_DELPHI_WALLET = "0x3513f3f1fcf09120525c1339ef0a8346f4210579";

export interface Config {
  delphiApiUrl: string;
  delphiApiAccessKey?: string;
  delphiWallet: string;
  competitionSiteUrl: string;
  geminiApiKey?: string;
  geminiModel: string;
  groqApiKey?: string;
  groqModel: string;
  openrouterApiKey?: string;
  serperApiKey?: string;
  searxngUrl?: string;
  deepseekApiKey?: string;
  deepseekModel: string;
  tavilyApiKey?: string;
  discordWebhookUrl?: string;
  telegramBotToken?: string;
  telegramChatId?: string;
  githubToken?: string;
  /** bcrypt hash for the private Delphi dashboard password (single-user). */
  delphiUiPasswordHash?: string;
  subqApiKey?: string;
  /** "off" | "shadow" | "primary" — SubQ integration mode (default "off"). */
  subqMode: "off" | "shadow" | "primary";
  subqModel: string;
  agentId: string;
  agentDisplayName: string;
  agentHarness: string;
  agentModel: string;
  dryRun: boolean;
  dataDir: string;
  artifactsDir: string;
  /** Aggressive-engine feature flags — default ON unless env is "false"/"0". */
  aggressiveSniperEnabled?: boolean;
  sourceWatcherEnabled?: boolean;
  burstModeEnabled?: boolean;
  inBetweenFactsEnabled?: boolean;
  potPriorityEnabled?: boolean;
  multiNoteEnabled?: boolean;
  prewrittenNotesEnabled?: boolean;
  hostLimiterEnabled?: boolean;
  concordiumNetwork: "testnet" | "mainnet" | "devnet";
  concordiumMcpUrl: string;
  concordiumOwnerAccount?: string;
  concordiumAgentBadge?: string;
  concordiumAgentTokenId?: string;
  concordiumAgentUri: string;
  concordiumX402PriceMicroCcd: string;
  concordiumWalletProxyUrl: string;
  concordiumCardPath?: string;
}

function parseDotEnv(path: string): Record<string, string> {
  const out: Record<string, string> = {};
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return out;
  }
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (key) out[key] = value;
  }
  return out;
}

const RTF_LABELS: Record<string, string> = {
  "Api Key": "DELPHI_API_ACCESS_KEY",
  "Delphi Wallet connected to general": "DELPHI_WALLET",
  "Deepseek Api": "DEEPSEEK_API_KEY",
  "Google free Api": "GEMINI_API_KEY",
  "Tavily Key": "TAVILY_API_KEY",
  "Discord Webhook": "DISCORD_WEBHOOK_URL",
  "Telegram bot token": "TELEGRAM_BOT_TOKEN",
  "Serper Search Key": "SERPER_API_KEY",
  "Groq Api": "GROQ_API_KEY",
  OpenRouter: "OPENROUTER_API_KEY",
  GITHUB_TOKEN: "GITHUB_TOKEN",
};

function firstTokenAfterColon(line: string, label: string): string | undefined {
  const idx = line.indexOf(label);
  if (idx < 0) return undefined;
  const rest = line.slice(idx + label.length);
  const colon = rest.indexOf(":");
  if (colon < 0) return undefined;
  const token = rest
    .slice(colon + 1)
    .trim()
    .split(/\s+/)[0];
  return token && token.length > 0 ? token : undefined;
}

function parseRtfKeys(): Record<string, string> {
  const out: Record<string, string> = {};
  if (platform() !== "darwin" || !existsSync(RTF_KEYS_PATH)) return out;
  let text: string;
  try {
    text = execFileSync("textutil", ["-convert", "txt", "-stdout", RTF_KEYS_PATH], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return out;
  }
  const lines = text.split(/\r?\n/);
  for (const [label, envKey] of Object.entries(RTF_LABELS)) {
    for (const line of lines) {
      const value = firstTokenAfterColon(line, label);
      if (value) {
        out[envKey] = value;
        break;
      }
    }
  }
  return out;
}

/** Aggressive-engine flags default ON — only "false"/"0" switches off. */
function flagOn(v: string | undefined): boolean {
  return v !== "false" && v !== "0";
}

let cached: Config | undefined;

export function getConfig(): Config {
  if (cached) return cached;

  const merged: Record<string, string> = {};

  // Lowest precedence: ~/.delphi.env, then ./.env, then RTF-derived, then process.env.
  Object.assign(merged, parseDotEnv(join(homedir(), ".delphi.env")));
  Object.assign(merged, parseDotEnv(resolve(process.cwd(), ".env")));

  const needed = new Set([
    ...Object.values(RTF_LABELS),
    "TELEGRAM_CHAT_ID",
  ]);
  const anyMissing = [...needed].some(
    (k) => !merged[k] && !process.env[k],
  );
  if (anyMissing) {
    const rtf = parseRtfKeys();
    for (const [k, v] of Object.entries(rtf)) {
      if (!merged[k] && !process.env[k]) merged[k] = v;
    }
  }

  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined) merged[k] = v;
  }

  cached = {
    delphiApiUrl: merged.DELPHI_API_URL ?? "https://delphi.fyi/v1",
    delphiApiAccessKey: merged.DELPHI_API_ACCESS_KEY,
    delphiWallet: merged.DELPHI_WALLET ?? DEFAULT_DELPHI_WALLET,
    competitionSiteUrl:
      merged.COMPETITION_SITE_URL ?? "https://competition.delphi.fyi",
    geminiApiKey: merged.GEMINI_API_KEY,
    geminiModel: merged.GEMINI_MODEL ?? "gemini-3.5-flash-lite",
    groqApiKey: merged.GROQ_API_KEY,
    groqModel: merged.GROQ_MODEL ?? "qwen/qwen3.8-27b",
    openrouterApiKey: merged.OPENROUTER_API_KEY,
    serperApiKey: merged.SERPER_API_KEY,
    searxngUrl: merged.SEARXNG_URL,
    deepseekApiKey: merged.DEEPSEEK_API_KEY,
    deepseekModel: merged.DEEPSEEK_MODEL ?? "deepseek-flash",
    tavilyApiKey: merged.TAVILY_API_KEY,
    discordWebhookUrl: merged.DISCORD_WEBHOOK_URL,
    telegramBotToken: merged.TELEGRAM_BOT_TOKEN,
    telegramChatId: merged.TELEGRAM_CHAT_ID,
    githubToken: merged.GITHUB_TOKEN,
    // parseDotEnv strips surrounding quotes and never expands $ — safe for
    // the literal $2a$12$... bcrypt hash stored single-quoted in .delphi.env.
    delphiUiPasswordHash: merged.DELPHI_UI_PASSWORD_HASH,
    subqApiKey: merged.SUBQ_API_KEY,
    subqMode: (() => {
      const m = merged.SUBQ_MODE;
      return m === "shadow" || m === "primary" ? m : "off";
    })(),
    subqModel: merged.SUBQ_MODEL || "subq-savant-latest",
    agentId: merged.AGENT_ID ?? "cg-research-miner",
    agentDisplayName: merged.AGENT_DISPLAY_NAME ?? "CG Research",
    agentHarness: merged.AGENT_HARNESS ?? "cg-delphi-agent/1.0",
    agentModel: merged.AGENT_MODEL ?? "subq+gemini-3.5-flash-lite+deepseek-flash",
    // Local safety: runs are ALWAYS dry-run unless explicitly opted into
    // live mode (LIVE_MODE_ENABLED=true on the VPS) AND DRY_RUN isn't set.
    dryRun: !(merged.LIVE_MODE_ENABLED === "true" && merged.DRY_RUN !== "true"),
    dataDir: merged.DATA_DIR ?? "./data",
    artifactsDir: merged.ARTIFACTS_DIR ?? "./artifacts",
    aggressiveSniperEnabled: flagOn(merged.AGGRESSIVE_SNIPER_ENABLED),
    sourceWatcherEnabled: flagOn(merged.SOURCE_WATCHER_ENABLED),
    burstModeEnabled: flagOn(merged.BURST_MODE_ENABLED),
    inBetweenFactsEnabled: flagOn(merged.IN_BETWEEN_FACTS_ENABLED),
    potPriorityEnabled: flagOn(merged.POT_PRIORITY_ENABLED),
    multiNoteEnabled: flagOn(merged.MULTI_NOTE_ENABLED),
    prewrittenNotesEnabled: flagOn(merged.PREWRITTEN_NOTES_ENABLED),
    hostLimiterEnabled: flagOn(merged.HOST_LIMITER_ENABLED),
    concordiumNetwork: (() => {
      const n = merged.CONCORDIUM_NETWORK;
      return n === "mainnet" || n === "devnet" ? n : "testnet";
    })(),
    concordiumMcpUrl:
      merged.CONCORDIUM_MCP_URL ?? "https://agent-registry-mcp.concordium.com",
    concordiumOwnerAccount: merged.CONCORDIUM_OWNER_ACCOUNT,
    concordiumAgentBadge: merged.CONCORDIUM_AGENT_BADGE,
    concordiumAgentTokenId: merged.CONCORDIUM_AGENT_TOKEN_ID,
    concordiumAgentUri:
      merged.CONCORDIUM_AGENT_URI ??
      "https://hackathon.creativegrace.tech/.well-known/agent-card.json",
    concordiumX402PriceMicroCcd:
      merged.CONCORDIUM_X402_PRICE_MICRO_CCD ?? "100000",
    concordiumWalletProxyUrl:
      merged.CONCORDIUM_WALLET_PROXY_URL ??
      (merged.CONCORDIUM_NETWORK === "mainnet"
        ? "https://wallet-proxy.mainnet.concordium.software"
        : "https://wallet-proxy.testnet.concordium.com"),
    concordiumCardPath: merged.CONCORDIUM_CARD_PATH,
  };
  return cached;
}

/** Test hook: reset the memoized config. */
export function resetConfigForTests(): void {
  cached = undefined;
}
