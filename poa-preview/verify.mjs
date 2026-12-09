/* PoA Fleet Console local preview verification (Playwright). */
import { mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const require = createRequire("/Users/danielgrace/Documents/Software Engineering/Paseo Agents Meetup/package.json");
const { chromium } = require("playwright");
const BASE = process.env.POA_BASE || "http://127.0.0.1:4388";
const SHOTS = process.env.POA_SHOTS || "/tmp/cg-poa-preview";
mkdirSync(SHOTS, { recursive: true });

let pass = 0, fail = 0;
const failures = [];
function check(name, cond, extra) {
  if (cond) { pass++; console.log("  PASS " + name); }
  else { fail++; failures.push(name + (extra ? " :: " + extra : "")); console.log("  FAIL " + name + (extra ? " :: " + extra : "")); }
}

const browser = await chromium.launch();
async function newPage(vw, vh, theme) {
  const ctx = await browser.newContext({ viewport: { width: vw, height: vh }, colorScheme: theme });
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push("pageerror: " + e.message));
  page.on("console", (m) => { if (m.type() === "error") errors.push("console: " + m.text()); });
  if (theme === "light") await page.addInitScript(() => { try { localStorage.setItem("cg-theme", "light"); } catch (e) {} });
  return { ctx, page, errors };
}
const settle = (page, ms = 1400) => page.waitForTimeout(ms);
const PROVIDERS = ["Contabo", "Oracle", "Azure", "AWS"];
const VIEWS = ["/", "/cluster-a", "/cluster-b", "/cluster-c", "/epochs", "/competitors", "/jury", "/nfts", "/tokens"];

/* ---------- viewport x theme matrix on / ---------- */
console.log("== matrix: / ==");
for (const w of [375, 768, 1440, 1728]) {
  for (const theme of ["dark", "light"]) {
    const { ctx, page, errors } = await newPage(w, 900, theme);
    await page.goto(BASE + "/", { waitUntil: "domcontentloaded" });
    await settle(page, 2500);
    const over = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    check(`/ @${w} ${theme}: no console errors`, errors.length === 0, errors.slice(0, 3).join(" | "));
    check(`/ @${w} ${theme}: no h-overflow`, over <= 1, "over " + over);
    await page.screenshot({ path: join(SHOTS, `overview-${w}-${theme}.png`) });
    await ctx.close();
  }
}

/* ---------- all views: desktop dark ---------- */
console.log("== views ==");
{
  const { ctx, page, errors } = await newPage(1440, 900, "dark");
  for (const v of VIEWS) {
    await page.goto(BASE + v, { waitUntil: "domcontentloaded" });
    await settle(page, 1800);
    const over = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    check(`${v}: no console errors`, errors.length === 0, errors.slice(0, 3).join(" | "));
    errors.length = 0;
    check(`${v}: no h-overflow`, over <= 1, "over " + over);
    const txt = await page.evaluate(() => document.body.innerText);
    check(`${v}: no em dash`, !txt.includes("—"));
    for (const p of PROVIDERS) check(`${v}: DOM no ${p}`, !txt.includes(p));
  }
  for (const [v, f] of [["/cluster-a", "cluster-a-1440-dark.png"], ["/epochs", "epochs-1440-dark.png"], ["/nfts", "nfts-1440-dark.png"]]) {
    await page.goto(BASE + v, { waitUntil: "domcontentloaded" });
    await settle(page, 1200);
    await page.screenshot({ path: join(SHOTS, f) });
  }
  await ctx.close();
}

/* ---------- rail ---------- */
console.log("== rail ==");
{
  const { ctx, page } = await newPage(1440, 900, "dark");
  await page.goto(BASE + "/", { waitUntil: "domcontentloaded" });
  await settle(page, 2200);
  const rail = page.locator(".cg-rail");
  const w0 = await rail.evaluate((e) => e.getBoundingClientRect().width);
  check("rail expanded ~248px", Math.abs(w0 - 248) < 14, "w=" + w0);
  const links = await page.locator(".cg-rail .cg-nav-text").allTextContents();
  for (const l of ["Overview", "Cluster A", "Cluster B", "Cluster C", "Epochs & Forecasts", "Competitors", "Jury & AI", "NFTs", "Tokens"]) {
    check(`rail nav has ${l}`, links.includes(l), links.join(","));
  }
  const fiExp = await page.locator(".cg-foot-icon").first().evaluate((e) => getComputedStyle(e).display);
  check("foot icons hidden expanded", fiExp === "none", fiExp);
  const cc = await page.locator("#cnt-cluster-c").textContent();
  check("cluster-c count populated", /\d/.test(cc), cc);
  const clip = await page.locator('.cg-foot-link[href="https://hackathon.creativegrace.tech"]').evaluate((e) => e.scrollWidth - e.clientWidth);
  check("hackathon link unclipped", clip <= 1, "clip " + clip);
  /* collapse */
  await page.click("#cgRailCollapse");
  await page.waitForTimeout(350);
  const w1 = await rail.evaluate((e) => e.getBoundingClientRect().width);
  check("rail collapsed ~72px", Math.abs(w1 - 72) < 14, "w=" + w1);
  const noX = await rail.evaluate((e) => e.scrollWidth <= e.clientWidth + 1);
  check("collapsed rail no x-scroll", noX);
  const fi = await page.locator(".cg-foot-icon").first().boundingBox();
  check("foot icon 40x40 collapsed", fi && Math.abs(fi.width - 40) <= 2 && Math.abs(fi.height - 40) <= 2, JSON.stringify(fi));
  const pip = await page.locator(".cg-nav .cg-pip.live").count();
  check("overview live pip", pip >= 1);
  await page.hover('.cg-nav[href="/epochs"]');
  await page.waitForTimeout(200);
  const tip = page.locator(".cg-float-tip.on");
  const tipVis = await tip.count() && (await tip.evaluate((e) => getComputedStyle(e).opacity === "1"));
  const tipRect = await tip.boundingBox();
  check("hover float tip", !!tipVis);
  check("tip unclipped", !!tipRect && tipRect.x >= 70 && tipRect.x + tipRect.width <= 1440, JSON.stringify(tipRect));
  await page.evaluate(() => document.querySelector('.cg-nav[href="/jury"]').focus());
  await page.waitForTimeout(200);
  check("focus float tip", await tip.count() && (await tip.evaluate((e) => getComputedStyle(e).opacity === "1")));
  await page.screenshot({ path: join(SHOTS, "rail-collapsed-tooltip-1440.png") });
  /* persist + expand */
  await page.reload({ waitUntil: "domcontentloaded" });
  await settle(page);
  check("collapse persisted", await page.locator(".cg-app").evaluate((e) => e.classList.contains("is-collapsed")));
  await page.click("#cgRailCollapse");
  await page.waitForTimeout(300);
  check("rail re-expanded", Math.abs((await rail.evaluate((e) => e.getBoundingClientRect().width)) - 248) < 14);
  await ctx.close();
}

/* ---------- mobile drawer ---------- */
console.log("== drawer ==");
for (const w of [375, 768]) {
  const { ctx, page } = await newPage(w, 800, "dark");
  await page.goto(BASE + "/", { waitUntil: "domcontentloaded" });
  await settle(page, 1800);
  await page.click("#cgMenuBtn");
  await page.waitForTimeout(300);
  check(`drawer opens @${w}`, await rail2(page));
  const links = await page.locator(".cg-rail .cg-nav-text").allTextContents();
  check(`drawer links @${w}`, ["Overview", "Cluster A", "Cluster B", "Cluster C", "Tokens"].every((l) => links.includes(l)));
  const ext = await page.locator(".cg-rail-foot .cg-foot-link, .cg-rail-foot .cg-foot-icon").count();
  check(`drawer universe @${w}`, ext >= 3, "n=" + ext);
  await page.keyboard.press("Escape");
  await page.waitForTimeout(200);
  check(`drawer Escape @${w}`, !(await rail2(page)));
  await ctx.close();
}
async function rail2(page) { return page.locator(".cg-rail").evaluate((e) => e.classList.contains("is-open")); }

/* ---------- theme persistence ---------- */
console.log("== theme ==");
{
  const { ctx, page } = await newPage(1440, 900, "dark");
  await page.goto(BASE + "/", { waitUntil: "domcontentloaded" });
  await settle(page, 1500);
  await page.evaluate(() => window.__cgSetTheme("light"));
  const t1 = await page.evaluate(() => ({ dt: document.documentElement.dataset.theme, ls: localStorage.getItem("cg-theme"), ck: document.cookie }));
  check("setTheme light", t1.dt === "light" && t1.ls === "light" && /cg-theme=light/.test(t1.ck), JSON.stringify(t1));
  await page.reload({ waitUntil: "domcontentloaded" });
  await settle(page);
  check("theme persists reload", (await page.evaluate(() => document.documentElement.dataset.theme)) === "light");
  await ctx.close();
}

/* ---------- sync pill + unit switcher + drawer + dialog ---------- */
console.log("== interactions ==");
{
  const { ctx, page, errors } = await newPage(1440, 900, "dark");
  await page.goto(BASE + "/", { waitUntil: "domcontentloaded" });
  await settle(page, 2600);
  const pill = page.locator("#syncPill");
  const t0 = await pill.textContent();
  check("pill live text", /Live · synced/.test(t0), t0);
  await pill.click();
  await page.waitForTimeout(150);
  check("pill paused", (await pill.getAttribute("aria-pressed")) === "true" && /Paused/.test(await pill.textContent()));
  await pill.click();
  await page.waitForTimeout(150);
  check("pill resumed", (await pill.getAttribute("aria-pressed")) === "false" && /Live/.test(await pill.textContent()));
  /* unit switcher */
  await page.click('.unit-btn[data-unit="ask"]');
  const ask = await page.locator('.unit-btn[data-unit="ask"]').getAttribute("aria-pressed");
  check("unit switch USD Ask", ask === "true");
  const vm = await page.locator(".view-pane:not([hidden])").textContent();
  check("unit labels render", /\$|USD|POA/.test(vm));
  await page.click('.unit-btn[data-unit="poa"]');
  /* agent detail drawer: click first roster row if present */
  await page.goto(BASE + "/cluster-a", { waitUntil: "domcontentloaded" });
  await settle(page, 2200);
  const rowBtn = page.locator("#view-pod tbody tr, #view-pod [data-bot], #view-pod .roster-row, #view-pod tr[data-id]").first();
  const hasRow = await rowBtn.count();
  if (hasRow) {
    await rowBtn.click();
    await page.waitForTimeout(400);
    const dlgOpen = await page.locator("#agent-dialog").evaluate((d) => d.open);
    check("agent drawer opens", dlgOpen === true);
    await page.screenshot({ path: join(SHOTS, "agent-drawer-1440-dark.png") });
    await page.keyboard.press("Escape");
    await page.waitForTimeout(200);
    check("agent drawer closes", !(await page.locator("#agent-dialog").evaluate((d) => d.open)));
  } else {
    check("agent drawer opens (row present)", false, "no roster row found to click");
  }
  /* source details dialog */
  await page.click("#btn-source-details");
  await page.waitForTimeout(300);
  check("source dialog opens", await page.locator("#source-popover").evaluate((d) => d.open));
  await page.click("#btn-close-source");
  await page.waitForTimeout(200);
  check("source dialog closes", !(await page.locator("#source-popover").evaluate((d) => d.open)));
  check("interactions: no console errors", errors.length === 0, errors.slice(0, 3).join(" | "));
  await ctx.close();
}

await browser.close();
console.log(`\n== RESULT: ${pass} passed, ${fail} failed ==`);
if (failures.length) console.log("FAILURES:\n" + failures.join("\n"));
process.exit(fail ? 1 : 0);
