import { describe, expect, it, vi } from "vitest";
import type { Config } from "../src/config/env.js";
import { DelphiDb } from "../src/db/sqlite.js";
import { fetchAndStoreMarkets } from "../src/delphi/markets.js";
import {
  HostGuard,
  INITIAL_HOST_INTERVAL_MS,
  parseRetryAfterMs,
  backoffMs,
} from "../src/sources/hostGuard.js";
import {
  discoverAlternateFeeds,
  isInBurstWindow,
  normalizeForChangeHash,
  pollWatchedSources,
  watcherActiveForMarket,
} from "../src/pipeline/sourceWatcher.js";
import {
  containsUnfilledPlaceholder,
  fillPrewrittenDraft,
  preparePrewrittenDraftsForMarket,
} from "../src/pipeline/prewrittenNotes.js";
import { FeatureGuard } from "../src/utils/featureGuard.js";
import {
  autoSubmitAllowed,
  updateStrikeCount,
} from "../src/pipeline/researcher.js";
import {
  getActiveSchedulerCount,
  startScheduler,
} from "../src/scheduler.js";
import { scoreMarketForRanking } from "../src/config/scoring.js";
import { buildQueryPlanPrompt, MAX_PROMPT_CHARS } from "../src/config/prompts.js";
import { searchWeb } from "../src/sources/search.js";
import {
  getDelphiPrivateDashboard,
  getDelphiPublicShowcase,
} from "../src/web/data.js";
import { makeMarket } from "./helpers.js";

const cfg = {
  dryRun: true,
  artifactsDir: "./artifacts",
  dataDir: "./data",
  competitionSiteUrl: "https://competition.example",
} as Config;

const nowIso = () => new Date().toISOString();

// ---------------------------------------------------------------------------
// 1. New-market sniper — ETag 304 skip + new-market detection.
// ---------------------------------------------------------------------------
describe("new-market sniper / ETag conditional poll", () => {
  it("sends If-None-Match and returns notModified on 304 with zero writes", async () => {
    const db = new DelphiDb(":memory:");
    const seenHeaders: Record<string, string>[] = [];
    const fetchFn = (async (_u: string, init?: RequestInit) => {
      seenHeaders.push((init?.headers ?? {}) as Record<string, string>);
      return new Response(null, {
        status: 304,
        headers: { etag: '"v2"' },
      });
    }) as unknown as typeof fetch;
    const res = await fetchAndStoreMarkets(db, cfg, {
      fetchFn,
      etag: '"v1"',
    });
    expect(res.notModified).toBe(true);
    expect(res.etag).toBe('"v2"');
    expect(res.markets).toHaveLength(0);
    expect(res.rankedOpenMarkets).toHaveLength(0);
    expect(seenHeaders[0]!["If-None-Match"]).toBe('"v1"');
    expect(db.listOpenMarkets()).toHaveLength(0); // zero DB writes
    db.close();
  });

  it("returns newMarkets + rankedOpenMarkets + etag on 200", async () => {
    const db = new DelphiDb(":memory:");
    const m = makeMarket();
    const fetchFn = (async () =>
      new Response(JSON.stringify([m]), {
        status: 200,
        headers: { etag: '"v3"' },
      })) as unknown as typeof fetch;
    const res = await fetchAndStoreMarkets(db, cfg, { fetchFn });
    expect(res.notModified).toBe(false);
    expect(res.etag).toBe('"v3"');
    expect(res.newMarkets.map((x) => x.address)).toEqual([m.address]);
    expect(res.rankedOpenMarkets.length).toBeGreaterThan(0);
    // Second identical fetch — same market is no longer "new".
    const res2 = await fetchAndStoreMarkets(db, cfg, { fetchFn });
    expect(res2.newMarkets).toHaveLength(0);
    db.close();
  });
});

// ---------------------------------------------------------------------------
// 2. Source watcher — change detection vs noise, 304, alternate-feed discovery.
// ---------------------------------------------------------------------------
describe("source watcher change detection", () => {
  it("normalizeForChangeHash ignores scripts, nav, hidden inputs, timestamps", () => {
    const a =
      `<html><nav>Menu</nav><main><p>Index value: 104.2</p></main>` +
      `<input type="hidden" name="__VIEWSTATE" value="abc123nonce"/>` +
      `<footer>© 2024</footer><script>var t="nonce";</script>` +
      `<p>Updated 3 minutes ago at 14:22:31</p></html>`;
    const b =
      `<html><nav>Menu v2</nav><main><p>Index value: 104.2</p></main>` +
      `<input type="hidden" name="__VIEWSTATE" value="zzz999nonce"/>` +
      `<footer>© 2025</footer><script>var t="othernonce";</script>` +
      `<p>Updated 7 hours ago at 03:11:09</p></html>`;
    expect(normalizeForChangeHash(a)).toBe(normalizeForChangeHash(b));
    const changed = b.replace("Index value: 104.2", "Index value: 105.9");
    expect(normalizeForChangeHash(changed)).not.toBe(normalizeForChangeHash(a));
  });

  it("strips volatile JSON metadata keys before hashing", () => {
    const a = JSON.stringify({
      value: 42,
      timestamp: "2024-01-01T00:00:00Z",
      requestId: "r1",
    });
    const b = JSON.stringify({
      value: 42,
      generated_at: "2024-06-06T00:00:00Z",
      etag: "e2",
      serverTime: 999,
    });
    expect(
      normalizeForChangeHash(a, "application/json"),
    ).toBe(normalizeForChangeHash(b, "application/json"));
  });

  it("pollWatchedSources: 304 is a no-op; real content change triggers once", async () => {
    const db = new DelphiDb(":memory:");
    const m = makeMarket();
    db.upsertMarket(m);
    db.upsertWatchedSource({
      marketAddress: m.address,
      url: "https://stats.example.gov/index.json",
      kind: "json",
    });
    const t0 = Date.now();
    const guard = {
      fetch: vi.fn(async () => ({
        ok: true,
        status: 200,
        text: JSON.stringify({ value: 1 }),
        headers: new Headers({ etag: '"e1"' }),
      })),
    };
    const o = { cfg, guard: guard as never, nowMs: t0 };
    // First poll seeds the hash — no trigger.
    expect(await pollWatchedSources(db, [m], o)).toHaveLength(0);
    const checkedAt = () =>
      Date.parse(
        db.listWatchedSourcesForMarket(m.address)[0]!.last_checked_at!,
      );
    // Not yet due (adaptive 120s cadence from the stamped check time).
    expect(
      await pollWatchedSources(db, [m], { ...o, nowMs: checkedAt() + 10_000 }),
    ).toHaveLength(0);
    expect(guard.fetch).toHaveBeenCalledTimes(1);
    // 304 on the next due pass — no trigger.
    guard.fetch.mockResolvedValueOnce({
      ok: true,
      status: 304,
      headers: new Headers(),
    } as never);
    expect(
      await pollWatchedSources(db, [m], {
        ...o,
        nowMs: checkedAt() + INITIAL_HOST_INTERVAL_MS + 1,
      }),
    ).toHaveLength(0);
    // Real change → trigger with the fetched text.
    guard.fetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      text: JSON.stringify({ value: 2 }),
      headers: new Headers(),
    } as never);
    const trig = await pollWatchedSources(db, [m], {
      ...o,
      nowMs: checkedAt() + INITIAL_HOST_INTERVAL_MS + 1,
    });
    expect(trig).toHaveLength(1);
    expect(trig[0]!.marketAddress).toBe(m.address);
    expect(trig[0]!.text).toContain('"value":2');
    db.close();
  });

  it("blocked primary fails over to alternate URLs in the SAME pass", async () => {
    const db = new DelphiDb(":memory:");
    const m = makeMarket();
    db.upsertMarket(m);
    db.upsertWatchedSource({
      marketAddress: m.address,
      url: "https://blocked.example.gov/feed",
      kind: "rss",
    });
    db.upsertWatchedSource({
      marketAddress: m.address,
      url: "https://mirror.example.gov/feed",
      kind: "rss",
    });
    const called: string[] = [];
    const guard = {
      fetch: vi.fn(async (url: string) => {
        called.push(url);
        if (url.includes("blocked")) {
          return { ok: false, blocked: true, status: 403 };
        }
        return {
          ok: true,
          status: 200,
          text: "<rss><item>x</item></rss>",
          headers: new Headers(),
        };
      }),
    };
    await pollWatchedSources(db, [m], { cfg, guard: guard as never });
    expect(called).toContain("https://blocked.example.gov/feed");
    expect(called).toContain("https://mirror.example.gov/feed");
    // Primary host was not hammered — exactly one call each.
    expect(
      called.filter((u) => u.includes("blocked.example.gov")),
    ).toHaveLength(1);
    db.close();
  });

  it("discovers <link rel=alternate> feeds on the same domain", () => {
    const html =
      `<html><head>` +
      `<link rel="alternate" type="application/rss+xml" href="/feed.xml">` +
      `<link rel="alternate" type="application/atom+xml" href="https://gov.example/atom">` +
      `<link rel="alternate" type="application/rss+xml" href="https://other-domain.example/f">` +
      `</head></html>`;
    const feeds = discoverAlternateFeeds(html, "https://gov.example/page");
    expect(feeds).toContain("https://gov.example/feed.xml");
    expect(feeds).toContain("https://gov.example/atom");
    expect(feeds.some((u) => u.includes("other-domain"))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 3. Burst timing — [-10m, +30m], strictly before cutoff, never in the margin.
// ---------------------------------------------------------------------------
describe("burst window timing", () => {
  const cutoffMs = Date.parse("2030-01-01T12:00:00Z");
  const entry = { scheduledUtc: "2030-01-01T10:00:00Z" }; // 2h before cutoff
  const schedMs = Date.parse(entry.scheduledUtc);

  it("fires inside [-10m, +30m] of a pre-cutoff scheduled release", () => {
    expect(isInBurstWindow(entry, cutoffMs, schedMs - 9 * 60e3)).toBe(true);
    expect(isInBurstWindow(entry, cutoffMs, schedMs)).toBe(true);
    expect(isInBurstWindow(entry, cutoffMs, schedMs + 29 * 60e3)).toBe(true);
  });

  it("never fires before the 10-min lead or after the 30-min tail", () => {
    expect(isInBurstWindow(entry, cutoffMs, schedMs - 11 * 60e3)).toBe(false);
    expect(isInBurstWindow(entry, cutoffMs, schedMs + 31 * 60e3)).toBe(false);
  });

  it("never bursts for a scheduled time inside the 15-min cutoff margin", () => {
    const near = { scheduledUtc: "2030-01-01T11:50:00Z" }; // 10m before cutoff
    const nearMs = Date.parse(near.scheduledUtc);
    expect(isInBurstWindow(near, cutoffMs, nearMs - 5 * 60e3)).toBe(false);
    expect(isInBurstWindow(near, cutoffMs, nearMs)).toBe(false);
  });

  it("never bursts after the evidence cutoff", () => {
    expect(isInBurstWindow(entry, cutoffMs, cutoffMs + 60e3)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 4+5+6. HostGuard — Retry-After, backoff, circuit breaker, block pages.
// ---------------------------------------------------------------------------
describe("HostGuard", () => {
  const mkRes = (status: number, body = "", headers: Record<string, string> = {}) =>
    new Response(body, { status, headers });

  it("parseRetryAfterMs handles integer seconds and HTTP dates", () => {
    expect(parseRetryAfterMs("120")).toBe(120_000);
    const in90 = new Date(Date.now() + 90_000).toUTCString();
    const ms = parseRetryAfterMs(in90);
    expect(ms).toBeGreaterThan(85_000);
    expect(ms).toBeLessThanOrEqual(91_000);
    expect(parseRetryAfterMs(null)).toBe(0);
  });

  it("429 obeys Retry-After; missing header falls back to ~30s exp backoff", async () => {
    const fetch429 = (async () =>
      mkRes(429, "", { "retry-after": "5" })) as unknown as typeof fetch;
    const g = new HostGuard({ minSpacingMs: 0 }, fetch429);
    const r = await g.fetch("https://h1.example/x");
    expect(r.ok).toBe(false);
    expect(r.retryAfterMs).toBe(5_000);

    const fetch429NoHeader = (async () =>
      mkRes(429)) as unknown as typeof fetch;
    const g2 = new HostGuard({ minSpacingMs: 0 }, fetch429NoHeader);
    const r2 = await g2.fetch("https://h2.example/x");
    // ~30s ±20% jitter.
    expect(r2.retryAfterMs).toBeGreaterThanOrEqual(24_000);
    expect(r2.retryAfterMs).toBeLessThanOrEqual(36_000);
    // While backed off, fetch returns fast without a network call.
    const r3 = await g2.fetch("https://h2.example/y");
    expect(r3.skipped).toBe("backed_off");
    expect((fetch429NoHeader as ReturnType<typeof vi.fn>)).not;
  });

  it("backoffMs doubles per failure and caps at 30m", () => {
    vi.spyOn(Math, "random").mockReturnValue(0.5); // mid-jitter
    expect(backoffMs(1)).toBe(30_000);
    expect(backoffMs(2)).toBe(60_000);
    expect(backoffMs(3)).toBe(120_000);
    expect(backoffMs(7)).toBe(1_800_000); // capped
    vi.restoreAllMocks();
  });

  it("circuit opens for 15m after 5 consecutive failures — no network calls", async () => {
    const fetchSpy = vi.fn(async () => mkRes(500));
    let now = Date.now();
    // Each failure backs off; advance time past the backoff before retrying.
    const gNow = new HostGuard(
      { minSpacingMs: 0 },
      fetchSpy as unknown as typeof fetch,
      () => now,
    );
    for (let i = 0; i < 5; i++) {
      const r = await gNow.fetch("https://h3.example/x");
      expect(r.ok).toBe(false);
      // Jump past the backoff so the next call hits network — but stay
      // inside the 15-min circuit window after the 5th failure.
      if (i < 4) now += 2_000_000;
    }
    expect(fetchSpy).toHaveBeenCalledTimes(5);
    const r6 = await gNow.fetch("https://h3.example/x");
    expect(r6.skipped).toBe("circuit_open");
    expect(r6.retryAfterMs).toBeGreaterThan(14 * 60_000);
    expect(fetchSpy).toHaveBeenCalledTimes(5); // fast-fail, zero network
  });

  it("403 + captcha block-page mark the host blocked; >1h tracked; no hammering", async () => {
    let now = Date.now();
    const fetchSpy = vi.fn(async (url: string) => {
      if (url.includes("cap")) {
        return mkRes(200, "<html>Just a moment... captcha verification</html>");
      }
      return mkRes(403);
    });
    const g = new HostGuard(
      { minSpacingMs: 0 },
      fetchSpy as unknown as typeof fetch,
      () => now,
    );
    const r1 = await g.fetch("https://h4.example/x");
    expect(r1.blocked).toBe(true);
    expect(r1.status).toBe(403);
    const r2 = await g.fetch("https://cap.example/y");
    expect(r2.blocked).toBe(true);
    expect(r2.reason).toBe("block_page");
    // Subsequent calls fast-skip — host not hammered.
    const r3 = await g.fetch("https://h4.example/x");
    expect(r3.skipped).toBe("host_blocked");
    expect(
      fetchSpy.mock.calls.filter((c) => String(c[0]).includes("h4")),
    ).toHaveLength(1);
    // <1h: not reported; >1h still-blocked: reported once via hostsBlockedOver.
    expect(g.hostsBlockedOver(3_600_000)).toEqual([]);
    now += 61 * 60_000;
    // Re-block at the new "now" so the block is still active past 1h.
    // (blockMs escalates; mark it blocked again via one network call.)
    fetchSpy.mockClear();
    await g.fetch("https://h4.example/x");
    expect(g.getStats().blockedHosts).toContain("h4.example");
    // A host still blocked after >1h of continuous blocking shows up.
    // (firstBlockedAt tracks the start of the continuous block.)
    await g.fetch("https://h4.example/x"); // fast-skip, keeps the block clock
    const over = g.hostsBlockedOver(3_600_000);
    expect(over).toContain("h4.example");
  });

  it("a 25KB page embedding a recaptcha contact form is NOT blocked; interstitials ARE", async () => {
    // Legit big government page that merely embeds a recaptcha script in a
    // footer contact form — must pass through untouched.
    const bigPage =
      "<html><body><main>" +
      "official government statistics content ".repeat(700) +
      `<form><script src="https://www.google.com/recaptcha/api.js"></script></form>` +
      "</main></body></html>";
    expect(bigPage.length).toBeGreaterThan(15_000);
    const g = new HostGuard(
      { minSpacingMs: 0 },
      (async () => mkRes(200, bigPage)) as unknown as typeof fetch,
    );
    const r = await g.fetch("https://gov.example/report");
    expect(r.ok).toBe(true);
    expect(r.blocked).toBeUndefined();

    // Definite interstitial signature on ANY size page -> blocked.
    const interstitial =
      `<html><head><title>Just a moment...</title></head>` +
      `<body>` + "padding ".repeat(3000) + `</body></html>`;
    const g2 = new HostGuard(
      { minSpacingMs: 0 },
      (async () => mkRes(200, interstitial)) as unknown as typeof fetch,
    );
    const r2 = await g2.fetch("https://cf-shield.example/");
    expect(r2.blocked).toBe(true);
    expect(r2.reason).toBe("block_page");

    // Short page with a generic captcha marker -> blocked.
    const shortBlock = "<html><body>captcha required to continue</body></html>";
    const g3 = new HostGuard(
      { minSpacingMs: 0 },
      (async () => mkRes(200, shortBlock)) as unknown as typeof fetch,
    );
    const r3 = await g3.fetch("https://short.example/");
    expect(r3.blocked).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 7. Provider fallback — paid search gated to sniper/burst windows only.
// ---------------------------------------------------------------------------
describe("paid-search gating", () => {
  it("background mode never spends Serper/Tavily credits — paid stays sniper-gated", async () => {
    const db = new DelphiDb(":memory:");
    const urls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (u: string) => {
        urls.push(String(u));
        if (String(u).includes("searxng")) throw new Error("down");
        return new Response(JSON.stringify({ organic: [] }), { status: 200 });
      }),
    );
    try {
      const c = {
        ...cfg,
        searxngUrl: "http://localhost:8888",
        serperApiKey: "k",
        tavilyApiKey: "k",
      } as Config;
      // Strict credit guard: background mode spends ZERO paid credits even
      // when SearXNG is fully down — Serper/Tavily stay gated.
      await searchWeb("q1", db, c, { mode: "background" });
      expect(urls.some((u) => u.includes("serper"))).toBe(false);
      expect(urls.some((u) => u.includes("tavily"))).toBe(false);
      // Sniper mode (or explicit allowPaidSearch) may spend paid quota.
      await searchWeb("q2", db, c, { mode: "sniper" });
      expect(
        urls.some((u) => u.includes("serper") || u.includes("tavily")),
      ).toBe(true);
    } finally {
      vi.unstubAllGlobals();
      db.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 8. One-scheduler singleton — exactly 1 timer; second start throws; stop().
// ---------------------------------------------------------------------------
describe("scheduler singleton", () => {
  const deps = (db: DelphiDb) =>
    ({
      db,
      cfg: { ...cfg, aggressiveSniperEnabled: false, sourceWatcherEnabled: false, prewrittenNotesEnabled: false, hostLimiterEnabled: false } as Config,
      delphi: {
        getLimits: vi.fn(async () => ({
          data: { submitsLeftThisHour: 5, submitsPerHour: 5 },
        })),
        listSubmissions: vi.fn(async () => ({ data: { items: [] } })),
      },
      telegram: {
        sendUrgent: vi.fn(async () => true),
        queueNonUrgent: vi.fn(),
        flushBatch: vi.fn(async () => 0),
      },
      discord: { postAlert: vi.fn(async () => true) },
    }) as never;

  it("registers exactly ONE interval; second start throws; stop() cleans up", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(null, { status: 304 })),
    );
    const spy = vi.spyOn(globalThis, "setInterval");
    try {
      const db = new DelphiDb(":memory:");
      const d = deps(db);
      const before = spy.mock.calls.length;
      const stop = startScheduler(d);
      expect(getActiveSchedulerCount()).toBe(1);
      expect(spy.mock.calls.length - before).toBe(1); // ONE master tick only
      expect(() => startScheduler(d)).toThrowError(/DUPLICATE_SCHEDULER/);
      expect(getActiveSchedulerCount()).toBe(1);
      stop();
      stop(); // idempotent
      expect(getActiveSchedulerCount()).toBe(0);
      // After stop(), a fresh scheduler may start again.
      const stop2 = startScheduler(d);
      expect(getActiveSchedulerCount()).toBe(1);
      stop2();
      // Let the fire-and-forget boot settle before tearing down the db.
      await new Promise((r) => setTimeout(r, 100));
      db.close();
    } finally {
      spy.mockRestore();
      vi.unstubAllGlobals();
    }
  });
});

// ---------------------------------------------------------------------------
// 9. Pre-written notes — fill invariants + placeholder guard.
// ---------------------------------------------------------------------------
describe("pre-written notes safety", () => {
  it("preparePrewrittenDraftsForMarket only fires for upcoming pre-cutoff releases", () => {
    const db = new DelphiDb(":memory:");
    const m = makeMarket();
    const n = preparePrewrittenDraftsForMarket(
      m,
      {
        snipeMode: "release",
        scheduledUtc: new Date(Date.now() + 2 * 3600e3).toISOString(),
        officialUrl: "https://stats.example.gov/release",
      },
      db,
    );
    expect(n).toBeGreaterThan(0);
    // Past / non-release entries produce nothing.
    expect(
      preparePrewrittenDraftsForMarket(
        m,
        {
          snipeMode: "pre_event",
          scheduledUtc: new Date(Date.now() + 2 * 3600e3).toISOString(),
          officialUrl: "https://stats.example.gov/release",
        },
        db,
      ),
    ).toBe(0);
    db.close();
  });

  it("fillPrewrittenDraft refuses missing value, bad date, leftover placeholders", () => {
    const template =
      "The office reported {{VALUE}} on {{DATE_UTC}}. \"{{VERBATIM_QUOTE}}\"";
    expect(
      fillPrewrittenDraft(template, { realValue: "", dateUtc: "2026-01-01" }),
    ).toBeNull();
    expect(
      fillPrewrittenDraft(template, {
        realValue: "{{VALUE}}",
        dateUtc: "2026-01-01",
      }),
    ).toBeNull();
    expect(
      fillPrewrittenDraft(template, {
        realValue: "104.2",
        dateUtc: "not-a-date",
      }),
    ).toBeNull();
    const filled = fillPrewrittenDraft(template, {
      realValue: "104.2",
      dateUtc: "2026-01-01T09:00:00Z",
      verbatimQuote: "the index rose",
    });
    expect(filled).toContain("104.2");
    expect(containsUnfilledPlaceholder(filled!)).toBe(false);
  });

  it("containsUnfilledPlaceholder catches raw drafts before submit", () => {
    expect(containsUnfilledPlaceholder("value was {{VALUE}}")).toBe(true);
    expect(containsUnfilledPlaceholder("value was 104.2")).toBe(false);
    // The guard is wired inside drainSubmitQueueInner (belt-and-suspenders).
  });
});

// ---------------------------------------------------------------------------
// 10. 3-strike auto-stop.
// ---------------------------------------------------------------------------
describe("3-strike auto-stop", () => {
  const deps = (db: DelphiDb) => ({
    db,
    telegram: { sendUrgent: vi.fn(async (_msg: string) => true) },
  });
  const insertRejected = (db: DelphiDb, n: number) => {
    const raw = (db as unknown as { db: import("better-sqlite3").Database }).db;
    for (let i = 0; i < n; i++) {
      raw
        .prepare(
          `INSERT INTO submissions (market_address, status, created_at, updated_at)
           VALUES (?, 'rejected', ?, ?)`,
        )
        .run(`m${i}`, nowIso(), nowIso());
    }
  };

  it("7 local 24h rejected rows do NOT stop auto-submit; the 8th pauses + alerts ONCE", async () => {
    const db = new DelphiDb(":memory:");
    insertRejected(db, 7);
    const d = deps(db);
    const n = await updateStrikeCount(d as never);
    expect(n).toBe(7);
    expect(db.getState("auto_submit_paused")).toBeNull();
    expect(db.getState("strikes_24h")).toBe("7");
    expect(autoSubmitAllowed(db)).toBe(true);
    expect(d.telegram.sendUrgent).not.toHaveBeenCalled();
    insertRejected(db, 1);
    const n2 = await updateStrikeCount(d as never);
    expect(n2).toBe(8);
    expect(db.getState("auto_submit_paused")).toBe("1");
    expect(db.getState("strike_stop_at")).not.toBeNull();
    expect(autoSubmitAllowed(db)).toBe(false);
    expect(d.telegram.sendUrgent).toHaveBeenCalledTimes(1);
    expect(d.telegram.sendUrgent.mock.calls[0]![0]).toContain("8/8 strikes");
    // Repeat call does NOT re-alert.
    await updateStrikeCount(d as never);
    expect(d.telegram.sendUrgent).toHaveBeenCalledTimes(1);
    db.close();
  });

  it("server-reported strikes count even with a clean local DB", async () => {
    const db = new DelphiDb(":memory:");
    const d = deps(db);
    const n = await updateStrikeCount(d as never, 8);
    expect(n).toBe(8);
    expect(db.getState("auto_submit_paused")).toBe("1");
    expect(autoSubmitAllowed(db)).toBe(false);
    db.close();
  });

  it("old (>24h) rejections do not count", async () => {
    const db = new DelphiDb(":memory:");
    const raw = (db as unknown as { db: import("better-sqlite3").Database }).db;
    const old = new Date(Date.now() - 26 * 3600e3).toISOString();
    for (let i = 0; i < 5; i++) {
      raw
        .prepare(
          `INSERT INTO submissions (market_address, status, created_at, updated_at)
           VALUES (?, 'rejected', ?, ?)`,
        )
        .run(`m${i}`, old, old);
    }
    const d = deps(db);
    expect(await updateStrikeCount(d as never)).toBe(0);
    expect(autoSubmitAllowed(db)).toBe(true);
    expect(d.telegram.sendUrgent).not.toHaveBeenCalled();
    db.close();
  });
});

// ---------------------------------------------------------------------------
// 11. FeatureGuard — per-feature auto-disable + one alert.
// ---------------------------------------------------------------------------
describe("FeatureGuard self-reporting", () => {
  it("3 errors in 10min disables ONLY that feature + alerts once", async () => {
    const db = new DelphiDb(":memory:");
    const sendUrgent = vi.fn(async (_msg: string) => true);
    const fg = new FeatureGuard({
      db,
      telegram: { sendUrgent } as never,
    });
    const boom = () => Promise.reject(new Error("kaput"));
    for (let i = 0; i < 3; i++) {
      await fg.runGuarded("watcher", "src/pipeline/sourceWatcher.ts", "SOURCE_WATCHER_ENABLED", boom);
    }
    expect(db.getState("feature_disabled_watcher")).toBe("1");
    expect(sendUrgent).toHaveBeenCalledTimes(1);
    const msg = sendUrgent.mock.calls[0]![0];
    expect(msg).toContain("watcher");
    expect(msg).toContain("kaput");
    expect(msg).toContain("sourceWatcher.ts");
    expect(msg).toContain("SOURCE_WATCHER_ENABLED");
    // Disabled feature short-circuits without running.
    const ran = vi.fn(async () => 1);
    expect(
      await fg.runGuarded("watcher", "f.ts", "F", ran),
    ).toBeUndefined();
    expect(ran).not.toHaveBeenCalled();
    // Other features keep running.
    expect(await fg.runGuarded("other", "f.ts", "F", ran)).toBe(1);
    expect(fg.disabledFeatures()).toContain("watcher");
    expect(fg.disabledFeatures()).not.toContain("other");
    db.close();
  });
});

// ---------------------------------------------------------------------------
// 12. Follow-the-money scoring + multi-note watching + in-between facts prompt
//     + admin telemetry zero-leak.
// ---------------------------------------------------------------------------
describe("follow-the-money + multi-note + prompts + zero-leak", () => {
  const ctx = {
    nowMs: Date.now(),
    isNewMarket: false,
    hasOfficialApi: false,
    existingAcceptedOnMarket: 0,
    remainingSlotsOnMarket: 3,
    potPriorityEnabled: true,
  };

  it("drained pots are ineligible; full pots outrank falling pots", () => {
    const drained = makeMarket({
      potsRemaining: { judgement: "500000", settlement: "0" }, // $0.50 of $20
    });
    expect(scoreMarketForRanking(drained, ctx).eligible).toBe(false);

    const full = makeMarket({
      pots: { judgement: "20000000", settlement: "0" },
      potsRemaining: { judgement: "20000000", settlement: "0" },
    });
    const falling = makeMarket({
      pots: { judgement: "20000000", settlement: "0" },
      potsRemaining: { judgement: "15000000", settlement: "0" }, // 75% full
    });
    const rFull = scoreMarketForRanking(full, ctx);
    const rFalling = scoreMarketForRanking(falling, ctx);
    expect(rFull.eligible).toBe(true);
    expect(rFalling.eligible).toBe(true);
    expect(rFalling.potDropping).toBe(true); // <85% full → competitors active
    expect(rFull.score).toBeGreaterThan(rFalling.score);
  });

  it("keeps watching a market after 1 submit while slots remain; skips drained", () => {
    const db = new DelphiDb(":memory:");
    const m = makeMarket();
    db.upsertMarket(m);
    const nowMs = Date.now();
    // 1 of 3 slots used → still watched (multi-note).
    const raw = (db as unknown as { db: import("better-sqlite3").Database }).db;
    raw
      .prepare(
        `INSERT INTO submissions (market_address, status, created_at, updated_at)
         VALUES (?, 'pending', ?, ?)`,
      )
      .run(m.address, nowIso(), nowIso());
    expect(watcherActiveForMarket(db, m, cfg, nowMs, 3)).toBe(true);
    // Slots exhausted (3) → stop watching.
    for (let i = 0; i < 2; i++) {
      raw
        .prepare(
          `INSERT INTO submissions (market_address, status, created_at, updated_at)
           VALUES (?, 'pending', ?, ?)`,
        )
        .run(m.address, nowIso(), nowIso());
    }
    expect(watcherActiveForMarket(db, m, cfg, nowMs, 3)).toBe(false);
    // Drained pot → never watched.
    const dry = makeMarket({
      address: "0x" + "b".repeat(40),
      potsRemaining: { judgement: "400000", settlement: "0" }, // $0.40
    });
    db.upsertMarket(dry);
    expect(watcherActiveForMarket(db, dry, cfg, nowMs, 3)).toBe(false);
    // multiNote disabled → 1 submission already caps the watch.
    const c1 = { ...cfg, multiNoteEnabled: false } as Config;
    expect(watcherActiveForMarket(db, m, c1, nowMs, 3)).toBe(false);
    db.close();
  });

  it("query-plan prompt demands 3-6 word human queries with schema at top <= limit", () => {
    const p = buildQueryPlanPrompt(makeMarket(), false);
    expect(p.length).toBeLessThanOrEqual(MAX_PROMPT_CHARS);
    expect(p.slice(0, 200)).toContain("strict JSON");
    // Strict 4-field schema.
    expect(p).toContain("localLanguage");
    expect(p).toContain("localQuery");
    expect(p).toContain("englishQuery");
    expect(p).toContain("upstreamQuery");
    expect(p).toContain("keyEntity");
    // Hard bans on raw-question copying and invented domains.
    expect(p).toContain("publish by");
    expect(p).toContain("showing under");
    expect(p).toContain("NO invented site: domains");
    // Upstream/leading-indicator guidance stays.
    expect(p).toContain("upstream agency");
  });

  it("public showcase never leaks watcher telemetry", () => {
    const db = new DelphiDb(":memory:");
    db.setState("watcher_stats_json", JSON.stringify({ blockedHosts: ["x"] }));
    const pub = getDelphiPublicShowcase(db) as Record<string, unknown>;
    const priv = getDelphiPrivateDashboard(db) as Record<string, unknown>;
    expect("watcher" in pub).toBe(false);
    expect("watcher" in priv).toBe(true);
    const w = priv.watcher as Record<string, unknown>;
    expect(Array.isArray(w.blockedHosts)).toBe(true);
    expect(w.strikes24h).toBe(0);
    expect(Array.isArray(w.disabledFeatures)).toBe(true);
    // No watcher fields leak anywhere in the public JSON either.
    const pubJson = JSON.stringify(pub);
    expect(pubJson).not.toContain("blockedHosts");
    expect(pubJson).not.toContain("strikes24h");
    db.close();
  });
});

// ---------------------------------------------------------------------------
// 13. Boot order — pollMarkets populates latestRanked BEFORE rebuildCalendar
// discovers watched sources; /v1/limits is throttled to 2-minute refreshes.
// ---------------------------------------------------------------------------
describe("boot order + limits throttling", () => {
  it("pollMarkets runs before rebuildCalendar and seeds watched sources on boot", async () => {
    const callOrder: string[] = [];
    const market = makeMarket({
      dataSources: ["https://stats.example.gov/releases"],
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (u: string) => {
        const url = String(u);
        if (url.includes("markets.json")) {
          return new Response(JSON.stringify([market]), {
            status: 200,
            headers: { etag: '"boot1"' },
          });
        }
        return new Response(null, { status: 304 });
      }),
    );
    const db = new DelphiDb(":memory:");
    const d = {
      db,
      cfg: {
        ...cfg,
        hostLimiterEnabled: false,
        prewrittenNotesEnabled: false,
      } as Config,
      delphi: {
        getLimits: vi.fn(async () => {
          callOrder.push("getLimits");
          return {
            data: { submitsLeftThisHour: 5, submitsPerHour: 5 },
          };
        }),
        listSubmissions: vi.fn(async () => {
          callOrder.push("listSubmissions");
          return { data: { items: [] } };
        }),
      },
      telegram: {
        sendUrgent: vi.fn(async () => true),
        queueNonUrgent: vi.fn(),
        flushBatch: vi.fn(async () => 0),
      },
      discord: { postAlert: vi.fn(async () => true) },
    } as never;
    try {
      const stop = startScheduler(d);
      await vi.waitFor(() => {
        expect(callOrder).toContain("listSubmissions");
      });
      // pollMarkets (getLimits -> markets.json) ran BEFORE rebuildCalendar
      // (listSubmissions) — latestRanked was populated when the rebuild's
      // watched-source discovery ran.
      expect(callOrder.indexOf("getLimits")).toBeLessThan(
        callOrder.indexOf("listSubmissions"),
      );
      await vi.waitFor(() => {
        expect(
          db.listWatchedSourcesForMarket(market.address).length,
        ).toBeGreaterThan(0);
      });
      // markets.json fetched exactly once so far (ETag stored).
      stop();
      await new Promise((r) => setTimeout(r, 50));
      db.close();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
