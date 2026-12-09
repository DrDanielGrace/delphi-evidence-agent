/**
 * cg-hackathon-ui — lightweight public hub + private Delphi dashboard.
 * Native Node http (no Express), binds 127.0.0.1 only; Caddy terminates TLS.
 * Public routes leak ZERO secrets; /api/delphi/* requires Telegram auth.
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { getConfig, type Config } from "../config/env.js";
import { getDb, type DelphiDb } from "../db/sqlite.js";
import {
  CONCORDIUM_CONTRACTS,
  ConcordiumMcpClient,
} from "../concordium/mcpClient.js";
import {
  getServedAgentCard,
  AGENT_NAME,
  OPERATOR_ORG,
} from "../concordium/agentCard.js";
import {
  getAuditTrail,
  getLatestAuditEventByType,
  getRecentOnChainAuditEvents,
  syncDelphiJudgedToAudit,
  verifyAndRecordAuditAnchor,
} from "../concordium/auditTrail.js";
import { evaluateCounterpartyPolicy } from "../concordium/policy.js";
import {
  handleX402EvidenceRequest,
  verifyX402ReceiptProof,
} from "../concordium/x402.js";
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
const ASSETS = [
  join(DIR, "assets"),
  join(DIR, "..", "..", "..", "src", "web", "assets"),
].find((p) => existsSync(join(p, "cg-shell.css")))!;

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
    "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data:",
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
  send(res, code, JSON.stringify(obj), "application/json; charset=utf-8", {
    "Cache-Control": "no-store",
    ...extra,
  });

function authUser(req: IncomingMessage, ctx: Ctx): { userId: string } | null {
  return verifySession(
    req.headers.cookie,
    ctx.cfg.delphiUiPasswordHash,
    ctx.cfg.telegramBotToken,
  );
}

function readBody(req: IncomingMessage, limit = 64_000): Promise<string> {
  return new Promise((resolve, reject) => {
    let b = "";
    req.on("data", (c) => {
      b += c;
      if (b.length > limit) req.destroy();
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
  if (req.method === "GET" && path === "/favicon.svg") {
    const fp = join(ASSETS, "favicon.svg");
    if (!existsSync(fp)) return send(res, 404, "Not found", "text/plain");
    return send(res, 200, readFileSync(fp), "image/svg+xml", {
      "Cache-Control": "public, max-age=86400, stale-while-revalidate=604800",
    });
  }
  const assetMatch = path.match(/^\/assets\/([a-zA-Z0-9._-]+\.(css|js|png|svg))$/);
  if (req.method === "GET" && assetMatch) {
    const file = assetMatch[1];
    if (basename(file) !== file) return send(res, 404, "Not found", "text/plain");
    const fp = join(ASSETS, file);
    if (!existsSync(fp)) return send(res, 404, "Not found", "text/plain");
    const mime =
      file.endsWith(".css") ? "text/css; charset=utf-8"
      : file.endsWith(".js") ? "application/javascript; charset=utf-8"
      : file.endsWith(".png") ? "image/png"
      : "image/svg+xml";
    return send(res, 200, readFileSync(fp), mime, {
      "Cache-Control": "public, max-age=86400, stale-while-revalidate=604800",
    });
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
  // NOTE: no GET logout - that was a CSRF vector (any <img> could log the
  // operator out). Logout is POST /api/delphi/logout only.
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
    // Loosened CSP scoped to this page only: allows the dynamic ES-module
    // import of Concordium's Web SDK from esm.sh for wallet connect.
    return send(res, 200, readFileSync(join(VIEWS, "concordium.html")), "text/html; charset=utf-8", {
      "Content-Security-Policy":
        "default-src 'self'; script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval' https://esm.sh chrome-extension:; connect-src 'self' https://esm.sh; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data:",
    });
  }
  if (req.method === "GET" && path === "/api/concordium/pin-payload") {
    if (!ctx.cfg.concordiumAgentBadge || !ctx.cfg.concordiumOwnerAccount) {
      return sendJson(res, 400, { error: "badge_not_configured" });
    }
    try {
      const card = getServedAgentCard(ctx.cfg);
      const payload = await ctx.mcpClient.buildSetAgentUriRest(
        ctx.cfg.concordiumAgentBadge,
        {
          metadataHashHex: card.sha256,
          sender: ctx.cfg.concordiumOwnerAccount,
          network: ctx.cfg.concordiumNetwork,
        },
      );
      const schemaBase64 = readFileSync(
        join(REPO, "src", "concordium", "cis8004-schema.b64"),
        "utf8",
      ).trim();
      return sendJson(res, 200, {
        ok: true,
        network: ctx.cfg.concordiumNetwork,
        badge: ctx.cfg.concordiumAgentBadge,
        ownerAccount: ctx.cfg.concordiumOwnerAccount,
        cardSha256: card.sha256,
        agentUri: ctx.cfg.concordiumAgentUri,
        payload,
        schemaBase64,
      });
    } catch (err) {
      return sendJson(res, 502, {
        error: "registry_unreachable",
        message: err instanceof Error ? err.message : String(err),
      });
    }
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
    const latestX402 = getLatestAuditEventByType(
      ctx.db,
      "x402_payment_verified",
    );
    const latestAnchor = getLatestAuditEventByType(
      ctx.db,
      "audit_root_anchored",
    );
    const ccdExplorerTx = (hash: unknown) =>
      `https://ccdexplorer.io/${ctx.cfg.concordiumNetwork}/transaction/${hash}`;
    const onChainProofs =
      ctx.cfg.concordiumAgentBadge === "JyP9V11Lg7nmAr7pd1FjR" &&
      ctx.cfg.concordiumNetwork === "testnet"
        ? {
            registerTxHash:
              "57414fc6cb24428a8f74704489b7be4f3ad0fc9f9a6b6a40969a4988fc3cbd78",
            setAgentUriTxHash:
              "d5def80fc7bda21d242e30d88e0d18f76fc0aa8f85558999e4fcbb190fc7f23a",
          }
        : null;
    // Newest first: live audit events, then the two static identity proofs.
    const onChainReceipts: {
      id: number | null;
      kind: "register" | "setAgentURI" | "x402_payment" | "audit_anchor";
      label: string;
      txHash: unknown;
      explorerUrl: string;
      createdAt: string | null;
      amountMicroCcd: string | null;
      payerAccount: string | null;
      challengeId: string | null;
      anchoredRootHash: string | null;
    }[] = [];
    for (const ev of getRecentOnChainAuditEvents(ctx.db, 25)) {
      const tx = ev.payload.txHash;
      onChainReceipts.push({
        id: ev.id,
        kind:
          ev.eventType === "x402_payment_verified"
            ? "x402_payment"
            : "audit_anchor",
        label:
          ev.eventType === "x402_payment_verified"
            ? "Live x402 Payment"
            : "EU AI Act Audit Anchor",
        txHash: tx ?? null,
        explorerUrl:
          (ev.payload.explorerUrl as string | undefined) ??
          (tx ? ccdExplorerTx(tx) : ""),
        createdAt: ev.createdAt ?? null,
        amountMicroCcd: (ev.payload.amountMicroCcd as string | null) ?? null,
        payerAccount:
          (ev.payload.payerAccount as string | null) ??
          (ev.payload.anchoredBy as string | null) ??
          null,
        challengeId: (ev.payload.challengeId as string | null) ?? null,
        anchoredRootHash:
          (ev.payload.anchoredRootHash as string | null) ?? null,
      });
    }
    if (onChainProofs) {
      onChainReceipts.push(
        {
          id: null,
          kind: "setAgentURI",
          label: "SetAgentURI Hash Pin",
          txHash: onChainProofs.setAgentUriTxHash,
          explorerUrl: ccdExplorerTx(onChainProofs.setAgentUriTxHash),
          createdAt: new Date(1796604589033).toISOString(),
          amountMicroCcd: null,
          payerAccount: null,
          challengeId: null,
          anchoredRootHash: null,
        },
        {
          id: null,
          kind: "register",
          label: "CIS-8004 Register",
          txHash: onChainProofs.registerTxHash,
          explorerUrl: ccdExplorerTx(onChainProofs.registerTxHash),
          createdAt: new Date(1796601773033).toISOString(),
          amountMicroCcd: null,
          payerAccount: null,
          challengeId: null,
          anchoredRootHash: null,
        },
      );
    }
    const statusEtag =
      `W/"status-${card.sha256.slice(0, 16)}-` +
      `${String(badgeCheck?.badge_valid ?? "null")}-` +
      `${String(latestX402?.payload?.txHash ?? "none").slice(0, 12)}-` +
      `${String(latestAnchor?.payload?.txHash ?? "none").slice(0, 12)}-` +
      `${onChainReceipts.length}"`;
    if (req.headers["if-none-match"] === statusEtag) {
      res.writeHead(304, {
        ...SEC_HEADERS,
        ETag: statusEtag,
        "Cache-Control": "no-store",
      });
      res.end();
      return;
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
      explorerUrl: ctx.cfg.concordiumOwnerAccount
        ? `${contracts.explorerBase}/account/${ctx.cfg.concordiumOwnerAccount}`
        : contracts.explorerBase,
      verifyUrl: ctx.cfg.concordiumAgentBadge
        ? `${ctx.cfg.concordiumMcpUrl}/v1/check-badge/${ctx.cfg.concordiumAgentBadge}`
        : `${ctx.cfg.concordiumMcpUrl}/v1/check-badge`,
      badgeCheck,
      liveCheckError,
      x402PriceMicroCcd: ctx.cfg.concordiumX402PriceMicroCcd,
      policy: badgeCheck ? evaluateCounterpartyPolicy(badgeCheck) : null,
      onChainProofs,
      onChainReceipts,
      onChainReceiptsCount: onChainReceipts.length,
      latestX402Receipt: latestX402
        ? {
            txHash: latestX402.payload.txHash ?? null,
            payerAccount: latestX402.payload.payerAccount ?? null,
            payerBadge: latestX402.payload.payerBadge ?? null,
            amountMicroCcd: latestX402.payload.amountMicroCcd ?? null,
            createdAt: latestX402.createdAt,
            explorerUrl:
              latestX402.payload.explorerUrl ??
              ccdExplorerTx(latestX402.payload.txHash),
          }
        : null,
      latestAuditAnchor: latestAnchor
        ? {
            txHash: latestAnchor.payload.txHash ?? null,
            anchoredRootHash: latestAnchor.payload.anchoredRootHash ?? null,
            anchoredEntries: latestAnchor.payload.anchoredEntries ?? null,
            anchoredBy: latestAnchor.payload.anchoredBy ?? null,
            createdAt: latestAnchor.createdAt,
            explorerUrl:
              latestAnchor.payload.explorerUrl ??
              ccdExplorerTx(latestAnchor.payload.txHash),
          }
        : null,
    },
    { ETag: statusEtag });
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
      return sendJson(res, 200, {
        ...result,
        policy: evaluateCounterpartyPolicy(result),
      });
    } catch (err) {
      return sendJson(res, 502, {
        error: "registry_unreachable",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }
  if (req.method === "GET" && path === "/api/concordium/audit") {
    syncDelphiJudgedToAudit(ctx.db, ctx.cfg.concordiumAgentBadge);
    const trail = getAuditTrail(ctx.db, 50);
    const latestAnchor = getLatestAuditEventByType(
      ctx.db,
      "audit_root_anchored",
    );
    const auditEtag =
      `W/"audit-${trail.totalEntries}-${trail.latestHash ?? "empty"}-` +
      `${String(latestAnchor?.payload?.txHash ?? "none")}"`;
    if (req.headers["if-none-match"] === auditEtag) {
      res.writeHead(304, {
        ...SEC_HEADERS,
        ETag: auditEtag,
        "Cache-Control": "no-store",
      });
      res.end();
      return;
    }
    return sendJson(res, 200, { ...trail, latestAnchor }, { ETag: auditEtag });
  }
  if (req.method === "GET" && path === "/api/concordium/audit/export") {
    syncDelphiJudgedToAudit(ctx.db, ctx.cfg.concordiumAgentBadge);
    const trail = getAuditTrail(ctx.db, 200);
    const latestAnchor = getLatestAuditEventByType(
      ctx.db,
      "audit_root_anchored",
    );
    const card = getServedAgentCard(ctx.cfg);
    const contracts =
      CONCORDIUM_CONTRACTS[ctx.cfg.concordiumNetwork] ??
      CONCORDIUM_CONTRACTS.testnet;
    return sendJson(
      res,
      200,
      {
        standard: "EU AI Act Article 12 · Hash-Chained Audit Proof Bundle",
        exportedAt: new Date().toISOString(),
        agent: {
          name: AGENT_NAME,
          operator: OPERATOR_ORG,
          badge: ctx.cfg.concordiumAgentBadge ?? null,
          tokenId: ctx.cfg.concordiumAgentTokenId ?? null,
          network: ctx.cfg.concordiumNetwork,
          agentCardUri: ctx.cfg.concordiumAgentUri,
          agentCardSha256: card.sha256,
          ownerAccount: ctx.cfg.concordiumOwnerAccount ?? null,
          contracts,
        },
        chain: {
          valid: trail.chainValid,
          brokenAtId: trail.brokenAtId,
          totalEntries: trail.totalEntries,
          latestHash: trail.latestHash,
          latestAnchor,
        },
        verificationFormula:
          "SHA-256(prevHash + '|' + createdAt + '|' + eventType + '|' + JSON.stringify(payload)) from GENESIS in ascending id order",
        entries: trail.entries,
      },
      {
        "Content-Disposition":
          'attachment; filename="cg-eu-ai-act-audit-proof.json"',
        "Cache-Control": "no-store",
      },
    );
  }
  if (req.method === "POST" && path === "/api/concordium/audit/anchor") {
    let body: Record<string, unknown>;
    try {
      body = JSON.parse((await readBody(req, 16_000)) || "{}") as Record<
        string,
        unknown
      >;
    } catch {
      return sendJson(res, 400, { error: "invalid_json" });
    }
    const result = await verifyAndRecordAuditAnchor({
      db: ctx.db,
      cfg: ctx.cfg,
      mcpClient: ctx.mcpClient,
      body,
    });
    return sendJson(res, result.status, result.body);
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
  if (req.method === "GET" && path === "/api/concordium/x402/verify-receipt") {
    const url = new URL(req.url ?? "", "http://localhost");
    const result = await verifyX402ReceiptProof({
      txHash: url.searchParams.get("txHash") ?? "",
      cfg: ctx.cfg,
      db: ctx.db,
      mcpClient: ctx.mcpClient,
    });
    return sendJson(res, result.status, result.body);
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
