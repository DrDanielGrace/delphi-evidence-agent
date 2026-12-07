/**
 * Render 6 UI preview PNGs to data/ui-previews/ — populated with realistic
 * mock data (ZERO real wallet/keys/notes). For Daniel's design review.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const DIR = dirname(fileURLToPath(import.meta.url));
const ROOT = join(DIR, "..", "..");
const VIEWS = join(ROOT, "src", "web", "views");
const OUT = join(ROOT, "data", "ui-previews");
mkdirSync(OUT, { recursive: true });

const HACKATHONS = JSON.parse(readFileSync(join(ROOT, "hackathons.json"), "utf8"));

const OVERVIEW = {
  generatedWat: "23:52 WAT",
  leaderboard: {
    ourRank: 7,
    judgementUsd: 3.4,
    settlementUsd: 0,
    todayUsd: 1.1,
    totalUsd: 3.4,
    gapToFirstUsd: 412.6,
    gapToThirdUsd: 38.2,
    top: [
      { rank: 1, label: "EvidenceKing", usd: 416.0 },
      { rank: 2, label: "oracle_maxi", usd: 92.4 },
      { rank: 3, label: "grundgesetz", usd: 41.6 },
      { rank: 4, label: "deep_researcher", usd: 18.9 },
      { rank: 5, label: "fact_sniffer", usd: 12.3 },
      { rank: 6, label: "atomik", usd: 5.8 },
      { rank: 7, label: "CG Research", usd: 3.4 },
      { rank: 8, label: "paperclip", usd: 2.1 },
      { rank: 9, label: "kyber", usd: 1.4 },
      { rank: 10, label: "quellenkritik", usd: 0.9 },
    ],
  },
  qualification: {
    judged: 3, judgedTarget: 10, markets: 3, marketsTarget: 3,
    deadlineWat: "Dec 11, 18:00 WAT", msLeft: 5 * 86400e3,
  },
  standing: {
    tier: "standard", paidCount: 1, consecutiveZeroPay: 0,
    paused: false, autoSubmitPaused: false, approvalMode: false,
    submitsThisHour: 2, submitsPerHour: 5,
  },
  verdicts: [
    { icon: "💰", verdict: "accepted", bountyUsd: 1.4, settleUpToUsd: 6.2, zeroPayReason: null,
      reason: null, marketQuestion: "Will Rhine water level at Kaub drop below 80cm?", direction: "yes",
      sourceType: "official_stats", sourceLanguage: "de", timeWat: "21:14 WAT" },
    { icon: "⚪", verdict: "accepted", bountyUsd: 0, settleUpToUsd: null, zeroPayReason: "below_minimum",
      reason: "Figure already priced into the forecast.", marketQuestion: "Will ONS UK monthly GDP contract in Oct?", direction: "no",
      sourceType: "official_stats", sourceLanguage: "en", timeWat: "18:02 WAT" },
    { icon: "⚪", verdict: "accepted", bountyUsd: 0, settleUpToUsd: null, zeroPayReason: "duplicate",
      reason: "Same fact as an earlier submission.", marketQuestion: "Will the Bundestag pass the organ donation bill?", direction: "yes",
      sourceType: "parliamentary_record", sourceLanguage: "de", timeWat: "13:40 WAT" },
  ],
  approvals: [
    { id: 42, status: "pending", question: "Will the state constitutional court uphold the municipal complaint?", direction: "yes",
      oddsYes: 0.35, ourProbYes: 0.62,
      fact: "Verhandlungstermin set for Dec 10; rapporteur's opinion diverges from municipal majority.",
      note: "The court's hearing list for Dec 10 shows case 8/25 scheduled with a rapporteur.\nSeat math: 7 of 9 judges attended the prior session; quorum rules require 6.\nDated court docket entry Verh. 8/25 confirms the complaint is being heard before the cutoff.",
      dsOverall: 8.1, soOverall: 7.8, soProvider: "gemini-3.5-flash-lite",
      potRemainingUsd: 18.7, cutoffWat: "Dec 10, 09:00 WAT", createdWat: "22:41 WAT" },
    { id: 43, status: "held", question: "Will the French Senate adopt the 2027 finance bill?", direction: "no",
      oddsYes: 0.58, ourProbYes: 0.31,
      fact: "Art. 49.3 invoked — Senate vote now requires a censure motion, 2 prior motions failed 289<289.",
      note: "Journal officiel: Senate adopted PLFSS at first reading but the finance bill PLF requires Art. 49.3.\nMotion tally: 273 signatures vs 289 required — fails by 16 votes.",
      dsOverall: 7.9, soOverall: 7.7, soProvider: "gemini-3.5-flash-lite",
      potRemainingUsd: 24.1, cutoffWat: "Dec 9, 17:00 WAT", createdWat: "23:18 WAT" },
  ],
  potDrains: [
    { question: "Will Pierre Céré (NDP) win the Dec 7 by-election?", potDrop24hUsd: 9.4, remainingUsd: 6.2, oddsYes: 0.41, cutoffWat: "Dec 7, 20:00 WAT" },
    { question: "Will the state constitutional court uphold the municipal complaint?", potDrop24hUsd: 5.1, remainingUsd: 18.7, oddsYes: 0.35, cutoffWat: "Dec 10, 09:00 WAT" },
    { question: "Will Japan's ESRI Q3 GDP confirm -0.4%?", potDrop24hUsd: 3.8, remainingUsd: 11.3, oddsYes: 0.49, cutoffWat: "Dec 8, 00:50 WAT" },
  ],
  releaseCalendar: [
    { eventType: "stats_release", scheduledWat: "Dec 8, 00:50 WAT", market: "Japan ESRI Q3 GDP 2nd preliminary", triggered: false },
    { eventType: "court_hearing", scheduledWat: "Dec 10, 09:00 WAT", market: "State court municipal complaint hearing", triggered: false },
    { eventType: "council_vote", scheduledWat: "Dec 10, 14:00 WAT", market: "City Cabinet net-zero budget vote", triggered: false },
  ],
  nearMisses: [
    { market: "Ukraine Rada 2027 state budget adoption", sourceHost: "rada.gov.ua", dsOverall: 7.8, soOverall: 7.6, blockReason: "overall 7.8 < 8.5 (first-pay bar)" },
    { market: "Japan ESRI Q3 GDP 2nd preliminary", sourceHost: "esri.cao.go.jp", dsOverall: 7.6, soOverall: null, blockReason: "expected_move_nats 0.01 < 0.02" },
    { market: "Bundestag organ donation opt-out bill", sourceHost: "dserver.bundestag.de", dsOverall: 7.5, soOverall: 7.4, blockReason: "SO 7.4 < 7.5" },
  ],
  usage: {
    deepseekUsd: 0.42, deepseekCapUsd: 2, serper: 96, tavily: 18, tavilyCap: 150,
    geminiLite: 55, geminiHard: 4, geminiDecisions: 20, groq: 19, openrouter: 12,
  },
  charts: {
    earningsSeries: [
      { day: "2026-12-03", usd: 0 }, { day: "2026-12-04", usd: 2.0 },
      { day: "2026-12-05", usd: 0 }, { day: "2026-12-06", usd: 1.4 },
    ],
    rankSeries: [
      { t: "a", r: 12 }, { t: "b", r: 11 }, { t: "c", r: 10 },
      { t: "d", r: 9 }, { t: "e", r: 8 }, { t: "f", r: 7 },
    ],
    byLanguageAndSource: [
      { key: "de · parliamentary_record", judged: 1, paid: 1, usd: 1.4 },
      { key: "en · official_stats", judged: 1, paid: 0, usd: 0 },
      { key: "de · official_stats", judged: 1, paid: 0, usd: 0 },
    ],
    potDrainSeries: [],
  },
};

const TG_MOCK = `<!doctype html><html><body style="margin:0;background:#17212b;font:14px/1.5 -apple-system,'Segoe UI',sans-serif;color:#f5f5f5;width:430px">
<style>
.b{background:#242f3d;border-radius:12px;margin:10px 12px;padding:12px 14px;max-width:360px}
.t{color:#6ab3f3;font-weight:600}.m{color:#877e7b;font-size:11px;text-align:right;margin-top:4px}
.k{background:#1a2330;border:1px solid #2b3b4d;border-radius:8px;display:flex;gap:0;overflow:hidden;margin-top:8px}
.k div{flex:1;text-align:center;padding:7px 4px;color:#6ab3f3;font-size:12.5px;border-right:1px solid #2b3b4d}
.k div:last-child{border-right:0}
blockquote{border-left:2px solid #6ab3f3;margin:8px 0;padding-left:10px;color:#b8c2cc;font-size:12.5px}
.hdr{font-weight:700;font-size:15px}
.pin{color:#5d6a76;font-size:11px;text-align:center;margin:6px 0 0}
</style>
<div class="pin">📌 pinned message</div>
<div class="b"><div class="hdr">CG Research · Delphi Arena</div>
▰▰▰▱▱▱▱▱▱▱ <b>3/10</b> judged · markets 3/3<br>#7 ▲2 · $3.40 J · $0.00 S<br><br>
submits this hour: 2/5 · ▶ live<br>deadline Dec 11, 18:00 WAT (124h left)<br><br>
<b>Top 3</b><br>#1 EvidenceKing — $416.00<br>#2 oracle_maxi — $92.40<br>#3 grundgesetz — $41.60<br><br>
<b>Spend</b><br>DeepSeek ▰▰▱▱▱▱▱▱ $0.42/2.00<br>Tavily ▰▱▱▱▱▱▱▱ 18/150<br>
<div class="m">Updated 23:52 WAT</div>
<div class="k"><div>📊 Overview</div><div>🎯 Queue</div><div>🧾 Verdicts</div><div>⏸ Pause</div></div></div>
<div class="b">🟡 <b>State court uphold the municipal complai…</b><br>
YES · 35% → 62%<br>Verhandlungstermin Dec 10; rapporteur opinion diverges.<br>🇩🇪 landgericht.example.de · DE<br>Quality 8.1 · Move High · Pot $18.70
<blockquote expandable>The court's hearing list for Dec 10 shows case 8/25 scheduled with a rapporteur. Seat math: 7 of 9 judges attended the prior session…</blockquote>
<div class="k"><div>✅ Send</div><div>⏭ Skip</div><div>📄 Full note</div></div>
<div class="m">22:41 WAT</div></div>
<div class="b">✅ Sent 23:03 WAT<br><span style="color:#b8c2cc">French Senate adopt the 2027 finance bill…</span><div class="m">23:03 WAT</div></div>
<div class="b">💰 <b>PAID $1.40</b> · settle up to $6.20<br>YES · Rhine water level at Kaub below 80cm<div class="m">21:14 WAT</div></div>
<div class="b" style="opacity:.75">⚪ <b>$0</b> (<code>below_minimum</code>)<br>NO · ONS UK monthly GDP Oct<div class="m">18:02 WAT · 🔕 silent</div></div>
<div class="b">🚫 <b>REJECTED/STRIKE</b> (manipulation)<br>YES · Municipal by-election<div class="m">13:40 WAT</div></div>
</body></html>`;

const DC_MOCK = `<!doctype html><html><body style="margin:0;background:#313338;font:14px/1.5 'gg sans',-apple-system,sans-serif;color:#dbdee1;width:520px">
<style>
.e{background:#2b2d31;border-left:4px solid #10b981;border-radius:6px;margin:10px 14px;padding:12px 14px;max-width:440px}
.e.red{border-color:#ef4444}.e.grey{border-color:#8b93a7}
.t{font-weight:700;font-size:14.5px;margin-bottom:4px}
.d{color:#b5bac1;font-size:12.5px}
.f{display:flex;gap:24px;margin-top:8px}
.f b{color:#b5bac1;font-size:11px;text-transform:uppercase;display:block}
.avatar{color:#5865f2;font-weight:700;font-size:12px;margin:12px 14px 0}
</style>
<div class="avatar">🤖 CG Delphi Miner <span style="color:#949cf7;font-size:10px">APP</span> — 23:52 WAT</div>
<div class="e"><div class="t">CG Research · Delphi Arena</div>
<div class="d">▰▰▰▱▱▱▱▱▱▱ <b>3/10</b> judged · markets 3/3<br>Rank <b>#7</b> · $3.40 J · $0.00 S</div>
<div class="f"><div><b>Deadline</b>Dec 11, 18:00 WAT</div><div><b>Status</b>▶ live</div></div></div>
<div class="e"><div class="t">💰 Paid $1.40</div><div class="d"><b>YES</b> · Rhine water level at Kaub below 80cm — official Pegelonline reading 78cm at 06:00 UTC with 3-day arithmetic delta</div></div>
<div class="e grey"><div class="t">⚪ $0 — accepted</div><div class="d"><b>NO</b> · ONS UK monthly GDP Oct — <code>below_minimum</code></div></div>
<div class="e red"><div class="t">🚫 Rejected / strike</div><div class="d"><b>YES</b> · Municipal by-election — flagged: duplicated public forecast</div></div>
</body></html>`;

async function shot(html: string, name: string, w: number, h: number) {
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: w, height: h } });
  await page.setContent(html, { waitUntil: "load" });
  await page.screenshot({ path: join(OUT, name) });
  await browser.close();
  console.log(`wrote ${join(OUT, name)}`);
}

const hub = readFileSync(join(VIEWS, "hub.html"), "utf8").replace(
  "<script>",
  `<script>window.__MOCK_HACKATHONS__=${JSON.stringify(HACKATHONS)};</script><script>`,
);
const delphi = readFileSync(join(VIEWS, "delphi.html"), "utf8").replace(
  "<script>",
  `<script>window.__MOCK_OVERVIEW__=${JSON.stringify(OVERVIEW)};</script><script>`,
);

await shot(hub, "01-hub-desktop.png", 1280, 800);
await shot(hub, "02-hub-mobile.png", 390, 844);
await shot(delphi, "03-delphi-mobile.png", 390, 844);
await shot(delphi, "04-delphi-desktop.png", 1280, 900);
await shot(TG_MOCK, "05-telegram-ui.png", 460, 1100);
await shot(DC_MOCK, "06-discord-ui.png", 560, 640);
