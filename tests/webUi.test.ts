import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import bcrypt from "bcryptjs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { DelphiDb } from "../src/db/sqlite.js";
import { createUiServer } from "../src/web/server.js";
import {
  checkLoginLockout,
  clientIp,
  clearLoginFailures,
  recordLoginFailure,
  signSession,
  verifyPassword,
  verifySession,
} from "../src/web/auth.js";
import {
  getDelphiPrivateDashboard,
  getDelphiPublicShowcase,
} from "../src/web/data.js";
import { getConfig } from "../src/config/env.js";
import type { Config } from "../src/config/env.js";

const PASSWORD = "correct horse battery";
const HASH = bcrypt.hashSync(PASSWORD, 4); // low cost — test speed only

const dirs: string[] = [];
const servers: Server[] = [];

function tmpDb(): { db: DelphiDb; dir: string } {
  const d = mkdtempSync(join(tmpdir(), "cg-webui-test-"));
  dirs.push(d);
  return { db: new DelphiDb(join(d, "t.sqlite")), dir: d };
}
afterEach(() => {
  while (servers.length) servers.pop()!.close();
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function testCfg(dataDir: string): Config {
  return {
    delphiApiUrl: "https://delphi.test",
    delphiWallet: "0xdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef",
    competitionSiteUrl: "https://competition.delphi.test",
    geminiModel: "g",
    groqModel: "g",
    deepseekModel: "d",
    subqMode: "off",
    subqModel: "subq-savant-latest",
    agentId: "t",
    agentDisplayName: "t",
    agentHarness: "t",
    agentModel: "t",
    dryRun: true,
    dataDir,
    artifactsDir: dataDir,
    delphiUiPasswordHash: HASH,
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

function seedMarket(db: DelphiDb, address = "mkt-secret-1"): void {
  db.upsertMarket({
    address,
    question: "Will the Bundestag pass the organ-donation reform bill?",
    category: "local_language",
    status: "open",
    evidenceOpen: true,
    evidenceCutoffAt: new Date(Date.now() + 86400000).toISOString(),
    closesAt: "",
    listedAt: new Date(Date.now() - 86400000).toISOString(),
    odds: { yes: 0.4, no: 0.6 },
    pots: { judgement: "15000000", settlement: "15000000" },
    potsRemaining: { judgement: "15000000", settlement: "15000000" },
    dataSources: ["https://www.bundestag.de/secret-source"],
    resolutionCriteria: "",
    delphiUrl: "",
  });
}

function seedJudged(db: DelphiDb, address: string, bountyUsd: number): void {
  const delphiId = `d-${Math.random().toString(36).slice(2, 10)}`;
  db.recordSubmission({
    delphiId,
    marketAddress: address,
    direction: "yes",
    note: "SECRET evidence note — must never appear on public API",
    status: "submitted",
    sourceType: "official_api",
    sourceLanguage: "de",
  });
  db.updateSubmissionByDelphiId(delphiId, {
    status: "judged",
    verdict: "accepted",
    bountyAmount: String(Math.round(bountyUsd * 1e6)),
    judged: true,
  });
}

async function serve(
  db: DelphiDb,
  cfg: Config,
): Promise<{ base: string }> {
  const server = createUiServer({ cfg, db, port: 0, host: "127.0.0.1" });
  servers.push(server);
  await new Promise<void>((r) => server.once("listening", r));
  const port = (server.address() as AddressInfo).port;
  return { base: `http://127.0.0.1:${port}` };
}

function cookieFrom(res: Response): string {
  const set = res.headers.get("set-cookie") ?? "";
  const m = /cg_session=([^;]+)/.exec(set);
  return m ? `cg_session=${m[1]}` : "";
}

// ---------------------------------------------------------------------------

describe("password auth primitives", () => {
  it("verifyPassword matches bcrypt hash, fails closed on bad hash", async () => {
    expect(await verifyPassword(PASSWORD, HASH)).toBe(true);
    expect(await verifyPassword("wrong", HASH)).toBe(false);
    expect(await verifyPassword(PASSWORD, undefined)).toBe(false);
    expect(await verifyPassword(PASSWORD, "")).toBe(false);
    expect(await verifyPassword(PASSWORD, "plaintext-no-bcrypt")).toBe(false);
  });

  it("session cookie round-trips and rejects tampering", () => {
    const value = signSession(HASH);
    expect(value.startsWith("admin.")).toBe(true);
    expect(verifySession(`cg_session=${value}`, HASH)).toEqual({ userId: "admin" });
    expect(verifySession(`cg_session=${value}x`, HASH)).toBeNull();
    expect(verifySession("cg_session=bogus", HASH)).toBeNull();
    // different password hash -> different derived secret -> invalid
    expect(
      verifySession(`cg_session=${value}`, HASH.replace(/.$/, "A")),
    ).toBeNull();
  });

  it("lockout: 5 failures locks 15min, persists across checks, clears", () => {
    const { db } = tmpDb();
    const ip = "10.0.0.9";
    expect(checkLoginLockout(db, ip).locked).toBe(false);
    for (let i = 0; i < 4; i++) recordLoginFailure(db, ip);
    expect(checkLoginLockout(db, ip).locked).toBe(false);
    recordLoginFailure(db, ip); // 5th
    const st = checkLoginLockout(db, ip);
    expect(st.locked).toBe(true);
    expect(st.retryAfterSec).toBeGreaterThan(0);
    // survives "restart" — persisted in bot_state, fresh read
    expect(checkLoginLockout(db, ip).locked).toBe(true);
    // expiry
    expect(
      checkLoginLockout(db, ip, Date.now() + 16 * 60 * 1000).locked,
    ).toBe(false);
    clearLoginFailures(db, ip);
    expect(checkLoginLockout(db, ip).locked).toBe(false);
  });

  it("clientIp prefers rightmost X-Forwarded-For (real Caddy peer)", () => {
    const req = {
      headers: { "x-forwarded-for": "1.2.3.4, 10.0.0.1" },
      socket: { remoteAddress: "127.0.0.1" },
    } as never;
    expect(clientIp(req)).toBe("10.0.0.1");
  });
});

// ---------------------------------------------------------------------------

describe("public showcase zero-leak", () => {
  it("GET /delphi serves public html; /api/public/delphi has only safe fields", async () => {
    const { db, dir } = tmpDb();
    seedMarket(db);
    seedJudged(db, "mkt-secret-1", 1.25);
    const { base } = await serve(db, testCfg(dir));

    const html = await (await fetch(`${base}/delphi`)).text();
    expect(html).toContain("CG Research");
    expect(html).toContain("/api/public/delphi");
    expect(html).not.toContain("telegram.org");

    const pub = (await (await fetch(`${base}/api/public/delphi`)).json()) as Record<
      string,
      unknown
    >;
    expect(pub.agent).toBeTruthy();
    expect(pub.stats).toBeTruthy();
    expect(pub.charts).toBeTruthy();
    expect(Array.isArray(pub.recentVerdicts)).toBe(true);
    expect((pub.recentVerdicts as unknown[]).length).toBe(1);
    const v = (pub.recentVerdicts as Record<string, unknown>[])[0];
    expect(v.payoutUsd).toBeCloseTo(1.25);
    expect(Object.keys(v).sort()).toEqual(
      ["dateWat", "marketTitle", "payoutUsd", "verdict"].sort(),
    );

    // Zero private leak: no notes, sources, wallet, queue, thresholds, keys.
    const raw = JSON.stringify(pub);
    for (const leak of [
      "SECRET evidence note",
      "bundestag.de",
      "deadbeef",
      "sourceUrl",
      "releaseCalendar",
      "learnTable",
      "topMarkets",
      "blockedCandidates",
      "apiKey",
      "delphiWallet",
    ]) {
      expect(raw).not.toContain(leak);
    }
  });

  it("verdictsByType buckets duplicates and $0 accepted separately", () => {
    const { db } = tmpDb();
    seedMarket(db);
    // 4 accepted at $0
    for (let i = 0; i < 4; i++) seedJudged(db, "mkt-secret-1", 0);
    // 2 duplicates
    for (let i = 0; i < 2; i++) {
      const delphiId = `dup-${i}`;
      db.recordSubmission({
        delphiId,
        marketAddress: "mkt-secret-1",
        direction: "yes",
        status: "submitted",
      });
      db.updateSubmissionByDelphiId(delphiId, {
        status: "judged",
        verdict: "duplicate",
        bountyAmount: "0",
        judged: true,
      });
    }
    const pub = getDelphiPublicShowcase(db);
    expect(pub.charts.verdictsByType).toEqual({
      acceptedPaid: 0,
      acceptedZero: 4,
      duplicate: 2,
      rejected: 0,
    });
  });

  it("getDelphiPublicShowcase includes only judged submissions", () => {
    const { db } = tmpDb();
    seedMarket(db);
    // non-judged pending submission must NOT appear
    db.recordSubmission({
      marketAddress: "mkt-secret-1",
      direction: "yes",
      note: "pending SECRET",
      status: "submitted",
    });
    const pub = getDelphiPublicShowcase(db);
    expect(pub.recentVerdicts).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------

describe("private dashboard auth flow", () => {
  it("logged-out: /delphi/admin 302s empty, /api/delphi/private 401s", async () => {
    const { db, dir } = tmpDb();
    const { base } = await serve(db, testCfg(dir));

    const admin = await fetch(`${base}/delphi/admin`, { redirect: "manual" });
    expect(admin.status).toBe(302);
    expect(admin.headers.get("location")).toBe("/delphi/login");
    expect(await admin.text()).toBe("");

    const priv = await fetch(`${base}/api/delphi/private`);
    expect(priv.status).toBe(401);

    const login = await fetch(`${base}/delphi/login`, { redirect: "manual" });
    expect(login.status).toBe(200);
    expect(await login.text()).toContain("password");
  });

  it("login: wrong 401, right 200 + strict cookie, admin/private/pause/logout", async () => {
    const { db, dir } = tmpDb();
    seedMarket(db);
    seedJudged(db, "mkt-secret-1", 2.5);
    const { base } = await serve(db, testCfg(dir));

    const bad = await fetch(`${base}/api/delphi/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: "nope" }),
    });
    expect(bad.status).toBe(401);

    const ok = await fetch(`${base}/api/delphi/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: PASSWORD }),
    });
    expect(ok.status).toBe(200);
    const setCookie = ok.headers.get("set-cookie") ?? "";
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Strict");
    expect(setCookie).toContain("Max-Age=604800");
    expect(setCookie).toContain("Secure");

    const cookie = cookieFrom(ok);
    expect(cookie).not.toBe("");

    const admin = await fetch(`${base}/delphi/admin`, {
      headers: { cookie },
      redirect: "manual",
    });
    expect(admin.status).toBe(200);
    expect(await admin.text()).toContain("Private Ops");

    // already-authed /delphi/login -> 302 to /delphi/admin
    const loginRedir = await fetch(`${base}/delphi/login`, {
      headers: { cookie },
      redirect: "manual",
    });
    expect(loginRedir.status).toBe(302);
    expect(loginRedir.headers.get("location")).toBe("/delphi/admin");

    const priv = await fetch(`${base}/api/delphi/private`, {
      headers: { cookie },
    });
    expect(priv.status).toBe(200);
    const privJson = (await priv.json()) as Record<string, unknown>;
    for (const key of [
      "learnTable",
      "topMarkets",
      "releaseCalendar",
      "queue",
      "blockedCandidates",
      "usage",
      "standing",
    ]) {
      expect(privJson[key]).toBeTruthy();
    }

    // overview alias serves the same private payload
    const alias = await fetch(`${base}/api/delphi/overview`, {
      headers: { cookie },
    });
    expect(alias.status).toBe(200);

    // pause / resume control
    for (const action of ["pause", "resume"]) {
      const r = await fetch(`${base}/api/delphi/control`, {
        method: "POST",
        headers: { cookie, "Content-Type": "application/json" },
        body: JSON.stringify({ action }),
      });
      expect(r.status).toBe(200);
    }

    // logout clears cookie; subsequent calls fail
    const out = await fetch(`${base}/api/delphi/logout`, {
      method: "POST",
      headers: { cookie },
    });
    expect(out.status).toBe(200);
    expect(out.headers.get("set-cookie")).toContain("Max-Age=0");
    const after = await fetch(`${base}/delphi/admin`, { redirect: "manual" });
    expect(after.status).toBe(302);
    const afterApi = await fetch(`${base}/api/delphi/private`);
    expect(afterApi.status).toBe(401);
  });

  it("5 wrong logins -> 429 lockout even for the correct password", async () => {
    const { db, dir } = tmpDb();
    const { base } = await serve(db, testCfg(dir));
    const xf = { "X-Forwarded-For": "203.0.113.7" };

    for (let i = 0; i < 5; i++) {
      const r = await fetch(`${base}/api/delphi/login`, {
        method: "POST",
        headers: { ...xf, "Content-Type": "application/json" },
        body: JSON.stringify({ password: `wrong-${i}` }),
      });
      expect(r.status).toBe(401);
    }
    const locked = await fetch(`${base}/api/delphi/login`, {
      method: "POST",
      headers: { ...xf, "Content-Type": "application/json" },
      body: JSON.stringify({ password: PASSWORD }),
    });
    expect(locked.status).toBe(429);
    expect(Number(locked.headers.get("retry-after"))).toBeGreaterThan(0);
    // a different IP is NOT locked
    const other = await fetch(`${base}/api/delphi/login`, {
      method: "POST",
      headers: {
        "X-Forwarded-For": "203.0.113.8",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ password: PASSWORD }),
    });
    expect(other.status).toBe(200);
  });
});

// ---------------------------------------------------------------------------

describe("private dashboard — subq telemetry & ai roles", () => {
  it("exposes usage.subq (calls/search/tokens/status), provider roles, aiRoles", () => {
    const { db } = tmpDb();
    db.recordApiUsage("subq", {
      tokensInput: 1200,
      tokensOutput: 300,
      meta: "note-writer",
    });
    db.recordApiUsage("subq", {
      tokensInput: 800,
      tokensOutput: 200,
      meta: "extract",
    });
    db.recordApiUsage("subq_search", { meta: "web" });

    const d = getDelphiPrivateDashboard(db);
    const sq = (
      d.usage as unknown as { subq: Record<string, unknown> }
    ).subq;
    expect(sq).toBeTruthy();
    expect(sq.callsToday).toBe(2);
    expect(sq.searchCallsToday).toBe(1);
    expect(sq.tokensToday).toBe(2500);
    expect(sq.costUsd).toBe(0);
    expect(sq.mode).toBe(getConfig().subqMode);
    expect(sq.model).toBe(getConfig().subqModel);
    expect(["active", "paused", "billing_disabled", "off"]).toContain(
      sq.status,
    );

    // paused / billing-disabled states surface from bot_state
    db.setState(
      "subq_paused_until",
      new Date(Date.now() + 10 * 60_000).toISOString(),
    );
    const d2 = getDelphiPrivateDashboard(db);
    const sq2 = (
      d2.usage as unknown as { subq: Record<string, unknown> }
    ).subq;
    expect(sq2.pausedUntilWat).toBeTruthy();
    expect(sq2.status).toBe(
      getConfig().subqMode === "off" ? "off" : "paused",
    );
    db.setState("subq_paused_until", "");
    db.setState("subq_billing_disabled", "1");
    const d3 = getDelphiPrivateDashboard(db);
    const sq3 = (
      d3.usage as unknown as { subq: Record<string, unknown> }
    ).subq;
    expect(sq3.status).toBe(
      getConfig().subqMode === "off" ? "off" : "billing_disabled",
    );

    // provider role tags
    const providers = (
      d.usage as unknown as { providers: { key: string; role?: string }[] }
    ).providers;
    const roleOf = (k: string) => providers.find((p) => p.key === k)?.role;
    expect(roleOf("gemini_lite")).toBe("Checking (1/note)");
    expect(roleOf("groq")).toBe("Writing fallback");
    expect(roleOf("openrouter")).toBe("Writing fallback");
    expect(roleOf("gemini_grounding")).toBe("Search fallback");
    expect(roleOf("serper")).toBe("Paid search (burst)");
    expect(roleOf("tavily")).toBe("Paid search (burst)");

    // aiRoles block
    const ar = (d as unknown as { aiRoles: Record<string, string> }).aiRoles;
    expect(ar.writing).toContain("SubQ");
    expect(ar.writing).toContain("DeepSeek");
    expect(ar.checking).toContain("Gemini");
  });

  it("public showcase still leaks ZERO subq/aiRoles/spend keys", () => {
    const { db } = tmpDb();
    db.recordApiUsage("subq", { tokensInput: 50, meta: "extract" });
    seedMarket(db);
    const pub = getDelphiPublicShowcase(db);
    const raw = JSON.stringify(pub);
    for (const leak of [
      "subq",
      "aiRoles",
      "deepseek",
      "searxng",
      "pausedUntil",
      "costUsd",
      "usage",
    ]) {
      expect(raw).not.toContain(leak);
    }
  });
});

// ---------------------------------------------------------------------------

describe("concordium routes still green", () => {
  it("agent card + /concordium + / serve without auth", async () => {
    const { db, dir } = tmpDb();
    const { base } = await serve(db, testCfg(dir));
    const card = await fetch(`${base}/.well-known/agent-card.json`);
    expect(card.status).toBe(200);
    const page = await fetch(`${base}/concordium`);
    expect(page.status).toBe(200);
    const hub = await fetch(`${base}/`);
    expect(hub.status).toBe(200);
  });
});
