/**
 * One-off: capture the 5 UI-v5 screenshots for lead review against a LOCAL
 * server backed by a seeded throwaway SQLite DB (no live/VPS access).
 *   01-public-desktop.png  (1280x800)
 *   02-public-mobile.png   (390x844, fullPage)
 *   03-login-mobile.png    (390x844)
 *   04-admin-desktop.png   (1280x800, fullPage)
 *   05-admin-mobile.png    (390x844, fullPage)
 * Also asserts documentElement.scrollWidth <= innerWidth on every page+viewport.
 */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AddressInfo } from "node:net";
import bcrypt from "bcryptjs";
import { chromium, type Page } from "playwright";
import { DelphiDb } from "../src/db/sqlite.js";
import { createUiServer } from "../src/web/server.js";
import type { Config } from "../src/config/env.js";

const DIR = dirname(fileURLToPath(import.meta.url));
const ROOT = join(DIR, "..");
const OUT = join(ROOT, "data", "ui-v5");
mkdirSync(OUT, { recursive: true });
const THROWAWAY_PW = "shot-ui-v5-throwaway";

function cfg(dataDir: string): Config {
  return {
    delphiApiUrl: "https://delphi.test",
    delphiWallet: "0xdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef",
    competitionSiteUrl: "https://competition.delphi.test",
    geminiModel: "g",
    groqModel: "g",
    deepseekModel: "d",
    subqMode: "primary",
    subqModel: "subq-savant-latest",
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
    concordiumAgentUri: "https://hackathon.creativegrace.tech/.well-known/agent-card.json",
    concordiumX402PriceMicroCcd: "100000",
    concordiumWalletProxyUrl: "https://wallet-proxy.test",
  };
}

const tmp = mkdtempSync(join(tmpdir(), "cg-ui5-"));
const db = new DelphiDb(join(tmp, "seed.sqlite"));
const now = Date.now();
const iso = (ms: number) => new Date(ms).toISOString();

// ---- markets ----
const mkts = [
  {
    address: "0xmkt1",
    question:
      "Will the Swiss parliament pass the 2026 climate adaptation funding bill before the winter recess?",
    category: "local_language" as const,
    odds: { yes: 0.42, no: 0.58 },
  },
  {
    address: "0xmkt2",
    question: "Will NOAA report a G2+ geomagnetic storm watch for Dec 2025?",
    category: "weather" as const,
    odds: { yes: 0.31, no: 0.69 },
  },
  {
    address: "0xmkt3",
    question:
      "Will the ECB publish the digital euro progress report by mid-December?",
    category: "release_snipe" as const,
    odds: { yes: 0.64, no: 0.36 },
  },
  {
    address: "0xmkt4",
    question: "Will Estonia's Riigikogu confirm the new chief justice?",
    category: "local_language" as const,
    odds: { yes: 0.55, no: 0.45 },
  },
];
for (const m of mkts) {
  db.upsertMarket({
    address: m.address,
    question: m.question,
    category: m.category,
    status: "open",
    evidenceOpen: true,
    evidenceCutoffAt: iso(now + 2.5 * 86400e3),
    closesAt: iso(now + 4 * 86400e3),
    listedAt: iso(now - 3 * 86400e3),
    odds: m.odds,
    pots: { judgement: "15000000", settlement: "15000000" },
    potsRemaining: { judgement: "12400000", settlement: "15000000" },
    dataSources: ["https://example.gov/feed"],
    resolutionCriteria: "",
    delphiUrl: "",
  });
  db.touchLastResearched(m.address);
}

// ---- watched sources (incl. RSS + alternates) ----
const srcs = [
  ["0xmkt1", "https://www.parlament.ch/en", "page"],
  ["0xmkt1", "https://www.parlament.ch/rss/en/news", "rss"],
  ["0xmkt1", "https://www.swissinfo.ch/eng", "page"],
  ["0xmkt2", "https://services.swpc.noaa.gov/json/planetary_k_index_1m.json", "json"],
  ["0xmkt2", "https://www.swpc.noaa.gov/products/alerts-watches-and-warnings", "page"],
  ["0xmkt3", "https://www.ecb.europa.eu/press/pr/date/rss.en.html", "rss"],
  ["0xmkt3", "https://www.ecb.europa.eu/pub/html/index.en.html", "page"],
  ["0xmkt4", "https://www.riigikogu.ee/en/", "page"],
  ["0xmkt4", "https://news.err.ee/rss", "rss"],
  ["0xmkt1", "https://www.nzz.ch/schweiz", "page"],
  ["0xmkt2", "https://www.weather.gov/okx/centralparkhistorical", "page"],
  ["0xmkt3", "https://www.bbc.co.uk/news/business", "page"],
] as const;
for (const [m, u, k] of srcs) {
  db.upsertWatchedSource({
    marketAddress: m,
    url: u,
    kind: k,
    alternateUrls: [`${u.replace(/\/$/, "")}/alt`],
  });
}

// ---- api_usage: SubQ primary writer + supporting providers ----
for (let i = 0; i < 180; i++) {
  db.recordApiUsage("subq", {
    tokensInput: 4200,
    tokensOutput: 2300,
    meta: i % 3 === 0 ? "query-plan" : i % 3 === 1 ? "extract" : "note-writer",
  });
}
for (let i = 0; i < 18; i++) db.recordApiUsage("subq_search", { meta: "web" });
for (let i = 0; i < 8; i++)
  db.recordApiUsage("gemini_lite", { tokensInput: 900, tokensOutput: 120, meta: "consolidated_check" });
db.recordApiUsage("groq", { tokensInput: 4100, tokensOutput: 900, meta: "note-writer:qwen/qwen3.8-27b" });
for (let i = 0; i < 4; i++) db.recordApiUsage("deepseek", { tokensInput: 2000, tokensOutput: 400, costUsd: 0.31, meta: "check" });
for (let i = 0; i < 640; i++) db.recordApiUsage("searxng", { meta: i % 12 === 0 ? "err:timeout" : "ok:6" });
db.recordApiUsage("serper", { meta: "burst" });
db.recordApiUsage("tavily", { meta: "burst" });

// ---- submissions (Learn table + strikes + public verdicts) ----
const subs: {
  m: string; dir: "yes" | "no"; verdict: string; bounty: number;
  st?: string; lang?: string; vs?: string; zp?: string;
}[] = [
  { m: "0xmkt1", dir: "yes", verdict: "accepted", bounty: 1.85, st: "official_api", lang: "de", vs: "confirming" },
  { m: "0xmkt3", dir: "yes", verdict: "accepted", bounty: 0.95, st: "official_rss", lang: "en", vs: "confirming" },
  { m: "0xmkt2", dir: "no", verdict: "accepted", bounty: 0, st: "official_api", lang: "en", vs: "contrarian", zp: "below_minimum" },
  { m: "0xmkt1", dir: "yes", verdict: "duplicate", bounty: 0, st: "web_search", lang: "fr", vs: "confirming" },
  { m: "0xmkt4", dir: "yes", verdict: "rejected", bounty: 0, st: "web_search", lang: "et", vs: "contrarian" },
  { m: "0xmkt2", dir: "yes", verdict: "accepted", bounty: 0.4, st: "official_api", lang: "en", vs: "confirming" },
];
subs.forEach((s, i) => {
  const id = `d-shot-${i}`;
  db.recordSubmission({
    delphiId: id,
    marketAddress: s.m,
    direction: s.dir,
    status: "submitted",
    sourceType: s.st,
    sourceLanguage: s.lang,
    directionVsOdds: s.vs,
    note: "Private evidence note — never public",
  });
  db.updateSubmissionByDelphiId(id, {
    status: "judged",
    verdict: s.verdict,
    bountyAmount: String(Math.round(s.bounty * 1e6)),
    zeroPayReason: s.zp,
    judged: true,
  });
});
// pending (non-judged) submission
db.recordSubmission({
  delphiId: "d-shot-pending",
  marketAddress: "0xmkt3",
  direction: "yes",
  status: "submitted",
  sourceType: "official_rss",
  sourceLanguage: "en",
});

// ---- candidates: queued + blocked ----
const qid = db.insertCandidate({
  marketAddress: "0xmkt1",
  direction: "yes",
  sourceUrl: "https://www.parlament.ch/en/abstimmung",
  sourceTitle: "Parliament vote record",
  note: "Private note",
  status: "queued_ready",
  queuePriority: 48210,
  queueFlag: "sniper",
});
const qid2 = db.insertCandidate({
  marketAddress: "0xmkt3",
  direction: "yes",
  sourceUrl: "https://www.ecb.europa.eu/press/pr",
  status: "queued_ready",
  queuePriority: 11040,
  queueFlag: "normal",
});
void qid;
void qid2;
const blocks = [
  ["0xmkt2", "https://aviationweather.gov/data", "publishedAfterMarketOpened"],
  ["0xmkt1", "https://www.parlament.ch/de", "isOfficialPrimarySource"],
  ["0xmkt4", "https://news.err.ee/k/admin", "matchesTargetStatPeriod"],
] as const;
for (const [m, u, br] of blocks) {
  db.insertCandidate({
    marketAddress: m,
    direction: "yes",
    sourceUrl: u,
    status: "rejected_factcheck",
    blockReason: br,
  });
}

// ---- release calendar ----
db.upsertReleaseEntry({
  marketAddress: "0xmkt3",
  eventType: "press_release",
  scheduledUtc: iso(now + 6 * 3600e3),
  officialUrl: "https://www.ecb.europa.eu/press/pr/rss.en.html",
  description: "ECB digital euro progress report publication window",
  windowEndUtc: iso(now + 8 * 3600e3),
  cutoffUtc: iso(now + 30 * 3600e3),
  snipeMode: "release",
});
db.upsertReleaseEntry({
  marketAddress: "0xmkt1",
  eventType: "vote",
  scheduledUtc: iso(now + 26 * 3600e3),
  officialUrl: "https://www.parlament.ch/en",
  description: "Swiss parliament final vote on climate bill",
  cutoffUtc: iso(now + 50 * 3600e3),
  snipeMode: "pre_event",
});

// ---- leaderboard snapshots (rank chart) ----
for (let i = 10; i >= 0; i--) {
  db.saveLeaderboardSnapshot({
    capturedAt: iso(now - i * 3600e3),
    ourRank: 780 - i * 3,
    ourConfirmedValue: "3200000",
    ourJudgementBounties: "3200000",
    ourSettlementBounties: "0",
    top: [],
  });
}

// ---- bot_state ops keys ----
db.setState("standing_tier", "standard");
db.setState("last_submitted_at", iso(now - 40 * 60e3));
db.setState("last_submit_latency_ms", "25992");
db.setState("avg_change_to_submit_ms", "183000");
db.setState("last_calendar_rebuild_at", iso(now - 25 * 60e3));
db.setState(
  "watcher_stats_json",
  JSON.stringify({
    blockedHosts: [
      "aviationweather.gov", "www.riigikogu.ee", "www.ibge.gov.br",
      "www.legifrance.gouv.fr", "www.usda.gov", "www.japantimes.co.jp",
      "www.pib.gov.in", "en.wikipedia.org", "www.timesofisrael.com",
      "www.toronto.ca", "www.mutualart.com", "securitycouncilreport.org",
      "www.liquipedia.net", "err.ee", "www.buses.co.uk",
    ],
    disabledFeatures: [],
  }),
);
db.close();

// ---- serve + screenshot ----
const db2 = new DelphiDb(join(tmp, "seed.sqlite"));
const server = createUiServer({ cfg: cfg(tmp), db: db2, port: 0, host: "127.0.0.1" });
await new Promise<void>((r) => server.once("listening", r));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

const browser = await chromium.launch();
const overflowChecks: { page: string; vp: string; ok: boolean; sw: number; iw: number }[] = [];
async function checkNoOverflow(page: Page, tag: string, vp: string) {
  const { sw, iw } = await page.evaluate(() => ({
    sw: document.documentElement.scrollWidth,
    iw: window.innerWidth,
  }));
  overflowChecks.push({ page: tag, vp, ok: sw <= iw, sw, iw });
}

async function shot(
  tag: string,
  file: string,
  vp: { width: number; height: number },
  path: string,
  opts: { fullPage?: boolean; mobile?: boolean; authed?: boolean } = {},
) {
  const ctx = await browser.newContext({
    viewport: vp,
    isMobile: opts.mobile ?? false,
    deviceScaleFactor: opts.mobile ? 2 : 1,
  });
  const page = await ctx.newPage();
  if (opts.authed) {
    const res = await page.request.post(`${base}/api/delphi/login`, {
      data: { password: THROWAWAY_PW },
    });
    if (res.status() !== 200) throw new Error(`login failed: ${res.status()}`);
  }
  await page.goto(`${base}${path}`, { waitUntil: "networkidle" });
  await page.waitForTimeout(1000);
  await checkNoOverflow(page, tag, `${vp.width}x${vp.height}`);
  await page.screenshot({ path: join(OUT, file), fullPage: opts.fullPage ?? false });
  await ctx.close();
  console.log(`wrote ${file}`);
}

await shot("public", "01-public-desktop.png", { width: 1280, height: 800 }, "/delphi", { fullPage: true });
await shot("public", "02-public-mobile.png", { width: 390, height: 844 }, "/delphi", { fullPage: true, mobile: true });
await shot("login", "03-login-mobile.png", { width: 390, height: 844 }, "/delphi/login", { mobile: true });
await shot("admin", "04-admin-desktop.png", { width: 1280, height: 800 }, "/delphi/admin", { fullPage: true, authed: true });
await shot("admin", "05-admin-mobile.png", { width: 390, height: 844 }, "/delphi/admin", { fullPage: true, authed: true, mobile: true });
// extra top-fold admin mobile for quick review
await shot("admin-fold", "05b-admin-mobile-fold.png", { width: 390, height: 844 }, "/delphi/admin", { authed: true, mobile: true });

await browser.close();
server.close();
db2.close();

console.log("\n=== overflow checks (scrollWidth <= innerWidth) ===");
let bad = 0;
for (const c of overflowChecks) {
  console.log(`${c.ok ? "PASS" : "FAIL"} ${c.page} @${c.vp}  scrollWidth=${c.sw} innerWidth=${c.iw}`);
  if (!c.ok) bad++;
}
rmSync(tmp, { recursive: true, force: true });
if (bad) {
  console.log(`\n${bad} OVERFLOW FAILURE(S)`);
  process.exit(1);
}
console.log("\nall pages: zero horizontal overflow");
