/**
 * One-off: capture the 4 UI-v3 screenshots for lead review.
 *  01 public desktop (live) · 02 public mobile (live) · 03 login (live)
 *  04 private dashboard — LOCAL server on a throwaway password hash,
 *     backed by a read-only snapshot of the live VPS sqlite.
 */
import { rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AddressInfo } from "node:net";
import bcrypt from "bcryptjs";
import { chromium } from "playwright";
import { DelphiDb } from "../src/db/sqlite.js";
import { createUiServer } from "../src/web/server.js";
import type { Config } from "../src/config/env.js";

const DIR = dirname(fileURLToPath(import.meta.url));
const OUT = join(DIR, "..", "data", "ui-v3");
const SNAP = join(OUT, "live-copy.sqlite");
const BASE = "https://hackathon.creativegrace.tech";
const THROWAWAY_PW = "shot-ui-v3-throwaway";

function cfg(dataDir: string): Config {
  return {
    delphiApiUrl: "https://delphi.test",
    delphiWallet: "0xdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef",
    competitionSiteUrl: "https://competition.delphi.test",
    geminiModel: "g",
    geminiHardModel: "g",
    groqModel: "g",
    deepseekModel: "d",
    agentId: "t",
    agentDisplayName: "t",
    agentHarness: "t",
    agentModel: "t",
    dryRun: true,
    dataDir,
    artifactsDir: dataDir,
    delphiUiPasswordHash: bcrypt.hashSync(THROWAWAY_PW, 10),
    concordiumNetwork: "testnet",
    concordiumMcpUrl: "https://mcp.test",
    concordiumOwnerAccount: "3yZe7dDfGhJkLmNpQrStUvWxYzAbCdEfGh",
    concordiumAgentBadge: "badgetoken123",
    concordiumAgentTokenId: "42",
    concordiumAgentUri: `${BASE}/.well-known/agent-card.json`,
    concordiumX402PriceMicroCcd: "100000",
    concordiumWalletProxyUrl: "https://wallet-proxy.test",
  };
}

const browser = await chromium.launch();

// 1. Public showcase — desktop 1440x900 fullPage (live)
{
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  await page.goto(`${BASE}/delphi`, { waitUntil: "networkidle" });
  await page.waitForTimeout(1200);
  await page.screenshot({ path: join(OUT, "01-public-desktop.png"), fullPage: true });
  await ctx.close();
  console.log("wrote 01-public-desktop.png");
}

// 2. Public showcase — mobile 390x844 fullPage (live)
{
  const ctx = await browser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    deviceScaleFactor: 2,
  });
  const page = await ctx.newPage();
  await page.goto(`${BASE}/delphi`, { waitUntil: "networkidle" });
  await page.waitForTimeout(1200);
  await page.screenshot({ path: join(OUT, "02-public-mobile.png"), fullPage: true });
  await ctx.close();
  console.log("wrote 02-public-mobile.png");
}

// 3. Login page (live) 1280x800
{
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await ctx.newPage();
  await page.goto(`${BASE}/delphi/login`, { waitUntil: "networkidle" });
  await page.waitForTimeout(600);
  await page.screenshot({ path: join(OUT, "03-login.png") });
  await ctx.close();
  console.log("wrote 03-login.png");
}

// 4. Private dashboard — local server on live-data snapshot + throwaway hash
{
  const db = new DelphiDb(SNAP);
  const server = createUiServer({ cfg: cfg(OUT), db, port: 0, host: "127.0.0.1" });
  await new Promise<void>((r) => server.once("listening", r));
  const port = (server.address() as AddressInfo).port;
  const local = `http://127.0.0.1:${port}`;

  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  const res = await page.request.post(`${local}/api/delphi/login`, {
    data: { password: THROWAWAY_PW },
  });
  if (res.status() !== 200) throw new Error(`login failed: ${res.status()}`);
  await page.goto(`${local}/delphi/admin`, { waitUntil: "networkidle" });
  await page.waitForTimeout(1200);
  await page.screenshot({ path: join(OUT, "04-private-dashboard.png"), fullPage: true });
  await ctx.close();
  server.close();
  db.close();
  console.log("wrote 04-private-dashboard.png");
}

await browser.close();
// throwaway snapshot copy — real data lives on the VPS
rmSync(SNAP, { force: true });
for (const ext of ["-wal", "-shm"]) rmSync(SNAP + ext, { force: true });
console.log("done — snapshot copy deleted");
