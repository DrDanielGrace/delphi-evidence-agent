import { describe, expect, it, vi } from "vitest";
import { mkdtempSync, readdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DelphiDb } from "../src/db/sqlite.js";
import {
  computeDailyBudget,
  providerDayStartMs,
  QUOTA_SPECS,
  PACING_DEADLINE_MS,
} from "../src/llm/quota.js";
import { searchWeb, fetchMainstreamNewsHeadlines } from "../src/sources/search.js";
import {
  buildReleaseEntry,
  CUTOFF_MARGIN_MS,
  hasActualElectionResults,
  planReleaseEntry,
  pollReleaseCalendar,
  rebuildSnipeCalendar,
  validateSnipeWindow,
} from "../src/pipeline/releaseCalendar.js";
import {
  deadMarketBlockReason,
  drainSubmitQueue,
} from "../src/pipeline/researcher.js";
import {
  CutoffBlockedError,
  DelphiEvidenceClient,
} from "../src/delphi/client.js";
import { filterDueMarkets, NO_NEW_COOLDOWN_MS } from "../src/scheduler.js";
import { makeMarket } from "./helpers.js";
import type { Config } from "../src/config/env.js";
import type { QuotaProvider } from "../src/llm/quota.js";

const jsonRes = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

// ---------------------------------------------------------------------------
// 1. ATOMIC HARD CAP — 50 concurrent reservations vs a cap of 10: exactly 10
//    pass, 40 denied, zero overruns, and the count persists across db reopen.
// ---------------------------------------------------------------------------

describe("atomic quota reservation", () => {
  const SERVICES: QuotaProvider[] = [
    "serper",
    "tavily",
    "gemini_lite",
    "groq",
    "openrouter",
  ];

  it("50 concurrent calls vs cap 10 -> exactly 10 succeed per provider", async () => {
    const db = new DelphiDb(":memory:");
    for (const service of SERVICES) {
      const results = await Promise.all(
        Array.from({ length: 50 }, () =>
          Promise.resolve().then(() =>
            db.tryReserveQuota(service, {
              specOverride: {
                maxDailyCap: 10,
                lifetimeCap: undefined,
                reserveFraction: 0,
              },
            }),
          ),
        ),
      );
      const allowed = results.filter((r) => r.allowed);
      const denied = results.filter((r) => !r.allowed);
      expect(allowed, service).toHaveLength(10);
      expect(denied, service).toHaveLength(40);
      expect(denied.every((r) => r.reason === "daily_cap"), service).toBe(true);
      expect(
        db.serviceCountSince(service, "1970-01-01T00:00:00.000Z"),
        service,
      ).toBe(10);
    }
    db.close();
  });

  it("reservations persist across closing & reopening a real sqlite file", () => {
    const dir = mkdtempSync(join(tmpdir(), "quota-"));
    const path = join(dir, "q.sqlite");
    const db1 = new DelphiDb(path);
    for (let i = 0; i < 10; i++) {
      expect(
        db1.tryReserveQuota("groq", {
          specOverride: { maxDailyCap: 10 },
        }).allowed,
      ).toBe(true);
    }
    db1.close();
    const db2 = new DelphiDb(path);
    const res = db2.tryReserveQuota("groq", {
      specOverride: { maxDailyCap: 10 },
    });
    expect(res.allowed).toBe(false);
    expect(res.reason).toBe("daily_cap");
    db2.close();
  });

  it("updateApiUsage patches the reserved row instead of double-counting", () => {
    const db = new DelphiDb(":memory:");
    const res = db.tryReserveQuota("serper", { mode: "background" });
    expect(res.allowed).toBe(true);
    db.updateApiUsage(res.usageId!, { tokensInput: 42, meta: "q1" });
    expect(db.serviceCountSince("serper", "1970-01-01T00:00:00.000Z")).toBe(1);
    db.close();
  });
});

// ---------------------------------------------------------------------------
// 2. 50% SNIPER RESERVE + LIFETIME PACING + PROVIDER-DAY BOUNDARIES
// ---------------------------------------------------------------------------

describe("sniper reserve & lifetime pacing", () => {
  const DEC7_NOON = new Date("2026-12-07T12:00:00.000Z");

  it("serper paced: 477 used -> 1,543 left / 5 days = 308/day -> 154 bg + 154 sniper", () => {
    const b = computeDailyBudget(QUOTA_SPECS.serper, {
      usedToday: 0,
      usedLifetime: 477,
      now: DEC7_NOON,
    });
    expect(b.daysRemaining).toBe(5);
    expect(b.effectiveDailyCap).toBe(308);
    expect(b.backgroundCap).toBe(154);
    expect(b.sniperReserve).toBe(154);
    expect(b.lifetimeRemaining).toBe(1543);
  });

  it("tavily paced: 172 used -> 578 left / 5 days = 115/day -> 57 bg + 58 sniper", () => {
    const b = computeDailyBudget(QUOTA_SPECS.tavily, {
      usedToday: 0,
      usedLifetime: 172,
      now: DEC7_NOON,
    });
    expect(b.daysRemaining).toBe(5);
    expect(b.effectiveDailyCap).toBe(115);
    expect(b.backgroundCap).toBe(57);
    expect(b.sniperReserve).toBe(58);
  });

  it("background stops at 50%, sniper dips into the reserve to 100%, both hard-stop", () => {
    const db = new DelphiDb(":memory:");
    const specOverride = {
      maxDailyCap: 20,
      lifetimeCap: undefined,
      reserveFraction: 0.5,
    };
    for (let i = 0; i < 10; i++) {
      expect(db.tryReserveQuota("serper", { specOverride }).allowed).toBe(true);
    }
    // 11th background call: denied, reserve untouched.
    const bg = db.tryReserveQuota("serper", { specOverride });
    expect(bg.allowed).toBe(false);
    expect(bg.reason).toBe("sniper_reserve");
    // Sniper may spend the other 10.
    for (let i = 0; i < 10; i++) {
      expect(
        db.tryReserveQuota("serper", { mode: "sniper", specOverride }).allowed,
      ).toBe(true);
    }
    // 21st call: hard stop even for sniper.
    const sn = db.tryReserveQuota("serper", { mode: "sniper", specOverride });
    expect(sn.allowed).toBe(false);
    expect(sn.reason).toBe("daily_cap");
    db.close();
  });

  it("lifetime cap hard-stops even in sniper mode", () => {
    const db = new DelphiDb(":memory:");
    // 15 calls already burned lifetime-wide (plain inserts — not reserved).
    for (let i = 0; i < 15; i++) db.recordApiUsage("tavily", { meta: "old" });
    const res = db.tryReserveQuota("tavily", {
      mode: "sniper",
      specOverride: { maxDailyCap: 500, lifetimeCap: 15 },
    });
    expect(res.allowed).toBe(false);
    expect(res.reason).toBe("lifetime_cap");
    db.close();
  });

  it("provider-day boundaries: Pacific for gemini_lite, UTC for serper/groq", () => {
    // 07:30 UTC Dec 7 = 23:30 Pacific Dec 6 -> LA day still started Dec 6 08:00Z.
    const beforeRollover = new Date("2026-12-07T07:30:00.000Z");
    expect(providerDayStartMs("America/Los_Angeles", beforeRollover)).toBe(
      Date.parse("2026-12-06T08:00:00.000Z"),
    );
    expect(providerDayStartMs("UTC", beforeRollover)).toBe(
      Date.parse("2026-12-07T00:00:00.000Z"),
    );
    // 08:30 UTC Dec 7 = 00:30 Pacific Dec 7 -> LA day started Dec 7 08:00Z.
    const afterRollover = new Date("2026-12-07T08:30:00.000Z");
    expect(providerDayStartMs("America/Los_Angeles", afterRollover)).toBe(
      Date.parse("2026-12-07T08:00:00.000Z"),
    );
    // Sanity: deadline constant matches the Dec 11 17:00 UTC spec.
    expect(PACING_DEADLINE_MS).toBe(Date.parse("2026-12-11T17:00:00Z"));
  });

  it("providerQuotaSnapshot reports real day counts + paced caps", () => {
    const db = new DelphiDb(":memory:");
    db.recordApiUsage("serper", { meta: "x" });
    const snap = db.providerQuotaSnapshot();
    expect(snap.serper.usedToday).toBe(1);
    expect(snap.serper.effectiveDailyCap).toBeLessThanOrEqual(450);
    expect(snap.serper.backgroundCap + snap.serper.sniperReserve).toBe(
      snap.serper.effectiveDailyCap,
    );
    expect(snap.groq.effectiveDailyCap).toBe(980); // no lifetime cap -> max
    expect(snap.gemini_lite.resetTz).toBe("America/Los_Angeles");
    db.close();
  });
});

// ---------------------------------------------------------------------------
// 3. FREE-SEARCH-FIRST — SearXNG logged to api_usage, paid engines only on
//    error/empty, empty results never cached.
// ---------------------------------------------------------------------------

describe("free-search-first", () => {
  it("searxng success returns results + logs ok:N, no paid call", async () => {
    const db = new DelphiDb(":memory:");
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (u: unknown) => {
        const url = String(u);
        calls.push(url);
        if (url.includes("127.0.0.1:8888")) {
          return jsonRes({
            results: [
              { title: "T", url: "https://ons.gov.uk/x", content: "s" },
            ],
          });
        }
        throw new Error(`unexpected call ${url}`);
      }),
    );
    try {
      const cfg = {
        searxngUrl: "http://127.0.0.1:8888",
        serperApiKey: "k",
        tavilyApiKey: "k",
      } as never;
      const res = await searchWeb("free-q-1", db, cfg);
      expect(res[0]?.source).toBe("searxng");
      expect(calls.filter((u) => u.includes("serper.dev"))).toHaveLength(0);
      expect(calls.filter((u) => u.includes("tavily.com"))).toHaveLength(0);
      const rows = db.searxngStatsSince("1970-01-01T00:00:00.000Z");
      expect(rows.total).toBe(1);
      expect(rows.ok).toBe(1);
      expect(rows.successRatePct).toBe(100);
    } finally {
      vi.unstubAllGlobals();
      db.close();
    }
  });

  it("searxng empty -> logs 'empty' + falls back to atomically-reserved serper", async () => {
    const db = new DelphiDb(":memory:");
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (u: unknown) => {
        const url = String(u);
        calls.push(url);
        if (url.includes("127.0.0.1:8888")) return jsonRes({ results: [] });
        if (url.includes("serper.dev"))
          return jsonRes({
            organic: [{ title: "T", link: "https://ons.gov.uk/y", snippet: "s" }],
          });
        throw new Error(`unexpected ${url}`);
      }),
    );
    try {
      const cfg = {
        searxngUrl: "http://127.0.0.1:8888",
        serperApiKey: "k",
        tavilyApiKey: "",
      } as never;
      const res = await searchWeb("free-q-2", db, cfg);
      expect(res[0]?.source).toBe("serper");
      const sx = db.searxngStatsSince("1970-01-01T00:00:00.000Z");
      expect(sx.empty).toBe(1);
      expect(db.serviceCountSince("serper", "1970-01-01T00:00:00.000Z")).toBe(1);
    } finally {
      vi.unstubAllGlobals();
      db.close();
    }
  });

  it("searxng error -> logs 'err:...' + paid fallback still runs", async () => {
    const db = new DelphiDb(":memory:");
    vi.stubGlobal(
      "fetch",
      vi.fn(async (u: unknown) => {
        const url = String(u);
        if (url.includes("127.0.0.1:8888")) throw new Error("socket hangup");
        if (url.includes("serper.dev"))
          return jsonRes({
            organic: [{ title: "T", link: "https://ons.gov.uk/z", snippet: "s" }],
          });
        throw new Error(`unexpected ${url}`);
      }),
    );
    try {
      const cfg = {
        searxngUrl: "http://127.0.0.1:8888",
        serperApiKey: "k",
        tavilyApiKey: "",
      } as never;
      const res = await searchWeb("free-q-3", db, cfg);
      expect(res[0]?.source).toBe("serper");
      const sx = db.searxngStatsSince("1970-01-01T00:00:00.000Z");
      expect(sx.errors).toBe(1);
    } finally {
      vi.unstubAllGlobals();
      db.close();
    }
  });

  it("empty headline lists are never cached", async () => {
    const db = new DelphiDb(":memory:");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("<rss></rss>")),
    );
    try {
      const out = await fetchMainstreamNewsHeadlines("nobody-ever-query", db);
      expect(out).toEqual([]);
      expect(
        db.getSearchCache("headlines:nobody-ever-query", "gnews", 60_000),
      ).toBeNull();
    } finally {
      vi.unstubAllGlobals();
      db.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 4. STRICT-CUTOFF CALENDAR + PRE-EVENT MODE + RESULTS-ONLY GUARD + RIVER BAN
// ---------------------------------------------------------------------------

describe("release sniper schedule & results-only guard", () => {
  const canada = () =>
    makeMarket({
      question:
        "Will the Liberal Party win at least 4 of the 6 federal by-elections on December 7, 2026?",
      dataSources: ["https://enr.elections.ca/ElectoralDistricts_e.aspx"],
      evidenceCutoffAt: "2026-12-07T02:30:00.000Z",
      closesAt: "2026-12-08T04:00:00.000Z",
    });

  it("post-cutoff event -> pre_event window ending exactly at cutoff-15m", () => {
    const e = buildReleaseEntry(canada(), {
      nowMs: Date.parse("2026-12-06T00:00:00Z"),
    });
    expect(e).not.toBeNull();
    expect(e!.snipeMode).toBe("pre_event");
    expect(e!.resultsOnly).toBe(false);
    expect(e!.cutoffUtc).toBe("2026-12-07T02:30:00.000Z");
    // Window = last 6h before (cutoff - 15m) — never reaches into the margin.
    expect(e!.windowEndUtc).toBe("2026-12-07T02:15:00.000Z");
    expect(e!.windowStartUtc).toBe("2026-12-06T20:15:00.000Z");
    expect(e!.scheduledUtc).toBe(e!.windowStartUtc);
  });

  it("dueReleaseEntries honors explicit windows & never returns past cutoff-15m", () => {
    const db = new DelphiDb(":memory:");
    const m = canada();
    db.upsertMarket(m);
    db.upsertReleaseEntry(
      buildReleaseEntry(m, { nowMs: Date.parse("2026-12-06T00:00:00Z") })!,
    );
    // Before window start: not due.
    expect(
      db.dueReleaseEntries(Date.parse("2026-12-06T20:00:00Z")),
    ).toHaveLength(0);
    // Inside the pre-event window: due.
    const due = db.dueReleaseEntries(Date.parse("2026-12-06T21:00:00Z"));
    expect(due).toHaveLength(1);
    expect(due[0]!.snipeMode).toBe("pre_event");
    // Boundary is inclusive: the final instant == cutoff-15m is still due…
    expect(
      db.dueReleaseEntries(Date.parse("2026-12-07T02:15:00Z")),
    ).toHaveLength(1);
    // …and anything after it is NEVER due.
    expect(
      db.dueReleaseEntries(Date.parse("2026-12-07T02:16:00Z")),
    ).toHaveLength(0);
    expect(
      db.dueReleaseEntries(Date.parse("2026-12-07T02:30:00Z")),
    ).toHaveLength(0);
    db.close();
  });

  it("window after cutoff is dropped; window crossing cutoff is clamped", () => {
    const cutoffMs = Date.parse("2026-12-07T12:30:00.000Z");
    const maxEndMs = cutoffMs - CUTOFF_MARGIN_MS;
    // A window starting inside the margin is dropped outright.
    expect(
      validateSnipeWindow(maxEndMs, maxEndMs + 3600e3, cutoffMs),
    ).toBeNull();
    expect(
      validateSnipeWindow(maxEndMs + 60_000, maxEndMs + 3600e3, cutoffMs),
    ).toBeNull();
    // A window starting before the margin is clamped to end at the margin.
    const clamped = validateSnipeWindow(
      maxEndMs - 3600e3,
      maxEndMs + 3600e3,
      cutoffMs,
    );
    expect(clamped).not.toBeNull();
    expect(clamped!.windowEndMs).toBe(maxEndMs);

    // Market whose event (Dec 7 ~noon) lands past cutoff-15m:
    // strict builder drops it; live builder schedules ONLY a pre_event
    // window ending at cutoff-15m.
    const postCutoff = makeMarket({
      question: "Will the vote pass on December 7, 2026?",
      evidenceCutoffAt: "2026-12-07T02:30:00.000Z",
      closesAt: "2026-12-08T00:00:00.000Z",
    });
    const nowMs = Date.parse("2026-12-06T00:00:00Z");
    expect(
      buildReleaseEntry(postCutoff, { allowPreEvent: false, nowMs }),
    ).toBeNull();
    expect(
      planReleaseEntry(postCutoff, { allowPreEvent: false, nowMs }).dropReason,
    ).toBe("event_after_cutoff");
    const pre = buildReleaseEntry(postCutoff, { allowPreEvent: true, nowMs });
    expect(pre).not.toBeNull();
    expect(pre!.snipeMode).toBe("pre_event");
    expect(pre!.windowEndUtc).toBe("2026-12-07T02:15:00.000Z");

    // Event before cutoff-15m but event+2h beyond it -> window END clamped.
    const straddler = makeMarket({
      question: "Will the report be published on December 7, 2026?",
      evidenceCutoffAt: "2026-12-07T12:30:00.000Z",
      closesAt: "2026-12-08T00:00:00.000Z",
    });
    const e = buildReleaseEntry(straddler, { nowMs });
    expect(e).not.toBeNull();
    expect(e!.snipeMode).toBe("release");
    expect(e!.windowEndUtc).toBe("2026-12-07T12:15:00.000Z");
  });

  it("hasActualElectionResults: pre-vote churn false, real results true", () => {
    expect(hasActualElectionResults("Rosemont 0 of 210 polls reporting")).toBe(false);
    expect(hasActualElectionResults("polls reporting: 0 — voting ends 9:30pm")).toBe(false);
    expect(hasActualElectionResults("42 of 210 polls reporting")).toBe(true);
    expect(
      hasActualElectionResults("Martin Coates 12,340 votes 48.2% declared elected"),
    ).toBe(true);
    expect(hasActualElectionResults("Schedule: polls close Dec 7 9:30pm")).toBe(false);
  });

  it("pollReleaseCalendar: pre-vote __VIEWSTATE churn never fires, real results fire once", async () => {
    const db = new DelphiDb(":memory:");
    const m = canada();
    db.upsertMarket(m);
    const inWindow = Date.parse("2026-12-06T21:00:00Z");
    // resultsOnly row — legacy [sched-15m, +120m] window fallback.
    db.upsertReleaseEntry({
      marketAddress: m.address,
      eventType: "election_results",
      scheduledUtc: new Date(inWindow).toISOString(),
      officialUrl: "https://enr.elections.ca/ElectoralDistricts_e.aspx",
      description: "By-election results",
      resultsOnly: true,
    });
    const pages = [
      `<html><input type="hidden" name="__VIEWSTATE" value="AAA"/><p>0 of 210 polls reporting</p></html>`,
      `<html><input type="hidden" name="__VIEWSTATE" value="BBB"/><p>0 of 210 polls reporting — updated totals page</p></html>`,
      `<html><input type="hidden" name="__VIEWSTATE" value="CCC"/><p>42 of 210 polls reporting — Liberal 48.2%</p></html>`,
    ];
    let i = 0;
    const fetchFn = vi.fn(async () => new Response(pages[Math.min(i++, 2)]));
    // Poll 1 (seed) + poll 2 (__VIEWSTATE change, still 0 reporting): no fire.
    const t1 = await pollReleaseCalendar(db, { nowMs: inWindow, fetchFn });
    const t2 = await pollReleaseCalendar(db, { nowMs: inWindow + 60_000, fetchFn });
    expect(t1).toHaveLength(0);
    expect(t2).toHaveLength(0);
    // Poll 3: actual results -> fires exactly once.
    const t3 = await pollReleaseCalendar(db, { nowMs: inWindow + 120_000, fetchFn });
    expect(t3).toHaveLength(1);
    expect(t3[0]!.marketAddress).toBe(m.address);
    db.close();
  });

  it("river/gauge markets never get a calendar entry", () => {
    const river = makeMarket({
      question:
        "Will the Rhine river gauge at Kaub exceed 150cm by Dec 10? pegelonline wsv.de",
      dataSources: ["https://www.elwis.de/"],
    });
    const plan = planReleaseEntry(river);
    expect(plan.entry).toBeNull();
    expect(plan.dropReason).toBe("river_gauge");
  });

  it("calendar rebuild adds a new market and removes a closed one", async () => {
    const db = new DelphiDb(":memory:");
    const cfg = { dryRun: true } as Config;
    const mk = (ch: string, overrides = {}) =>
      makeMarket({ address: "0x" + ch.repeat(40), ...overrides });
    const a = mk("a");
    const b = mk("b");
    const c = mk("c");

    const r1 = await rebuildSnipeCalendar(
      { db, cfg },
      { markets: [a, b], nowMs: Date.now() },
    );
    expect(r1.active).toBe(2);
    expect(r1.added).toBe(2);
    expect(r1.removed).toBe(0);
    const t1 = db.getState("last_calendar_rebuild_at");
    expect(t1).not.toBeNull();

    // Second rebuild: b is now closed, c is brand-new, a still open.
    const r2 = await rebuildSnipeCalendar(
      { db, cfg },
      {
        markets: [a, mk("b", { status: "closed" }), c],
        nowMs: Date.now() + 60_000,
      },
    );
    expect(r2.added).toBe(1);
    expect(r2.removed).toBe(1);
    expect(r2.active).toBe(2); // a + c stay active
    const rows = db.releaseCalendarRows(10);
    const addrs = rows.map((r) => r.marketAddress);
    expect(addrs).toContain(a.address);
    expect(addrs).toContain(c.address);
    expect(addrs).not.toContain(b.address);
    expect(db.getState("last_calendar_rebuild_at")).not.toBe(t1);
    const summary = JSON.parse(
      db.getState("last_calendar_rebuild_json") ?? "{}",
    );
    expect(summary.added).toBe(1);
    expect(summary.removed).toBe(1);
    db.close();
  });

  it("already-submitted market is skipped (already_submitted drop)", async () => {
    const db = new DelphiDb(":memory:");
    const cfg = { dryRun: true } as Config;
    const markets = [
      makeMarket({
        address: "0x" + "1".repeat(40),
        question: "Will Kubernetes v1.37.4 be released by December 11, 2026?",
      }),
      makeMarket({
        address: "0x" + "2".repeat(40),
        question: "Will Bun v1.4.6 be released by December 11, 2026?",
      }),
      makeMarket({
        address: "0x" + "3".repeat(40),
        question: "Will Brazil IBGE publish November 2026 IPCA by December 11?",
      }),
    ];
    for (const m of markets) {
      db.recordSubmission({
        marketAddress: m.address,
        direction: "yes",
        status: "queued",
      });
    }
    const r = await rebuildSnipeCalendar(
      { db, cfg },
      { markets, nowMs: Date.now() },
    );
    expect(r.active).toBe(0);
    expect(r.dropped).toHaveLength(3);
    expect(r.dropped.every((d) => d.reason === "already_submitted")).toBe(true);
    expect(db.releaseCalendarRows(10)).toHaveLength(0);
    db.close();
  });

  it("submit after cutoff is blocked at every layer", async () => {
    const db = new DelphiDb(":memory:");
    const past = new Date(Date.now() - 60_000).toISOString();
    const m = makeMarket({
      address: "0x" + "d".repeat(40),
      evidenceCutoffAt: past,
    });
    db.upsertMarket(m);
    // 1. deadMarketBlockReason reports past_evidence_cutoff.
    expect(deadMarketBlockReason(m)).toBe("past_evidence_cutoff");

    // 2. drainSubmitQueue marks the candidate blocked, never submits.
    const cid = db.insertCandidate({
      marketAddress: m.address,
      direction: "yes",
      note: "evidence",
      sourceUrl: "https://example.gov/x",
      status: "queued_ready",
      queueFlag: "sniper",
      queuePriority: 10,
      scores: {
        novelty: 9,
        relevance: 9,
        sourceStrength: 9,
        overall: 9,
        direction: "yes",
        contradictsStrongOdds: false,
        safetyPassed: true,
      },
    });
    const submitSpy = vi.fn();
    const delphiStub = {
      getLimits: vi.fn(async () => ({
        data: { submitsLeftThisHour: 5, submitsPerHour: 5 },
      })),
      submitEvidence: submitSpy,
    } as unknown as DelphiEvidenceClient;
    const liveCfg = { dryRun: false, artifactsDir: "./artifacts" } as Config;
    const sent = await drainSubmitQueue(
      { db, cfg: liveCfg, delphi: delphiStub },
      { utcMinute: 40 },
    );
    expect(sent).toBe(0);
    expect(submitSpy).not.toHaveBeenCalled();
    const row = (db as unknown as { db: import("better-sqlite3").Database }).db
      .prepare("SELECT status, block_reason FROM candidates WHERE id = ?")
      .get(cid) as { status: string; block_reason: string };
    expect(row.status).toBe("blocked");
    expect(row.block_reason).toBe("past_evidence_cutoff");

    // 3. DelphiEvidenceClient.submitEvidence throws CutoffBlockedError with
    //    ZERO fetch calls (hard pre-POST gate).
    const fetchSpy = vi.fn() as unknown as typeof fetch;
    const client = new DelphiEvidenceClient(
      {
        dryRun: false,
        delphiApiUrl: "https://api.example.test/v1",
        delphiApiAccessKey: "k",
        agentId: "agent",
        agentHarness: "h",
        agentModel: "m",
      } as Config,
      { fetchFn: fetchSpy },
    );
    await expect(
      client.submitEvidence({
        note: "x",
        marketAddress: m.address,
        evidenceCutoffAt: past,
      }),
    ).rejects.toBeInstanceOf(CutoffBlockedError);
    await expect(
      client.submitEvidence({
        note: "x",
        marketAddress: m.address,
        evidenceCutoffAt: past,
      }),
    ).rejects.toMatchObject({ code: "PAST_EVIDENCE_CUTOFF" });
    expect(fetchSpy).not.toHaveBeenCalled();
    db.close();
  });

  it("upsertReleaseEntry re-arms triggered=0 + clears hash when scheduledUtc moves", () => {
    const db = new DelphiDb(":memory:");
    const m = makeMarket();
    db.upsertMarket(m);
    db.upsertReleaseEntry({
      marketAddress: m.address,
      eventType: "election_results",
      scheduledUtc: "2026-12-07T12:00:00.000Z",
      officialUrl: "https://enr.elections.ca/",
      description: "Canada by-elections",
    });
    db.updateReleasePoll(m.address, "oldhash");
    db.markReleaseTriggered(m.address);
    // Scheduled time moves to the real poll close -> row re-arms.
    db.upsertReleaseEntry({
      marketAddress: m.address,
      eventType: "election_results",
      scheduledUtc: "2026-12-08T02:30:00.000Z",
      officialUrl: "https://enr.elections.ca/",
      description: "Canada by-elections",
      windowBeforeMin: 0,
      windowAfterMin: 180,
      resultsOnly: true,
    });
    const row = db.nextReleaseForMarket(m.address);
    expect(row?.scheduledUtc).toBe("2026-12-08T02:30:00.000Z");
    const due = db.dueReleaseEntries(Date.parse("2026-12-08T03:00:00Z"));
    expect(due).toHaveLength(1); // triggered reset -> due again in window
    expect(due[0]!.lastContentHash).toBeNull();
    // Same scheduledUtc re-upsert keeps the armed hash/trigger state.
    db.updateReleasePoll(m.address, "h2");
    db.markReleaseTriggered(m.address);
    db.upsertReleaseEntry({
      marketAddress: m.address,
      eventType: "election_results",
      scheduledUtc: "2026-12-08T02:30:00.000Z",
      officialUrl: "https://enr.elections.ca/",
      description: "Canada by-elections",
      windowBeforeMin: 0,
      windowAfterMin: 180,
      resultsOnly: true,
    });
    const due2 = db.dueReleaseEntries(Date.parse("2026-12-08T03:00:00Z"));
    expect(due2).toHaveLength(0); // still triggered -> not re-armed
    db.close();
  });
});

// ---------------------------------------------------------------------------
// 5. NO WASTED RE-SEARCHING — 6h cooldown is absolute, release window wins
// ---------------------------------------------------------------------------

describe("no-new-evidence cooldown", () => {
  const ranked = (m: { address: string }) => [
    {
      market: m,
      ranking: { isNewMarket: false, potDropping: true, secondShot: true },
    },
  ];

  it("marked market is skipped for 6h even with pot drop + secondShot flags", () => {
    const db = new DelphiDb(":memory:");
    const m = makeMarket();
    db.upsertMarket(m);
    const now = Date.now();
    db.touchLastResearched(m.address);
    db.markMarketNoNewEvidence(m.address);
    // Simulate a fresh >=$0.5 pot drain — still skipped (absolute gate).
    db.insertMarketSnapshot({
      ...m,
      potsRemaining: { judgement: "20000000", settlement: "30000000" },
    });
    db.insertMarketSnapshot({
      ...m,
      potsRemaining: { judgement: "14000000", settlement: "30000000" },
    });
    expect(filterDueMarkets(ranked(m), db, now)).toHaveLength(0);
    // Half-way through the cooldown: still skipped.
    expect(
      filterDueMarkets(ranked(m), db, now + NO_NEW_COOLDOWN_MS - 60_000),
    ).toHaveLength(0);
    db.close();
  });

  it("becomes due after 6h cooldown elapses", () => {
    const db = new DelphiDb(":memory:");
    const m = makeMarket();
    db.upsertMarket(m);
    const now = Date.now();
    db.touchLastResearched(m.address);
    db.markMarketNoNewEvidence(m.address, new Date(now - 3 * 3600e3).toISOString());
    // +3.5h of the 6h: still blocked.
    expect(filterDueMarkets(ranked(m), db, now + 30 * 60e3)).toHaveLength(0);
    // +6h01m total: due again.
    expect(
      filterDueMarkets(ranked(m), db, now - 3 * 3600e3 + NO_NEW_COOLDOWN_MS + 60_000),
    ).toHaveLength(1);
    db.close();
  });

  it("becomes due when the release window arrives before 6h", () => {
    const db = new DelphiDb(":memory:");
    const m = makeMarket();
    db.upsertMarket(m);
    const now = Date.now();
    db.touchLastResearched(m.address);
    db.markMarketNoNewEvidence(m.address);
    // Release scheduled in 30min with a 15min pre-window -> opens in 15min.
    db.upsertReleaseEntry({
      marketAddress: m.address,
      eventType: "official_release",
      scheduledUtc: new Date(now + 30 * 60e3).toISOString(),
      officialUrl: "https://ons.gov.uk/x",
      description: "d",
      windowBeforeMin: 15,
      windowAfterMin: 120,
    });
    // Now +10min: window not open yet, 6h not elapsed -> skipped.
    expect(filterDueMarkets(ranked(m), db, now + 10 * 60e3)).toHaveLength(0);
    // Now +16min: release window open -> due even though <6h.
    expect(filterDueMarkets(ranked(m), db, now + 16 * 60e3)).toHaveLength(1);
    db.close();
  });

  it("an already-PAST release window does NOT shortcut the 6h cooldown", () => {
    const db = new DelphiDb(":memory:");
    const m = makeMarket();
    db.upsertMarket(m);
    const now = Date.now();
    db.touchLastResearched(m.address);
    db.markMarketNoNewEvidence(m.address);
    // Release scheduled 1h ago — its window already passed when the market
    // was marked. Without the past-release guard, min(noNew+6h, releaseDue)
    // would be in the past and the market would re-search every 3 min.
    db.upsertReleaseEntry({
      marketAddress: m.address,
      eventType: "official_release",
      scheduledUtc: new Date(now - 60 * 60e3).toISOString(),
      officialUrl: "https://ons.gov.uk/x",
      description: "d",
      windowBeforeMin: 15,
      windowAfterMin: 120,
    });
    for (const t of [now, now + 3600e3, now + NO_NEW_COOLDOWN_MS - 60_000]) {
      expect(filterDueMarkets(ranked(m), db, t)).toHaveLength(0);
    }
    expect(
      filterDueMarkets(ranked(m), db, now + NO_NEW_COOLDOWN_MS + 60_000),
    ).toHaveLength(1);
    db.close();
  });

  it("mark/clear round-trips through the markets table", () => {
    const db = new DelphiDb(":memory:");
    const m = makeMarket();
    db.upsertMarket(m);
    expect(db.lastNoNewEvidenceAt(m.address)).toBeNull();
    db.markMarketNoNewEvidence(m.address);
    expect(db.lastNoNewEvidenceAt(m.address)).not.toBeNull();
    db.clearMarketNoNewEvidence(m.address);
    expect(db.lastNoNewEvidenceAt(m.address)).toBeNull();
    db.close();
  });
});

// ---------------------------------------------------------------------------
// 6. ZERO HARDCODED MARKETS — every rule is general; no market names, dates,
//    or release times may appear anywhere under src/.
// ---------------------------------------------------------------------------

describe("zero hardcoded markets", () => {
  it("grep finds no hardcoded market names or release dates in src/", () => {
    const srcRoot = fileURLToPath(new URL("../src", import.meta.url));
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir)) {
        const p = join(dir, entry);
        if (statSync(p).isDirectory()) walk(p);
        else if (entry.endsWith(".ts")) files.push(p);
      }
    };
    walk(srcRoot);
    expect(files.length).toBeGreaterThan(20);
    const forbidden = [
      "Rosemont", "Brantford", "VerfGH", "Rabobank", "Aeschi", "Parmelin",
      "Brighton", "Withdean", "Eisenkot", "Gukesh", "Sindarov",
      "Kilauea", "Kīlauea",
      "Sheremetyevo", "Chopin", "Christie", "Sotheby", "Praggnanandhaa",
      "Leipzig", "Porto", "CIRI2", "EADM7", "VCKM6", "VERIFIED_RELEASES",
      "2026-12-07", "2026-12-08", "2026-12-09", "2026-12-10",
    ];
    const hits: string[] = [];
    for (const f of files) {
      const text = readFileSync(f, "utf8");
      for (const name of forbidden) {
        if (text.toLowerCase().includes(name.toLowerCase())) {
          hits.push(`${f}: ${name}`);
        }
      }
    }
    expect(hits).toEqual([]);
  });
});
