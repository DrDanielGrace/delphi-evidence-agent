import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import bcrypt from "bcryptjs";
import { DelphiDb } from "../src/db/sqlite.js";
import { createUiServer } from "../src/web/server.js";
import { getDelphiPublicShowcase } from "../src/web/data.js";
import { signSession } from "../src/web/auth.js";
import { verifyOfficialScheduleUtc } from "../src/pipeline/releaseCalendar.js";
import { makeMarket } from "./helpers.js";
import type { Config } from "../src/config/env.js";

const PASSWORD = "correct horse battery";
const HASH = bcrypt.hashSync(PASSWORD, 4);

const dirs: string[] = [];
const servers: Server[] = [];
function tmpDb(): { db: DelphiDb; dir: string } {
  const d = mkdtempSync(join(tmpdir(), "cg-w4-test-"));
  dirs.push(d);
  return { db: new DelphiDb(join(d, "t.sqlite")), dir: d };
}
afterEach(() => {
  vi.unstubAllGlobals();
  while (servers.length) servers.pop()!.close();
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function testCfg(dataDir: string): Config {
  return {
    delphiApiUrl: "https://delphi.test",
    delphiWallet: "0xdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef",
    competitionSiteUrl: "https://competition.delphi.test",
    geminiModel: "g",
    geminiHardModel: "g",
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
  } as Config;
}

async function serve(db: DelphiDb, cfg: Config): Promise<{ base: string }> {
  const server = createUiServer({ cfg, db, port: 0, host: "127.0.0.1" });
  servers.push(server);
  await new Promise<void>((r) => server.once("listening", r));
  const port = (server.address() as AddressInfo).port;
  return { base: `http://127.0.0.1:${port}` };
}

// ---------------------------------------------------------------------------
// M5/L1/L2 — public showcase: zero private leaks + hourly rank bucketing
// ---------------------------------------------------------------------------
describe("L1 public showcase zero-leak", () => {
  it("/delphi HTML + /api/public/delphi JSON expose ZERO private markers", async () => {
    const { db, dir } = tmpDb();
    const market = makeMarket({
      address: "0x" + "c".repeat(40),
      question: "Will the council approve the budget bill?",
      dataSources: ["https://SECRET-SOURCE-HOST.example/official-page"],
    });
    db.upsertMarket(market);

    const delphiId = "d-leaktest1";
    db.recordSubmission({
      delphiId,
      marketAddress: market.address,
      direction: "yes",
      note: "SECRET-DRAFT-NOTE-XYZ internal reasoning",
      status: "submitted",
      sourceType: "SECRET_ST_MARKER",
      sourceLanguage: "en",
    });
    db.updateSubmissionByDelphiId(delphiId, {
      status: "judged",
      verdict: "accepted",
      bountyAmount: "2000000",
      judged: true,
    });

    db.insertCandidate({
      marketAddress: market.address,
      claim: "SECRET-BLOCKED-CLAIM-777",
      sourceUrl: "https://SECRET-SOURCE-HOST.example/official-page",
      status: "blocked",
      blockReason: "SECRET-BLOCK-REASON",
    });

    db.upsertReleaseEntry({
      marketAddress: market.address,
      eventType: "release",
      scheduledUtc: new Date(Date.now() + 86400e3).toISOString(),
      officialUrl: "https://SECRET-SOURCE-HOST.example/release",
      description: "SECRET-CALENDAR-DESC-123",
      cutoffUtc: new Date(Date.now() + 90000e3).toISOString(),
      snipeMode: "release",
    });

    db.setState("internal_secret", "SUPERSECRET-TOKEN-999");
    const raw = (db as unknown as { db: import("better-sqlite3").Database }).db;
    raw
      .prepare(
        "INSERT INTO api_usage (service, used_at, utc_day, tokens_input, tokens_output, cached_input, cost_usd, meta) VALUES ('deepseek', ?, ?, 1,1,0,0.42, 'SECRET-API-META')",
      )
      .run(new Date().toISOString(), new Date().toISOString().slice(0, 10));

    const cfg = testCfg(dir);
    const { base } = await serve(db, cfg);
    const html = await (await fetch(`${base}/delphi`)).text();
    const api = await (await fetch(`${base}/api/public/delphi`)).text();

    const forbidden = [
      "0xdeadbeef", // wallet
      "SUPERSECRET-TOKEN-999", // bot_state marker
      "SECRET-DRAFT-NOTE-XYZ", // draft note text
      "SECRET-SOURCE-HOST", // source URL host
      "SECRET-CALENDAR-DESC-123", // release calendar
      "SECRET_ST_MARKER", // learn-table sourceType
      "SECRET-BLOCKED-CLAIM-777", // blocked candidate
      "SECRET-BLOCK-REASON",
      "SECRET-API-META", // api_usage meta
      "deepseek",
      "learnTable",
      "releaseCalendar",
    ];
    for (const s of forbidden) {
      expect(html.includes(s), `HTML leaks ${s}`).toBe(false);
      expect(api.includes(s), `API leaks ${s}`).toBe(false);
    }
    // ...but real public fields DO arrive.
    const json = JSON.parse(api);
    expect(json.stats.totalUsd).toBe(2);
    expect(json.recentVerdicts[0].verdict).toBe("accepted");
    expect(typeof json.deadlineMsLeft).toBe("number");
  });

  it("rankSeries buckets snapshots hourly (8 same-hour + 2 later -> 3 points)", () => {
    const { db } = tmpDb();
    const t0 = Date.parse("2026-12-06T14:00:00Z");
    for (let i = 0; i < 8; i++) {
      db.saveLeaderboardSnapshot({
        capturedAt: new Date(t0 + i * 5 * 60e3).toISOString(), // 14:00..14:35
        ourRank: 3 + (i % 2),
        ourConfirmedValue: "1000000",
        ourJudgementBounties: null,
        ourSettlementBounties: null,
        top: [],
      });
    }
    db.saveLeaderboardSnapshot({
      capturedAt: new Date(t0 + 3600e3).toISOString(), // 15:00
      ourRank: 2,
      ourConfirmedValue: "1000000",
      ourJudgementBounties: null,
      ourSettlementBounties: null,
      top: [],
    });
    db.saveLeaderboardSnapshot({
      capturedAt: new Date(t0 + 7200e3).toISOString(), // 16:00
      ourRank: 1,
      ourConfirmedValue: "1000000",
      ourJudgementBounties: null,
      ourSettlementBounties: null,
      top: [],
    });
    const d = getDelphiPublicShowcase(db);
    expect(d.charts.rankSeries.length).toBe(3);
    expect(d.charts.rankSeries.map((p) => p.r)).toEqual([4, 2, 1]); // latest per hour, chronological
  });
});

describe("L2 OG/a11y + POST-only logout", () => {
  it("/delphi has OG + twitter meta, landmarks, aria labels", async () => {
    const { db, dir } = tmpDb();
    const { base } = await serve(db, testCfg(dir));
    const html = await (await fetch(`${base}/delphi`)).text();
    for (const marker of [
      'property="og:title"',
      'property="og:description"',
      'property="og:type"',
      'property="og:url"',
      'property="og:site_name"',
      'name="twitter:card"',
      'name="twitter:title"',
      'name="twitter:description"',
      "<header",
      "<main",
      "<section",
      "<footer",
      'id="heroTitle"',
      'aria-label="Line chart of confirmed earnings per day"',
      'aria-label="Line chart of hourly leaderboard rank',
      'role="progressbar"',
      ":focus-visible",
      "prefers-reduced-motion",
      'id="deadlineT"',
      "setInterval(load,60000)",
    ]) {
      expect(html.includes(marker), `missing ${marker}`).toBe(true);
    }
    // single h1, no h3 inside content cards (h2 hierarchy)
    expect((html.match(/<h1/g) ?? []).length).toBe(1);
    expect(html).not.toContain("<h3");
  });

  it("GET /delphi/logout -> 404; POST /api/delphi/logout clears cookie (200)", async () => {
    const { db, dir } = tmpDb();
    const { base } = await serve(db, testCfg(dir));
    const cookie = `cg_session=${signSession(HASH)}`;
    const g = await fetch(`${base}/delphi/logout`, {
      headers: { cookie },
      redirect: "manual",
    });
    expect(g.status).toBe(404);
    const p = await fetch(`${base}/api/delphi/logout`, {
      method: "POST",
      headers: { cookie },
    });
    expect(p.status).toBe(200);
    expect(p.headers.get("set-cookie") ?? "").toContain("Max-Age=0");
  });
});

// ---------------------------------------------------------------------------
// M6 — multilingual official-page date parser (DE/FR/ES/PT)
// ---------------------------------------------------------------------------
describe("M6 multilingual official dates", () => {
  const mk = () =>
    makeMarket({ dataSources: ["https://official.example/schedule"] });
  const fetcher = (body: string) =>
    (async () => new Response(body, { status: 200 })) as unknown as typeof fetch;

  it("German: '8. Dezember 2026, 10:30 Uhr'", async () => {
    const iso = await verifyOfficialScheduleUtc(
      mk(),
      Date.UTC(2026, 11, 8),
      { fetchFn: fetcher("<p>Veröffentlichung: 8. Dezember 2026, 10:30 Uhr</p>") },
    );
    expect(iso).toBe("2026-12-08T09:30:00.000Z"); // 10:30 - UTC+1
  });

  it("French: '9 décembre 2026 à 14:00 CET'", async () => {
    const iso = await verifyOfficialScheduleUtc(
      mk(),
      Date.UTC(2026, 11, 9),
      { fetchFn: fetcher("<p>Publication prévue le 9 décembre 2026 à 14:00 CET.</p>") },
    );
    expect(iso).toBe("2026-12-09T13:00:00.000Z");
  });

  it("Spanish: '10 de diciembre de 2026 12:00 CET'", async () => {
    const iso = await verifyOfficialScheduleUtc(
      mk(),
      Date.UTC(2026, 11, 10),
      { fetchFn: fetcher("<p>Publicación: 10 de diciembre de 2026 12:00 CET</p>") },
    );
    expect(iso).toBe("2026-12-10T11:00:00.000Z");
  });

  it("Portuguese: '11 de dezembro de 2026 09:00 BRT'", async () => {
    const iso = await verifyOfficialScheduleUtc(
      mk(),
      Date.UTC(2026, 11, 11),
      { fetchFn: fetcher("<p>Publicação: 11 de dezembro de 2026 09:00 BRT</p>") },
    );
    expect(iso).toBe("2026-12-11T12:00:00.000Z"); // 09:00 - (-3)
  });
});
