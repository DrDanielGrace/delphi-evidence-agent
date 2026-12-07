/**
 * Capture LIVE screenshots of https://hackathon.creativegrace.tech.
 * The authed shot uses a short-lived signed cg_session read from
 * data/ui-live/.session (created on the VPS, never printed).
 */
import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const DIR = dirname(fileURLToPath(import.meta.url));
const OUT = join(DIR, "..", "..", "data", "ui-live");
mkdirSync(OUT, { recursive: true });
const BASE = "https://hackathon.creativegrace.tech";

const session = readFileSync(join(OUT, ".session"), "utf8").trim();
if (!session) throw new Error("missing .session file");

const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
await ctx.addCookies([
  {
    name: "cg_session",
    value: session,
    domain: "hackathon.creativegrace.tech",
    path: "/",
    httpOnly: true,
    secure: true,
    sameSite: "Strict",
  },
]);

// 1. Public hub
const hub = await ctx.newPage();
await hub.goto(`${BASE}/`, { waitUntil: "networkidle" });
await hub.waitForTimeout(800);
await hub.screenshot({ path: join(OUT, "live-hub.png") });
console.log("wrote live-hub.png");

// 2. Delphi gate — unauthenticated context
const ctx2 = await browser.newContext({ viewport: { width: 1280, height: 800 } });
const gate = await ctx2.newPage();
await gate.goto(`${BASE}/delphi`, { waitUntil: "domcontentloaded" });
await gate.waitForTimeout(1200);
await gate.screenshot({ path: join(OUT, "live-delphi-gate.png") });
console.log("wrote live-delphi-gate.png");
await ctx2.close();

// 3. Authed dashboard (real live data)
const ctx3 = await browser.newContext({ viewport: { width: 1280, height: 900 } });
await ctx3.addCookies([
  {
    name: "cg_session",
    value: session,
    domain: "hackathon.creativegrace.tech",
    path: "/",
    httpOnly: true,
    secure: true,
    sameSite: "Strict",
  },
]);
const dash = await ctx3.newPage();
await dash.goto(`${BASE}/delphi`, { waitUntil: "domcontentloaded" });
await dash.waitForTimeout(1500);
await dash.screenshot({ path: join(OUT, "live-delphi-authed.png"), fullPage: true });
console.log("wrote live-delphi-authed.png");

await browser.close();
