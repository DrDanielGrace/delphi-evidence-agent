/**
 * cg-hackathon-ui — lightweight public hub + private Delphi dashboard.
 * Native Node http (no Express), binds 127.0.0.1 only; Caddy terminates TLS.
 * Public routes leak ZERO secrets; /api/delphi/* requires Telegram auth.
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { getConfig, type Config } from "../config/env.js";
import { getDb, type DelphiDb } from "../db/sqlite.js";
import {
  CONCORDIUM_CONTRACTS,
  ConcordiumMcpClient,
} from "../concordium/mcpClient.js";
import { getServedAgentCard } from "../concordium/agentCard.js";
import {
  getAuditTrail,
  syncDelphiJudgedToAudit,
} from "../concordium/auditTrail.js";
import { handleX402EvidenceRequest } from "../concordium/x402.js";
import { DelphiEvidenceClient } from "../delphi/client.js";
import { TelegramNotifier } from "../notify/telegram.js";
import { handleApprovalCallback } from "../pipeline/approval.js";
import {
  getDelphiPrivateDashboard,
  getDelphiPublicShowcase,
} from "./data.js";
import {
  checkLoginLockout,
  clearLoginFailures,
  clearSessionCookieHeader,
  clientIp,
  recordLoginFailure,
  sessionCookieHeader,
  verifyPassword,
  verifySession,
} from "./auth.js";

const DIR = dirname(fileURLToPath(import.meta.url));
// Running via tsx: DIR = src/web/ ; compiled: DIR = dist/src/web/
const VIEWS = [
  join(DIR, "views"),
  join(DIR, "..", "..", "..", "src", "web", "views"),
].find((p) => {
  try {
    readFileSync(join(p, "hub.html"));
    return true;
  } catch {
    return false;
  }
})!;
const REPO = [
  join(DIR, "..", ".."),
  join(DIR, "..", "..", ".."),
].find((p) => {
  try {
    readFileSync(join(p, "hackathons.json"));
    return true;
  } catch {
    return false;
  }
})!;

const SEC_HEADERS: Record<string, string> = {
  "X-Frame-Options": "DENY",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Content-Security-Policy":
    "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:",
};

interface Ctx {
  cfg: Config;
  db: DelphiDb;
  mcpClient: ConcordiumMcpClient;
}

function send(res: ServerResponse, code: number, body: string | Buffer, type = "text/html; charset=utf-8", extra: Record<string, string> = {}) {
  res.writeHead(code, { "Content-Type": type, ...SEC_HEADERS, ...extra });
  res.end(body);
}
const sendJson = (res: ServerResponse, code: number, obj: unknown, extra?: Record<string, string>) =>
  send(res, code, JSON.stringify(obj), "application/json; charset=utf-8", extra);

function authUser(req: IncomingMessage, ctx: Ctx): { userId: string } | null {
  return verifySession(
    req.headers.cookie,
    ctx.cfg.delphiUiPasswordHash,
    ctx.cfg.telegramBotToken,
  );
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let b = "";
    req.on("data", (c) => {
      b += c;
      if (b.length > 64_000) req.destroy();
    });
    req.on("end", () => resolve(b));
    req.on("error", reject);
  });
}

async function route(req: IncomingMessage, res: ServerResponse, ctx: Ctx): Promise<void> {
  const url = new URL(req.url ?? "/", "http://localhost");
  const path = url.pathname;

  // ---- public ----
  if (req.method === "GET" && (path === "/" || path === "/index.html")) {
    return send(res, 200, readFileSync(join(VIEWS, "hub.html")));
  }
  if (
    req.method === "GET" &&
    (path === "/api/hackathons" || path === "/api/public/hackathons")
  ) {
    return sendJson(res, 200, JSON.parse(readFileSync(join(REPO, "hackathons.json"), "utf8")));
  }
  if (req.method === "GET" && (path === "/healthz" || path === "/health")) {
    return sendJson(res, 200, { ok: true });
  }
  if (req.method === "GET" && path === "/delphi") {
    return send(res, 200, readFileSync(join(VIEWS, "delphi.html")));
  }
  if (req.method === "GET" && path === "/api/public/delphi") {
    return sendJson(res, 200, getDelphiPublicShowcase(ctx.db));
  }

  // ---- Delphi login / logout / private dashboard ----
  if (req.method === "GET" && path === "/delphi/login") {
    if (authUser(req, ctx)) {
      return send(res, 302, "", "text/plain", { Location: "/delphi/admin" });
    }
    return send(res, 200, readFileSync(join(VIEWS, "delphi-login.html")));
  }
  if (req.method === "POST" && path === "/api/delphi/login") {
    const ip = clientIp(req);
    const lock = checkLoginLockout(ctx.db, ip);
    if (lock.locked) {
      return sendJson(
        res,
        429,
        { ok: false, error: "locked", retryAfterSec: lock.retryAfterSec },
        { "Retry-After": String(lock.retryAfterSec) },
      );
    }
    let password = "";
    try {
      const body = JSON.parse((await readBody(req)) || "{}") as {
        password?: string;
      };
      password = body.password ?? "";
    } catch {
      /* fall through to verifyPassword("") -> 401 */
    }
    const ok = await verifyPassword(password, ctx.cfg.delphiUiPasswordHash);
    if (!ok) {
      recordLoginFailure(ctx.db, ip);
      const after = checkLoginLockout(ctx.db, ip);
      return sendJson(res, 401, {
        ok: false,
        error: "invalid_password",
        retryAfterSec: after.locked ? after.retryAfterSec : undefined,
      });
    }
    clearLoginFailures(ctx.db, ip);
    return sendJson(
      res,
      200,
      { ok: true },
      {
        "Set-Cookie": sessionCookieHeader(
          ctx.cfg.delphiUiPasswordHash,
          ctx.cfg.telegramBotToken,
        ),
      },
    );
  }
  if (req.method === "POST" && path === "/api/delphi/logout") {
    return sendJson(
      res,
      200,
      { ok: true },
      { "Set-Cookie": clearSessionCookieHeader() },
    );
  }
  if (req.method === "GET" && path === "/delphi/logout") {
    return send(res, 302, "", "text/plain", {
      Location: "/delphi",
      "Set-Cookie": clearSessionCookieHeader(),
    });
  }
  if (
    req.method === "GET" &&
    (path === "/delphi/admin" || path === "/delphi/private")
  ) {
    // Session verified server-side FIRST — logged-out responses contain
    // ZERO private HTML or data (empty-body redirect only).
    if (!authUser(req, ctx)) {
      return send(res, 302, "", "text/plain", { Location: "/delphi/login" });
    }
    return send(res, 200, readFileSync(join(VIEWS, "delphi-admin.html")));
  }

  // ---- Concordium Trusted Agents public surface (ZERO secrets) ----
  if (
    req.method === "GET" &&
    (path === "/.well-known/agent-card.json" ||
      path === "/concordium/agent-card.json")
  ) {
    const card = getServedAgentCard(ctx.cfg);
    return send(res, 200, card.raw, "application/json; charset=utf-8", {
      "Access-Control-Allow-Origin": "*",
    });
  }
  if (req.method === "GET" && path === "/concordium") {
    return send(res, 200, readFileSync(join(VIEWS, "concordium.html")));
  }
  if (req.method === "GET" && path === "/api/concordium/status") {
    const card = getServedAgentCard(ctx.cfg);
    const contracts =
      CONCORDIUM_CONTRACTS[ctx.cfg.concordiumNetwork] ??
      CONCORDIUM_CONTRACTS.testnet;
    let badgeCheck: Record<string, unknown> | null = null;
    let liveCheckError: string | null = null;
    if (ctx.cfg.concordiumAgentBadge) {
      try {
        badgeCheck = await ctx.mcpClient.checkBadge(
          ctx.cfg.concordiumAgentBadge,
          ctx.cfg.concordiumNetwork,
        );
      } catch (err) {
        liveCheckError = err instanceof Error ? err.message : String(err);
      }
    }
    return sendJson(res, 200, {
      ok: true,
      network: ctx.cfg.concordiumNetwork,
      contracts,
      agentUri: ctx.cfg.concordiumAgentUri,
      cardSha256: card.sha256,
      cardSource: card.source,
      ownerAccount: ctx.cfg.concordiumOwnerAccount ?? null,
      badge: ctx.cfg.concordiumAgentBadge ?? null,
      tokenId: ctx.cfg.concordiumAgentTokenId ?? null,
      explorerUrl: contracts.explorerBase,
      verifyUrl: ctx.cfg.concordiumAgentBadge
        ? `${ctx.cfg.concordiumMcpUrl}/v1/check-badge/${ctx.cfg.concordiumAgentBadge}`
        : `${ctx.cfg.concordiumMcpUrl}/v1/check-badge`,
      badgeCheck,
      liveCheckError,
    });
  }
  if (req.method === "GET" && path === "/api/concordium/verify-badge") {
    const id = url.searchParams.get("id") ?? "";
    const network = url.searchParams.get("network") ?? undefined;
    if (!/^[A-Za-z0-9]{10,128}$/.test(id)) {
      return sendJson(res, 400, {
        error: "invalid_id",
        message: "id must be 10-128 alphanumeric characters",
      });
    }
    if (
      network !== undefined &&
      !["testnet", "mainnet", "devnet"].includes(network)
    ) {
      return sendJson(res, 400, { error: "invalid_network" });
    }
    try {
      const result = await ctx.mcpClient.checkBadge(id, network);
      return sendJson(res, 200, result);
    } catch (err) {
      return sendJson(res, 502, {
        error: "registry_unreachable",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }
  if (req.method === "GET" && path === "/api/concordium/audit") {
    syncDelphiJudgedToAudit(ctx.db, ctx.cfg.concordiumAgentBadge);
    return sendJson(res, 200, getAuditTrail(ctx.db, 50));
  }
  if (req.method === "GET" && path === "/api/concordium/x402/evidence") {
    const xPayment = req.headers["x-payment"];
    const result = await handleX402EvidenceRequest({
      reqHeader: Array.isArray(xPayment) ? xPayment[0] : xPayment,
      cfg: ctx.cfg,
      db: ctx.db,
      mcpClient: ctx.mcpClient,
      resourceUrl: "https://hackathon.creativegrace.tech/api/concordium/x402/evidence",
    });
    return sendJson(res, result.status, result.body, result.headers);
  }

  // ---- authenticated API ----
  if (path.startsWith("/api/delphi/")) {
    const user = authUser(req, ctx);
    if (!user) return sendJson(res, 401, { error: "auth required" });

    if (
      req.method === "GET" &&
      (path === "/api/delphi/private" || path === "/api/delphi/overview")
    ) {
      return sendJson(res, 200, getDelphiPrivateDashboard(ctx.db));
    }
    const am = /^\/api\/delphi\/approvals\/(\d+)\/(approve|skip)$/.exec(path);
    if (req.method === "POST" && am) {
      const delphi = ctx.cfg.delphiApiAccessKey ? new DelphiEvidenceClient(ctx.cfg) : undefined;
      const telegram = new TelegramNotifier({
        botToken: ctx.cfg.telegramBotToken,
        getChatId: () => ctx.cfg.telegramChatId ?? ctx.db.getState("telegram_chat_id") ?? undefined,
      });
      await handleApprovalCallback(
        { db: ctx.db, cfg: ctx.cfg, delphi, telegram },
        `${am[2]}:${am[1]}`,
      );
      const approval = ctx.db.getPendingApproval(Number(am[1]));
      return sendJson(res, 200, { ok: true, status: approval?.status });
    }
    if (req.method === "POST" && path === "/api/delphi/control") {
      const body = JSON.parse((await readBody(req)) || "{}") as { action?: string };
      if (body.action === "pause") ctx.db.setState("paused", "1");
      else if (body.action === "resume") {
        ctx.db.setState("paused", "0");
        ctx.db.setState("auto_submit_paused", "0");
        ctx.db.setState("consecutive_zero_pay", "0");
      } else return sendJson(res, 400, { error: "bad action" });
      return sendJson(res, 200, { ok: true });
    }
    return sendJson(res, 404, { error: "not found" });
  }

  send(res, 404, "Not found", "text/plain");
}

export function createUiServer(
  opts: {
    cfg?: Config;
    db?: DelphiDb;
    mcpClient?: ConcordiumMcpClient;
    port?: number;
    host?: string;
  } = {},
) {
  const cfg = opts.cfg ?? getConfig();
  const db = opts.db ?? getDb(`${cfg.dataDir}/delphi.sqlite`);
  const mcpClient =
    opts.mcpClient ??
    new ConcordiumMcpClient({
      mcpUrl: cfg.concordiumMcpUrl,
      walletProxyUrl: cfg.concordiumWalletProxyUrl,
    });
  const server = createServer((req, res) => {
    route(req, res, { cfg, db, mcpClient }).catch((err) => {
      console.error(`[web] ${req.method} ${req.url}:`, err);
      if (!res.headersSent) sendJson(res, 500, { error: "internal" });
      else res.end();
    });
  });
  const port = opts.port ?? Number(process.env.UI_PORT ?? 3847);
  server.listen(port, opts.host ?? "127.0.0.1", () => {
    const addr = server.address();
    const p = typeof addr === "object" && addr ? addr.port : port;
    console.log(`[web] cg-hackathon-ui listening on http://127.0.0.1:${p}`);
  });
  return server;
}

export function startUiServer(port = Number(process.env.UI_PORT ?? 3847)) {
  return createUiServer({ port });
}

// eslint-disable-next-line no-constant-condition
if (process.env.UI_STANDALONE !== "0" && import.meta.url === `file://${process.argv[1]}`) {
  startUiServer();
}
