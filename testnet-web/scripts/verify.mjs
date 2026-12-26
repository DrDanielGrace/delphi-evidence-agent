/* Local preview server + full Playwright verification for testnet-web. */
import http from "node:http";
import { readFileSync, readdirSync, statSync, mkdirSync } from "node:fs";
import { join, dirname, extname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";

const require = createRequire(resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "package.json"));
const { chromium } = require("playwright");

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const FIX = "/tmp/cg-testnet-fixtures";
const SHOTS = "/tmp/cg-testnet-verify";
mkdirSync(SHOTS, { recursive: true });

const MIME = { ".html": "text/html; charset=utf-8", ".css": "text/css", ".js": "text/javascript", ".svg": "image/svg+xml", ".json": "application/json", ".png": "image/png", ".ico": "image/x-icon" };

/* ---------- fixture server with real ETag / 304 ---------- */
const server = http.createServer((req, res) => {
  const url = new URL(req.url, "http://x");
  let p = decodeURIComponent(url.pathname);
  const telemetry = p === "/trac/status.json" ? join(FIX, "status.json")
    : p === "/flop/fleet.json" ? join(FIX, "fleet.json") : null;
  if (telemetry) {
    const body = readFileSync(telemetry);
    const st = statSync(telemetry);
    const etag = `"${st.size}-${Math.floor(st.mtimeMs)}"`;
    const lm = st.mtime.toUTCString();
    res.setHeader("ETag", etag);
    res.setHeader("Last-Modified", lm);
    res.setHeader("Cache-Control", "no-store");
    if (req.headers["if-none-match"] === etag || (req.headers["if-modified-since"] && new Date(req.headers["if-modified-since"]) >= new Date(Math.floor(st.mtimeMs / 1000) * 1000))) {
      res.writeHead(304).end();
      return;
    }
    res.setHeader("Content-Type", "application/json");
    res.writeHead(200).end(body);
    return;
  }
  if (p.endsWith("/")) p += "index.html";
  let fp = join(ROOT, p);
  let ok = false, code = 200;
  try { ok = statSync(fp).isFile(); } catch (e) {}
  if (!ok) { fp = join(ROOT, "404.html"); code = 404; }
  const body = readFileSync(fp);
  res.setHeader("Content-Type", MIME[extname(fp)] || "application/octet-stream");
  if (p.startsWith("/assets/") || p === "/favicon.svg") res.setHeader("Cache-Control", "public, max-age=2592000");
  res.writeHead(code).end(body);
});

/* ---------- checks ---------- */
let pass = 0, fail = 0;
const failures = [];
function check(name, cond, extra) {
  if (cond) { pass++; console.log("  PASS " + name); }
  else { fail++; failures.push(name + (extra ? " :: " + extra : "")); console.log("  FAIL " + name + (extra ? " :: " + extra : "")); }
}

/* ---------- 1. static OpSec + voice scan (verify.mjs excluded: it holds the patterns) ---------- */
function walk(dir, out = []) {
  for (const f of readdirSync(dir)) {
    const p = join(dir, f), s = statSync(p);
    if (s.isDirectory()) walk(p, out); else out.push(p);
  }
  return out;
}
const BANS = [
  ["Contabo", /Contabo/i], ["Oracle", /\bOracle\b/i], ["Azure", /Azure/i], ["AWS", /\bAWS\b/i],
  ["IP-1", /77\.216\.164\.85/], ["IP-2", /92\.5\.113\.25/],
  ["bare-170", /(?<![\d,.])170(?!\d)/], ["247KB", /247\s?KB/i],
  ["Scout", /\bScout\b/], ["Faucet Sniper", /Faucet Sniper/i], ["Voucher Spender", /Voucher Spender/i],
  ["Gateway Enrollment", /Gateway Enrollment/i], ["em-dash", /—/],
  ["buzzword", /\b(delve|unlock|seamless|cutting-edge|empower|revolutioniz\w*|tapestry|next-gen|mission-driven|trajectory|bespoke|rigor|craftsmanship)\b/i],
];
console.log("== static scan ==");
const allFiles = walk(ROOT).filter((f) => !f.endsWith("verify.mjs"));
for (const f of allFiles) {
  const t = readFileSync(f, "utf8");
  const rel = f.slice(ROOT.length + 1);
  for (const [label, re] of BANS) {
    check(`static ${rel} no ${label}`, !re.test(t));
  }
}

/* ---------- server up ---------- */
await new Promise((r) => server.listen(4399, "127.0.0.1", r));
const BASE = "http://127.0.0.1:4399";

/* ---------- 304 conditional check ---------- */
const r1 = await fetch(BASE + "/trac/status.json");
const etag = r1.headers.get("etag");
const r2 = await fetch(BASE + "/trac/status.json", { headers: { "If-None-Match": etag } });
check("fixture ETag present", !!etag);
check("conditional GET returns 304", r2.status === 304, "got " + r2.status);
check("telemetry no-store", r1.headers.get("cache-control") === "no-store");

/* ---------- playwright ---------- */
const browser = await chromium.launch();
const PROVIDERS = ["Contabo", "Oracle", "Azure", "AWS"];

async function newPage(vw, vh, theme) {
  const ctx = await browser.newContext({ viewport: { width: vw, height: vh }, colorScheme: theme });
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push("pageerror: " + e.message));
  page.on("console", (m) => { if (m.type() === "error") errors.push("console: " + m.text()); });
  /* mock external endpoints cleanly: fonts + flop.network APIs + flopscan */
  await page.route("**://fonts.googleapis.com/**", (r) => r.fulfill({ status: 200, contentType: "text/css", body: "/*stub*/" }));
  await page.route("**://fonts.gstatic.com/**", (r) => r.fulfill({ status: 200, contentType: "font/woff2", body: Buffer.alloc(0) }));
  await page.route("**://faucet.flop.network/**", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ status: "open", pendingGrants: 5, balanceFlop: 124.5, dailyCap: 500, pools: { ordinaryStarter: 2.5, refill: 1.0, chatStarter: 0.5 } }) }));
  await page.route("**://gateway.testnet.flop.network/**", (r) => {
    const body = new URL(r.request().url()).pathname.endsWith("/health")
      ? { status: "ok" }
      : { data: [{ id: "flop-7b-instruct", owned_by: "FLOP Labs", context_length: 8192 }] };
    r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
  });
  await page.route("**://testnet.flopscan.io/**", (r) => r.fulfill({ status: 200, contentType: "text/html", body: "<html></html>" }));
  if (page.routeWebSocket) {
    await page.routeWebSocket(/testnet\.flop\.network/, (ws) => {
      ws.onMessage((m) => {
        try {
          const j = JSON.parse(m);
          let result = null;
          if (j.method === "system_properties") result = { tokenDecimals: [18], tokenSymbol: ["FLOP"] };
          else if (j.method === "chain_getHeader") result = { number: "0x1a2b3c" };
          else result = [{ block: "0x1", changes: [] }];
          ws.send(JSON.stringify({ id: j.id, jsonrpc: "2.0", result: result }));
        } catch (e) {}
      });
    });
  }
  if (theme === "light") {
    await page.addInitScript(() => { try { localStorage.setItem("cg-theme", "light"); } catch (e) {} });
  }
  return { ctx, page, errors };
}
const settle = (page, ms = 1200) => page.waitForTimeout(ms);

/* ---------- viewports x themes x routes ---------- */
console.log("== viewport/theme/route matrix ==");
const ROUTES = ["/", "/trac/", "/flop/"];
const VPS = [[375, 700], [768, 900], [1440, 900], [1728, 950]];
for (const [w, h] of VPS) {
  for (const theme of ["dark", "light"]) {
    for (const route of ROUTES) {
      const { ctx, page, errors } = await newPage(w, h, theme);
      await page.goto(BASE + route, { waitUntil: "domcontentloaded" });
      await settle(page);
      const over = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      check(`${route} @${w} ${theme}: no console errors`, errors.length === 0, errors.slice(0, 3).join(" | "));
      check(`${route} @${w} ${theme}: no horizontal overflow`, over <= 1, "over by " + over);
      await page.screenshot({ path: join(SHOTS, `${route === "/" ? "index" : route.replaceAll("/", "")}-${w}-${theme}.png`), fullPage: false });
      await ctx.close();
    }
  }
}

/* ---------- DOM OpSec + zone anonymization ---------- */
console.log("== DOM opsec ==");
{
  const { ctx, page } = await newPage(1440, 900, "dark");
  await page.goto(BASE + "/flop/", { waitUntil: "domcontentloaded" });
  await settle(page, 2500);
  const txt = await page.evaluate(() => document.body.innerText);
  for (const p of PROVIDERS) check(`/flop DOM has no ${p}`, !txt.includes(p));
  for (const z of ["Zone A", "Zone B", "Zone C"]) check(`/flop DOM renders ${z}`, txt.includes(z));
  await ctx.close();
  const { ctx: c2, page: p2 } = await newPage(1440, 900, "dark");
  for (const route of ["/", "/trac/"]) {
    await p2.goto(BASE + route, { waitUntil: "domcontentloaded" });
    await settle(p2);
    const t = await p2.evaluate(() => document.body.innerText);
    for (const p of PROVIDERS) check(`${route} DOM has no ${p}`, !t.includes(p));
  }
  const tt = await p2.evaluate(() => document.body.innerText);
  check("/trac DOM uses Host Memory label", tt.includes("Host Memory"));
  await c2.close();
}

/* ---------- primary button contrast (dark + light) ---------- */
console.log("== primary button ==");
for (const theme of ["dark", "light"]) {
  const { ctx, page } = await newPage(1440, 900, theme);
  await page.goto(BASE + "/", { waitUntil: "domcontentloaded" });
  await settle(page);
  const s = await page.locator(".cg-btn-primary").first().evaluate((e) => {
    const cs = getComputedStyle(e);
    return { bg: cs.backgroundImage || cs.backgroundColor, color: cs.color };
  });
  const hasGrad = /gradient/.test(s.bg) || /rgb/.test(s.bg);
  check(`btn-primary ${theme} has visible cobalt bg`, hasGrad, s.bg);
  check(`btn-primary ${theme} light text`, /rgb\(24[0-9]|rgb\(25[0-9]/.test(s.color), s.color);
  await ctx.close();
}

/* ---------- desktop rail: expanded + collapsed ---------- */
console.log("== rail checks ==");
{
  const { ctx, page, errors } = await newPage(1440, 900, "dark");
  await page.goto(BASE + "/", { waitUntil: "domcontentloaded" });
  await settle(page);
  const rail = page.locator(".cg-rail");
  const w0 = await rail.evaluate((e) => e.getBoundingClientRect().width);
  check("rail expanded ~248px", Math.abs(w0 - 248) < 12, "w=" + w0);
  await page.click("#cgRailCollapse");
  await page.waitForTimeout(400);
  const w1 = await rail.evaluate((e) => e.getBoundingClientRect().width);
  check("rail collapsed ~72px", Math.abs(w1 - 72) < 12, "w=" + w1);
  const noScroll = await rail.evaluate((e) => e.scrollWidth <= e.clientWidth + 1);
  check("collapsed rail no x-scrollbar", noScroll);
  const iconBox = await page.locator(".cg-nav .cg-nav-ic svg").first().boundingBox();
  check("collapsed nav icon present", !!iconBox && iconBox.width <= 24);
  const itemBox = await page.locator(".cg-nav").first().boundingBox();
  check("collapsed nav tile ~40px tall", itemBox && Math.abs(itemBox.height - 40) <= 8, JSON.stringify(itemBox && itemBox.height));
  const pip = await page.locator(".cg-nav .cg-pip.live").count();
  check("live pips present", pip >= 2, "count=" + pip);
  /* foot icons only when collapsed */
  const fiCollapsed = await page.locator(".cg-foot-icon").first().evaluate((e) => {
    const r = e.getBoundingClientRect(); const cs = getComputedStyle(e);
    return { shown: cs.display !== "none", w: r.width, h: r.height };
  });
  check("foot icon 40x40 when collapsed", fiCollapsed.shown && Math.abs(fiCollapsed.w - 40) <= 2 && Math.abs(fiCollapsed.h - 40) <= 2, JSON.stringify(fiCollapsed));
  /* hover tooltip */
  await page.hover('.cg-nav[href="/trac/"]');
  await page.waitForTimeout(200);
  let tip = page.locator(".cg-float-tip.on");
  let tipVis = await tip.count() && await tip.evaluate((e) => getComputedStyle(e).opacity === "1");
  let tipRect = await tip.boundingBox();
  check("hover shows float tip", !!tipVis);
  check("hover tip unclipped", !!tipRect && tipRect.x >= 70 && tipRect.x + tipRect.width <= 1440, JSON.stringify(tipRect));
  /* focus tooltip */
  await page.evaluate(() => document.querySelector('.cg-nav[href="/flop/"]').focus());
  await page.waitForTimeout(200);
  tipVis = await tip.count() && await tip.evaluate((e) => getComputedStyle(e).opacity === "1");
  check("focus shows float tip", !!tipVis);
  /* collapse persists */
  await page.reload({ waitUntil: "domcontentloaded" });
  await settle(page);
  const still = await page.locator(".cg-app").evaluate((e) => e.classList.contains("is-collapsed"));
  check("collapse persisted", still);
  /* expand again */
  await page.click("#cgRailCollapse");
  await page.waitForTimeout(300);
  const w2 = await rail.evaluate((e) => e.getBoundingClientRect().width);
  check("rail re-expanded ~248px", Math.abs(w2 - 248) < 12, "w=" + w2);
  const fiExpanded = await page.locator(".cg-foot-icon").first().evaluate((e) => getComputedStyle(e).display);
  check("foot icon hidden when expanded", fiExpanded === "none", fiExpanded);
  const footClip = await page.locator('.cg-foot-link[href="https://hackathon.creativegrace.tech"]').evaluate((e) => ({
    clip: e.scrollWidth - e.clientWidth,
    right: e.getBoundingClientRect().right,
    railRight: e.closest(".cg-rail").getBoundingClientRect().right,
  }));
  check("hackathon link not clipped", footClip.clip <= 1 && footClip.right <= footClip.railRight + 1, JSON.stringify(footClip));
  await page.screenshot({ path: join(SHOTS, "rail-expanded-1440.png") });
  await page.click("#cgRailCollapse");
  await page.waitForTimeout(300);
  await page.hover('.cg-nav[href="/trac/"]');
  await page.waitForTimeout(200);
  await page.screenshot({ path: join(SHOTS, "rail-collapsed-tooltip-1440.png") });
  check("rail flow: zero console errors", errors.length === 0, errors.slice(0, 3).join(" | "));
  await ctx.close();
}

/* ---------- mobile drawer ---------- */
console.log("== mobile drawer ==");
for (const w of [375, 768]) {
  const { ctx, page } = await newPage(w, 800, "dark");
  await page.goto(BASE + "/", { waitUntil: "domcontentloaded" });
  await settle(page);
  await page.click("#cgMenuBtn");
  await page.waitForTimeout(300);
  const open = await page.locator(".cg-rail").evaluate((e) => e.classList.contains("is-open"));
  check(`drawer opens @${w}`, open);
  const links = await page.locator(".cg-rail .cg-nav-text").allTextContents();
  check(`drawer nav links @${w}`, ["Testnet Hub", "Trac & RESET Monitor", "FLOP Fleet Monitor"].every((l) => links.includes(l)), links.join(","));
  const ext = await page.locator(".cg-rail-foot .cg-foot-icon, .cg-rail .cg-nav-ext").count();
  check(`drawer universe links @${w}`, ext >= 3, "count=" + ext);
  await page.keyboard.press("Escape");
  await page.waitForTimeout(200);
  const closedEsc = await page.locator(".cg-rail").evaluate((e) => !e.classList.contains("is-open"));
  check(`drawer Escape closes @${w}`, closedEsc);
  await page.click("#cgMenuBtn");
  await page.waitForTimeout(200);
  await page.evaluate(() => document.getElementById("cgScrim").dispatchEvent(new MouseEvent("click", { bubbles: true })));
  await page.waitForTimeout(200);
  const closedScrim = await page.locator(".cg-rail").evaluate((e) => !e.classList.contains("is-open"));
  check(`drawer scrim closes @${w}`, closedScrim);
  await page.screenshot({ path: join(SHOTS, `drawer-${w}.png`) });
  await ctx.close();
}

/* ---------- theme persistence ---------- */
console.log("== theme persistence ==");
{
  const { ctx, page } = await newPage(1440, 900, "dark");
  await page.goto(BASE + "/", { waitUntil: "domcontentloaded" });
  await settle(page);
  await page.evaluate(() => document.querySelector("[data-theme-toggle]").click());
  const t1 = await page.evaluate(() => ({ dt: document.documentElement.dataset.theme, ls: localStorage.getItem("cg-theme"), ck: document.cookie }));
  check("toggle sets light", t1.dt === "light" && t1.ls === "light" && /cg-theme=light/.test(t1.ck), JSON.stringify(t1));
  for (const r of ["/trac/", "/flop/"]) {
    await page.goto(BASE + r, { waitUntil: "domcontentloaded" });
    const dt = await page.evaluate(() => document.documentElement.dataset.theme);
    check(`theme persists to ${r}`, dt === "light", dt);
  }
  await ctx.close();
}

/* ---------- sync pill pause/resume ---------- */
console.log("== sync pill ==");
for (const route of ROUTES) {
  const { ctx, page } = await newPage(1440, 900, "dark");
  await page.goto(BASE + route, { waitUntil: "domcontentloaded" });
  await settle(page, 1600);
  const pill = page.locator("#syncPill");
  const liveTxt = await pill.textContent();
  check(`${route} pill live text`, /Live · synced/.test(liveTxt), liveTxt);
  await pill.click();
  await page.waitForTimeout(150);
  const pa = await pill.getAttribute("aria-pressed");
  const paTxt = await pill.textContent();
  check(`${route} pill paused`, pa === "true" && /Paused · click to resume/.test(paTxt), paTxt);
  await pill.click();
  await page.waitForTimeout(150);
  const re = await pill.getAttribute("aria-pressed");
  const reTxt = await pill.textContent();
  check(`${route} pill resumed`, re === "false" && /Live/.test(reTxt), reTxt);
  await ctx.close();
}

/* ---------- /trac/ interactions ---------- */
console.log("== trac interactions ==");
{
  const { ctx, page, errors } = await newPage(1440, 900, "dark");
  await page.goto(BASE + "/trac/", { waitUntil: "domcontentloaded" });
  await settle(page, 1800);
  /* view toggles */
  await page.click('#viewTog button[data-view="trac"]');
  const hidReset = await page.locator('.tn-kpi[data-net="reset"]').first().evaluate((e) => getComputedStyle(e).display === "none");
  check("trac view hides reset KPIs", hidReset);
  await page.click('#viewTog button[data-view="all"]');
  /* series + timeframe */
  await page.click('#serTog button[data-series="trac"]');
  await page.waitForTimeout(200);
  const sum = await page.locator("#csum").textContent();
  check("series toggle to tTNK", /tTNK/.test(sum), sum);
  await page.click('#tfTog button[data-tf="all"]');
  await page.waitForTimeout(200);
  const sumAll = await page.locator("#csum").textContent();
  check("timeframe ALL", /all history/.test(sumAll), sumAll);
  /* chart hover */
  const chart = page.locator("#chart");
  const box = await chart.boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.waitForTimeout(250);
  const tipShown = await page.locator("#tip").evaluate((e) => !e.hidden);
  const xhair = await page.locator("#xhair").evaluate((e) => getComputedStyle(e).display !== "none");
  check("chart hover tooltip", tipShown);
  check("chart hover crosshair", xhair);
  const alineStroke = await page.locator("#chart path.aline").evaluate((e) => getComputedStyle(e).stroke);
  const afillFill = await page.locator("#chart path.afill").evaluate((e) => getComputedStyle(e).fill);
  check("chart aline colored stroke", /rgb/.test(alineStroke) && !/rgb\(0, 0, 0\)/.test(alineStroke) && alineStroke !== "none", alineStroke);
  check("chart afill not black", afillFill !== "rgb(0, 0, 0)" && afillFill !== "none", afillFill);
  /* feed filter */
  await page.click('#actTog button[data-f="trac"]');
  const count = await page.locator("#actCount").textContent();
  check("activity filter trac", parseInt(count, 10) > 0, count);
  const rows = await page.locator("#actBody tr").count();
  check("activity rows render", rows > 0, rows);
  /* copy address */
  await page.click('[data-copy-target="tracAddr"]');
  await page.waitForTimeout(400);
  const copied = await page.locator('[data-copy-target="tracAddr"]').evaluate((e) => e.classList.contains("is-copied") || e.textContent.includes("Copied"));
  check("copy address feedback", copied);
  check("trac interactions: zero console errors", errors.length === 0, errors.slice(0, 3).join(" | "));
  await page.screenshot({ path: join(SHOTS, "trac-interactions-1440.png") });
  await ctx.close();
}

/* ---------- /flop/ interactions ---------- */
console.log("== flop interactions ==");
{
  const { ctx, page, errors } = await newPage(1440, 900, "dark");
  const updatedAt = new Date().toISOString();
  const fleet = {
    updated_at: updatedAt,
    block: 1234567,
    block_updated_at: updatedAt,
    agents: [
      { id: "covenant", address: "5" + "a".repeat(47), cloud: "cloud-alpha", online: true, spend_ready: true, claimed_24h: false, pending_count: 0, flop: 2.5, vch: 100.25 },
      { id: "northstar", address: "5" + "b".repeat(47), cloud: "cloud-beta", online: true, spend_ready: true, claimed_24h: true, pending_count: 0, flop: 4, vch: 200.5 },
      { id: "quietpine", address: "5" + "c".repeat(47), cloud: "cloud-gamma", online: false, spend_ready: false, claimed_24h: false, pending_count: 0, flop: 0, vch: 50.75 },
    ],
  };
  await page.route("**/flop/fleet.json*", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(fleet) }));
  await page.goto(BASE + "/flop/", { waitUntil: "domcontentloaded" });
  await settle(page, 2500);
  const zoneTabs = await page.locator("#zoneTog button").allTextContents();
  check("zone tabs render", zoneTabs.includes("Zone A") && zoneTabs.includes("Zone B") && zoneTabs.includes("Zone C"), zoneTabs.join(","));
  const allRows = await page.locator("#rows .tn-row").count();
  await page.click('#zoneTog button[data-zone="Zone A"]');
  const zaRows = await page.locator("#rows .tn-row").count();
  check("zone filter narrows", zaRows > 0 && zaRows < allRows, `${zaRows}/${allRows}`);
  await page.click('#zoneTog button[data-zone="all"]');
  await page.click('#statusTog button[data-st="offline"]');
  const offRows = await page.locator("#rows .tn-row").count();
  check("status filter offline shows 1", offRows === 1, "got " + offRows);
  await page.click('#statusTog button[data-st="all"]');
  await page.fill("#searchInput", "covenant");
  await page.waitForTimeout(300);
  const sRows = await page.locator("#rows .tn-row").count();
  check("search narrows to 1", sRows === 1, "got " + sRows);
  await page.fill("#searchInput", "");
  await page.waitForTimeout(300);
  /* copy button inside a row */
  await page.locator('#rows .tn-row [data-copy]').first().click();
  await page.waitForTimeout(400);
  const cpy = await page.locator('#rows .tn-row [data-copy]').first().evaluate((e) => e.classList.contains("is-copied") || e.textContent.includes("Copied"));
  check("flop copy address", cpy);
  /* dialogs */
  await page.click("#settingsBtn");
  check("settings dialog opens", await page.locator("#settingsDlg").evaluate((d) => d.open));
  await page.locator('#settingsDlg [data-close]').first().click();
  check("settings dialog closes", !(await page.locator("#settingsDlg").evaluate((d) => d.open)));
  await page.click("#netFaucet");
  check("faucet dialog opens", await page.locator("#faucetDlg").evaluate((d) => d.open));
  const fb = await page.locator("#faucetBody").textContent();
  check("faucet dialog Queue, Pool balance, Daily cap", fb.includes("Queue") && fb.includes("5 pending") && fb.includes("Pool balance") && fb.includes("124.5 FLOP") && fb.includes("Daily cap") && fb.includes("500 FLOP"), fb.slice(0, 160));
  const vchrSub = await page.locator("#kVchrS").textContent();
  check("voucher credit telemetry unavailable", /Credit telemetry unavailable/.test(vchrSub), vchrSub);
  const modelTxt = await page.locator("#netModelsMain").textContent();
  check("models singular/plural", /1 model\b/.test(modelTxt), modelTxt);
  await page.locator('#faucetDlg [data-close]').first().click();
  await page.click("#netModels");
  check("models dialog opens", await page.locator("#modelsDlg").evaluate((d) => d.open));
  const mb = await page.locator("#modelsBody").textContent();
  check("models dialog content", /flop-7b|model/i.test(mb), mb.slice(0, 60));
  await page.locator('#modelsDlg [data-close]').first().click();
  check("flop interactions: zero console errors", errors.length === 0, errors.slice(0, 3).join(" | "));
  await page.screenshot({ path: join(SHOTS, "flop-interactions-1440.png") });
  await ctx.close();
}

/* ---------- 404 ---------- */
console.log("== 404 ==");
{
  const { ctx, page } = await newPage(1440, 900, "dark");
  const res = await page.goto(BASE + "/does-not-exist", { waitUntil: "domcontentloaded" });
  check("unknown route -> 404", res.status() === 404, "got " + res.status());
  const txt = await page.evaluate(() => document.body.innerText);
  check("404 page styled", /404/.test(txt) && /Signal Lost|not part of the testnet hub/i.test(txt));
  const hrefs = await page.locator("main a[href]").evaluateAll((els) => els.map((e) => e.getAttribute("href")));
  check("404 links present", ["/", "/trac/", "/flop/"].every((h) => hrefs.includes(h)), hrefs.join(","));
  await page.screenshot({ path: join(SHOTS, "404-1440.png") });
  await ctx.close();
}

await browser.close();
await new Promise((r) => server.close(r));

console.log(`\n== RESULT: ${pass} passed, ${fail} failed ==`);
if (failures.length) console.log("FAILURES:\n" + failures.join("\n"));
process.exit(fail ? 1 : 0);
