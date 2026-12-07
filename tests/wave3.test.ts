import { describe, expect, it, vi, afterEach } from "vitest";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DelphiDb } from "../src/db/sqlite.js";
import {
  checkLoginLockout,
  clientIp,
  recordLoginFailure,
  LOGIN_LOCKOUT_MS,
} from "../src/web/auth.js";
import { getDelphiPrivateDashboard } from "../src/web/data.js";
import { startScheduler, type SchedulerDeps } from "../src/scheduler.js";
import { makeMarket } from "./helpers.js";
import type { Config } from "../src/config/env.js";
import type { CompetitionMarket } from "../src/types.js";

const dirs: string[] = [];
function tmpDb(): { db: DelphiDb; dir: string } {
  const d = mkdtempSync(join(tmpdir(), "cg-w3-test-"));
  dirs.push(d);
  return { db: new DelphiDb(join(d, "t.sqlite")), dir: d };
}
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

const raw = (db: DelphiDb) =>
  (db as unknown as { db: import("better-sqlite3").Database }).db;

const cfgStub = (over: Partial<Config> = {}) =>
  ({
    dryRun: true,
    artifactsDir: mkdtempSync(join(tmpdir(), "w3-art-")),
    competitionSiteUrl: "https://competition.test",
    delphiWallet: "0x" + "a".repeat(40),
    agentDisplayName: "t",
    ...over,
  }) as Config;

function seedMarket(db: DelphiDb, over: Partial<CompetitionMarket> = {}): void {
  db.upsertMarket(makeMarket(over));
}

function seedJudgedSub(db: DelphiDb, marketAddress: string): void {
  const delphiId = `d-${Math.random().toString(36).slice(2, 10)}`;
  db.recordSubmission({
    delphiId,
    marketAddress,
    direction: "yes",
    note: "evidence note",
    status: "submitted",
    sourceType: "official_api",
    sourceLanguage: "en",
  });
  db.updateSubmissionByDelphiId(delphiId, {
    status: "judged",
    verdict: "accepted",
    bountyAmount: "1000000",
    judged: true,
  });
}

function seedPendingSub(db: DelphiDb, marketAddress: string): void {
  db.recordSubmission({
    delphiId: `d-${Math.random().toString(36).slice(2, 10)}`,
    marketAddress,
    direction: "yes",
    note: "pending note",
    status: "submitted",
    sourceType: "official_api",
    sourceLanguage: "en",
  });
}

// ---------------------------------------------------------------------------
// H5 — real client IP (anti-spoof) + lockout reset after expiry
// ---------------------------------------------------------------------------
describe("H5 clientIp + lockout reset", () => {
  it("clientIp resolves the RIGHTMOST X-Forwarded-For entry (real Caddy peer)", () => {
    const req = {
      headers: { "x-forwarded-for": "1.1.1.1, 203.0.113.9" },
      socket: { remoteAddress: "127.0.0.1" },
    } as never;
    expect(clientIp(req)).toBe("203.0.113.9");
  });

  it("clientIp prefers X-Real-IP over X-Forwarded-For", () => {
    const req = {
      headers: {
        "x-real-ip": "198.51.100.7",
        "x-forwarded-for": "1.1.1.1, 203.0.113.9",
      },
      socket: { remoteAddress: "127.0.0.1" },
    } as never;
    expect(clientIp(req)).toBe("198.51.100.7");
  });

  it("clientIp falls back to socket remoteAddress", () => {
    const req = {
      headers: {},
      socket: { remoteAddress: "10.9.9.9" },
    } as never;
    expect(clientIp(req)).toBe("10.9.9.9");
  });

  it("a failure after an expired lockout resets the counter to 1 (no re-lock)", () => {
    const { db } = tmpDb();
    const ip = "10.0.0.9";
    const t0 = Date.now();
    for (let i = 0; i < 5; i++) recordLoginFailure(db, ip, t0 + i);
    expect(checkLoginLockout(db, ip, t0 + 5).locked).toBe(true);
    // Lockout window over -> one typo must NOT instantly re-lock.
    const t1 = t0 + LOGIN_LOCKOUT_MS + 60_000;
    recordLoginFailure(db, ip, t1);
    expect(checkLoginLockout(db, ip, t1 + 1).locked).toBe(false);
    expect(db.getState(`ui_login_rl:${ip}`)).toBe("1|0");
    // Four more failures inside the fresh window re-lock normally.
    for (let i = 1; i < 5; i++) recordLoginFailure(db, ip, t1 + i * 1000);
    expect(checkLoginLockout(db, ip, t1 + 5000).locked).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// M1 — dashboard data: searxng out of quota bars, qualify/nextCutoffs/ops
// ---------------------------------------------------------------------------
describe("M1 dashboard data", () => {
  it("usage.providers excludes searxng + carries bgCap/sniperReserve; usage.searxng keeps health", () => {
    const { db } = tmpDb();
    const now = new Date();
    for (let i = 0; i < 99; i++) {
      raw(db)
        .prepare(
          "INSERT INTO api_usage (service, used_at, utc_day, tokens_input, tokens_output, cached_input, cost_usd, meta) VALUES ('searxng', ?, ?, 0,0,0,0, 'ok:12')",
        )
        .run(now.toISOString(), now.toISOString().slice(0, 10));
    }
    raw(db)
      .prepare(
        "INSERT INTO api_usage (service, used_at, utc_day, tokens_input, tokens_output, cached_input, cost_usd, meta) VALUES ('searxng', ?, ?, 0,0,0,0, 'err:timeout')",
      )
      .run(now.toISOString(), now.toISOString().slice(0, 10));

    const d = getDelphiPrivateDashboard(db);
    const keys = d.usage.providers.map((p) => p.key);
    expect(keys).not.toContain("searxng");
    expect(keys).toEqual(
      expect.arrayContaining(["gemini_lite", "groq", "openrouter", "serper", "tavily"]),
    );
    for (const p of d.usage.providers) {
      expect(typeof p.bgCap).toBe("number");
      expect(typeof p.sniperReserve).toBe("number");
    }
    expect(d.usage.searxng.total).toBe(100);
    expect(d.usage.searxng.ok).toBe(99);
    expect(d.usage.searxng.errors).toBe(1);
    expect(d.usage.searxng.successRatePct).toBe(99);
  });

  it("qualify object reports judged/pending/markets + targets + daily cap", () => {
    const { db } = tmpDb();
    const mks = ["0x" + "1".repeat(40), "0x" + "2".repeat(40), "0x" + "3".repeat(40)];
    for (const a of mks) seedMarket(db, { address: a });
    seedJudgedSub(db, mks[0]);
    seedJudgedSub(db, mks[1]);
    seedPendingSub(db, mks[2]);

    const d = getDelphiPrivateDashboard(db);
    expect(d.qualify.judged).toBe(2);
    expect(d.qualify.pending).toBe(1);
    expect(d.qualify.total).toBe(3);
    expect(d.qualify.distinctMarkets).toBe(3);
    expect(d.qualify.target).toBe(12);
    expect(d.qualify.minJudged).toBe(10);
    expect(d.qualify.marketsTarget).toBe(3);
    expect(d.qualify.qualifyDailyCap).toBe(6);
    expect(typeof d.qualify.qualifySubmitsToday).toBe("number");
    expect(typeof d.qualify.active).toBe("boolean");
    expect(typeof d.qualify.reason).toBe("string");
  });

  it("nextCutoffs returns only future cutoffs, ascending, max 5", () => {
    const { db } = tmpDb();
    const now = Date.now();
    // 6 future cutoffs out of order + 1 already past.
    const cutoffs = [6, 2, 4, 1, 5, 3].map((h) => now + h * 3600e3);
    cutoffs.forEach((c, i) => {
      db.upsertReleaseEntry({
        marketAddress: `0x${String(i + 1).padStart(40, "0")}`,
        eventType: "release",
        scheduledUtc: new Date(c - 3600e3).toISOString(),
        officialUrl: null,
        description: `Release market ${i}`,
        windowEndUtc: new Date(c - 600e3).toISOString(),
        cutoffUtc: new Date(c).toISOString(),
        snipeMode: i === 0 ? "pre_event" : "release",
      });
    });
    db.upsertReleaseEntry({
      marketAddress: "0x" + "9".repeat(40),
      eventType: "release",
      scheduledUtc: new Date(now - 7200e3).toISOString(),
      officialUrl: null,
      description: "Past market",
      cutoffUtc: new Date(now - 3600e3).toISOString(),
      snipeMode: "release",
    });

    const d = getDelphiPrivateDashboard(db);
    expect(d.nextCutoffs.length).toBe(5);
    // Sorted ascending — market index 3 has the +1h cutoff, so it leads.
    expect(d.nextCutoffs[0].market).toBe("Release market 3");
    expect(d.nextCutoffs.every((c) => typeof c.cutoffWat === "string")).toBe(true);
    expect(d.nextCutoffs[0].snipeMode).toBe("release");
    expect(d.nextCutoffs.some((c) => c.snipeMode === "pre_event")).toBe(false);
  });

  it("ops surfaces last submit WAT + latency + last scheduler error", () => {
    const { db } = tmpDb();
    db.setState("last_submitted_at", "2026-12-06T14:05:16.231Z");
    db.setState("last_submit_latency_ms", "2300");
    db.setState("last_scheduler_error", "research: boom");
    const d = getDelphiPrivateDashboard(db);
    expect(typeof d.ops.lastSubmitWat).toBe("string");
    expect(d.ops.lastSubmitLatencyMs).toBe(2300);
    expect(d.ops.lastError).toBe("research: boom");
  });
});

// ---------------------------------------------------------------------------
// M2 — admin HTML renders the 3-second command strip + calendar cutoffs
// ---------------------------------------------------------------------------
describe("M2 admin HTML command strip", () => {
  const html = readFileSync(
    join(__dirname, "../src/web/views/delphi-admin.html"),
    "utf8",
  );

  it("renders SearXNG gauge thresholds (green >=80 / amber 50-79 / red <50)", () => {
    expect(html).toContain('id="sxChip"');
    expect(html).toContain("successRatePct>=80");
    expect(html).toContain("successRatePct>=50");
    expect(html).toContain("SearXNG");
  });

  it("renders Qualify pill, J+P counter, last submit + error chips, auto-refresh", () => {
    expect(html).toContain('id="qualChip"');
    expect(html).toContain("Qualify ON");
    expect(html).toContain("Qualify OFF");
    expect(html).toContain('id="bufChip"');
    expect(html).toContain('id="subChip"');
    expect(html).toContain('id="errChip"');
    expect(html).toContain('id="refreshBtn"');
    expect(html).toContain("setInterval(load,30000)");
  });

  it("renders Next-5-Cutoffs inside the calendar card + BG/Sniper split on spend bars", () => {
    expect(html).toContain('id="nextcut"');
    expect(html).toContain("nextCutoffs");
    expect(html).toContain('id="rebuilt"');
    expect(html).toContain("bg ${p.bgCap}");
    expect(html).toContain("sniper ${p.sniperReserve}");
  });
});

// ---------------------------------------------------------------------------
// M3 — signal-only Telegram: housekeep sends no heartbeat/stall/dry-spell spam,
// and safe() persists last_scheduler_error for the ops chip.
// ---------------------------------------------------------------------------
describe("M3 signal-only housekeep", () => {
  it("quiet 5-min tick sends zero heartbeat/stall/dry-spell/pace pings; safe() logs last_scheduler_error", async () => {
    vi.useFakeTimers();
    const { db } = tmpDb();
    const sendUrgent = vi.fn(async (_msg: string) => true);
    const postAlert = vi.fn(async (_embed: unknown) => undefined);
    const queueNonUrgent = vi.fn((_msg: string) => undefined);
    // markets.json -> empty open board; competition site -> 500 so the
    // leaderboard task fails inside safe() and must persist last_scheduler_error.
    vi.stubGlobal(
      "fetch",
      (async (u: string | URL) => {
        const url = String(u);
        if (url.includes("markets.json")) {
          return new Response("[]", { status: 200 });
        }
        return new Response("boom", { status: 500 });
      }) as typeof fetch,
    );
    const deps = {
      cfg: cfgStub(),
      db,
      delphi: {
        getLimits: async () => ({ data: { submissionsPerMarket: 3 } }),
        listSubmissions: async () => ({ data: [] }),
        getSubmission: async () => ({ data: null }),
      },
      telegram: {
        sendUrgent,
        queueNonUrgent,
        flushBatch: async () => undefined,
      },
      discord: { postAlert },
    } as unknown as SchedulerDeps;

    const stop = startScheduler(deps);
    try {
      // Boot chain + several housekeep ticks (~16 min of fake time).
      await vi.advanceTimersByTimeAsync(16 * 60 * 1000 + 1000);
      const spam = [
        "alive",
        "Dry spell",
        "Stall alarm",
        "No submissions",
        "Qualifier pace",
        "proof-of-life",
      ];
      for (const call of sendUrgent.mock.calls) {
        for (const marker of spam) {
          expect(String(call[0])).not.toContain(marker);
        }
      }
      for (const call of postAlert.mock.calls) {
        for (const marker of spam) {
          expect(JSON.stringify(call[0])).not.toContain(marker);
        }
      }
      // safe() persisted the leaderboard failure for the ops chip.
      expect(db.getState("last_scheduler_error")).toMatch(/^leaderboard: /);
    } finally {
      stop();
    }
  });
});
