import { describe, expect, it, vi } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Config } from "../src/config/env.js";
import { DelphiDb } from "../src/db/sqlite.js";
import {
  HostGuard,
  HONEST_BOT_HEADERS,
} from "../src/sources/hostGuard.js";
import {
  discoverWatchedSourcesForMarket,
  isNoisyMediaHost,
  officialFeedsForUrl,
  pollWatchedSources,
} from "../src/pipeline/sourceWatcher.js";
import {
  buildHostSummaryMessage,
  runHostAlerting,
} from "../src/scheduler.js";
import { makeMarket } from "./helpers.js";

// Controllable clock — HostGuard spacing/backoff math all runs on nowFn.
let nowMs = 1_700_000_000_000;
const nowFn = () => nowMs;
const nowIso = () => new Date(nowMs).toISOString();
const okRes = () =>
  new Response("{}", {
    status: 200,
    headers: { "content-type": "application/json" },
  });
const guard = (db?: DelphiDb, fetchFn?: ReturnType<typeof vi.fn>) =>
  new HostGuard(
    { minSpacingMs: 0, ...(db ? { db } : {}) },
    (fetchFn ?? vi.fn(async () => okRes())) as never,
    nowFn,
  );

describe("adaptive per-host pacing", () => {
  it("adapts UP: 60s → 30s after 5m clean, → 15s only for APIs/feeds, documented floors hold", async () => {
    const g = guard();
    const page = "https://plain.example/page";
    const api = "https://fastapi.example/api";
    const est = "https://api.riigikogu.ee/api/votings";

    const iv = (url: string, kind: string) =>
      g.effectivePollIntervalMs(url, kind, false);

    await g.fetch(page, {}, { kind: "page" });
    await g.fetch(api, {}, { kind: "api" });
    await g.fetch(est, {}, { kind: "api" });
    expect(iv(page, "page")).toBe(60_000);
    expect(iv(api, "api")).toBe(60_000);

    // +6m clean → all step 60s → 30s (riigikogu holds 60s floor).
    nowMs += 6 * 60_000;
    await g.fetch(page, {}, { kind: "page" });
    await g.fetch(api, {}, { kind: "api" });
    await g.fetch(est, {}, { kind: "api" });
    expect(iv(page, "page")).toBe(30_000);
    expect(iv(api, "api")).toBe(30_000);
    expect(iv(est, "api")).toBe(60_000);

    // +6m more clean → api drops to 15s; page holds 30s floor, riigikogu 60s floor.
    nowMs += 6 * 60_000;
    await g.fetch(page, {}, { kind: "page" });
    await g.fetch(api, {}, { kind: "api" });
    await g.fetch(est, {}, { kind: "api" });
    expect(iv(page, "page")).toBe(30_000);
    expect(iv(api, "api")).toBe(15_000);
    expect(iv(est, "api")).toBe(60_000); // documented riigikogu floor
  });

  it("adapts DOWN: 429/403/slow double the interval, obey Retry-After, hold 5m, lose burst tolerance", async () => {
    const fetchFn = vi.fn(async () => okRes());
    const g = guard(undefined, fetchFn);

    // --- 429 + Retry-After on a fresh host ---
    const rl = "https://rl.example/x";
    fetchFn.mockResolvedValueOnce(
      new Response("busy", { status: 429, headers: { "Retry-After": "120" } }),
    );
    await g.fetch(rl, {}, { kind: "api" });
    expect(g.effectivePollIntervalMs(rl, "api", false)).toBe(120_000);
    const r = await g.fetch(rl, {}, { kind: "api" });
    expect(r.skipped).toBe("backed_off");
    expect(r.retryAfterMs).toBe(120_000);

    // Backoff over but 5m hold still active → no promotion.
    nowMs += 130_000;
    await g.fetch(rl, {}, { kind: "api" });
    expect(g.effectivePollIntervalMs(rl, "api", false)).toBe(120_000);

    // After hold + 5m clean → promotes back down.
    nowMs += 11 * 60_000;
    await g.fetch(rl, {}, { kind: "api" });
    expect(g.effectivePollIntervalMs(rl, "api", false)).toBe(60_000);

    // --- 403 → waf_block, double, kill burst ---
    const db = new DelphiDb(":memory:");
    const f2 = vi.fn(async () => okRes());
    const g2 = guard(db, f2);
    const waf = "https://waf.example/x";
    await g2.fetch(waf, {}, { kind: "page" });
    nowMs += 6 * 60_000;
    await g2.fetch(waf, {}, { kind: "page" }); // → 30s, burstTolerant
    expect(g2.effectivePollIntervalMs(waf, "page", true)).toBe(12_000);
    nowMs += 2_000;
    f2.mockResolvedValueOnce(new Response("denied", { status: 403 }));
    const res403 = await g2.fetch(waf, {}, { kind: "page" });
    expect(res403.blocked).toBe(true);
    expect(g2.effectivePollIntervalMs(waf, "page", false)).toBe(60_000);
    expect(g2.effectivePollIntervalMs(waf, "page", true)).not.toBe(12_000);
    expect(db.getHostPacing("waf.example")?.last_cause).toBe("waf_block");

    // --- slow (>10s) 200 → also doubles (6-7s transatlantic APIs are normal) ---
    const slow = "https://slow.example/x";
    const g3 = guard(
      undefined,
      vi.fn(async () => {
        nowMs += 11_000;
        return okRes();
      }),
    );
    await g3.fetch(slow, {}, { kind: "page" });
    expect(g3.effectivePollIntervalMs(slow, "page", false)).toBe(120_000);
  });

  it("persists learned speed + burst tolerance across guard restarts via SQLite", async () => {
    const db = new DelphiDb(":memory:");
    const h = "https://persist.example/x";
    const g1 = guard(db);
    await g1.fetch(h, {}, { kind: "page" });
    nowMs += 6 * 60_000;
    await g1.fetch(h, {}, { kind: "page" });
    expect(db.getHostPacing("persist.example")?.interval_ms).toBe(30_000);
    expect(db.getHostPacing("persist.example")?.burst_tolerant).toBe(1);

    const g2 = guard(db, vi.fn(async () => okRes()));
    expect(g2.effectivePollIntervalMs(h, "page", false)).toBe(30_000);
    expect(g2.effectivePollIntervalMs(h, "page", true)).toBe(12_000);
  });

  it("burst gives 12s only to burst-tolerant hosts; intolerant hosts keep safe speed", async () => {
    const db = new DelphiDb(":memory:");
    const g = guard(db);
    const calm = "https://calm.example/x";
    await g.fetch(calm, {}, { kind: "api" });
    nowMs += 6 * 60_000;
    await g.fetch(calm, {}, { kind: "api" }); // → 30s + burstTolerant

    expect(g.effectivePollIntervalMs(calm, "api", true)).toBe(12_000);
    // Fresh/intolerant host: burst falls back to learned speed, never hammered.
    expect(g.effectivePollIntervalMs("https://raw.example/x", "api", true)).toBe(
      60_000,
    );
    // Post-cutoff (inBurst=false): plain learned interval, never burst.
    expect(g.effectivePollIntervalMs(calm, "api", false)).toBe(30_000);
  });
});

describe("official feeds first + dead-url rediscovery", () => {
  it("maps watched URLs to official APIs/feeds and orders them before HTML", () => {
    expect(
      officialFeedsForUrl("https://www.ibge.gov.br/x")[0]!.url,
    ).toContain("servicodados.ibge.gov.br");
    const metar = officialFeedsForUrl(
      "https://aviationweather.gov/metar",
      makeMarket({ question: "Will visibility at KJFK drop below 1 mile?" }),
    )[0];
    expect(metar?.url).toContain("ids=KJFK");
    expect(
      officialFeedsForUrl("https://www.usda.gov/x").map((f) => f.kind),
    ).toContain("rss");
    expect(
      officialFeedsForUrl("https://www.toronto.ca/x").map((f) => f.url),
    ).toEqual(
      expect.arrayContaining([expect.stringContaining("toronto.ca/feed")]),
    );
    expect(officialFeedsForUrl("https://go.dev/dl")[0]!.url).toContain(
      "mode=json",
    );
    expect(
      officialFeedsForUrl("https://github.com/golang/go").map((f) => f.url),
    ).toEqual([
      "https://api.github.com/repos/golang/go/git/matching-refs/tags/v",
      "https://api.github.com/repos/golang/go/releases?per_page=10",
      "https://github.com/golang/go/releases.atom",
      "https://api.github.com/repos/golang/go/pulls?state=closed&sort=updated&direction=desc&per_page=10",
    ]);
    expect(
      officialFeedsForUrl(
        "https://www.legifrance.gouv.fr/x",
      )[0]!.url,
    ).toContain("senat.fr");
    expect(officialFeedsForUrl("https://plain.site/x")).toEqual([]);

    // Feed-first ordering in discovery.
    const db = new DelphiDb(":memory:");
    const m = makeMarket({
      dataSources: ["https://www.ibge.gov.br/noticias"],
    });
    const kept = discoverWatchedSourcesForMarket(m, db);
    expect(kept[0]).toContain("servicodados.ibge.gov.br");
    expect(kept).toContain("https://www.ibge.gov.br/noticias");
    const rows = db.listWatchedSourcesForMarket(m.address);
    expect(rows.find((r) => r.url.includes("servicodados"))?.kind).toBe("api");
    expect(
      isNoisyMediaHost("https://mutualart.com/x") &&
        isNoisyMediaHost("https://liquipedia.net/x") &&
        isNoisyMediaHost("https://news.err.ee/x"),
    ).toBe(true);
  });

  it("404 auto-rediscovers the official feed and deletes the dead row", async () => {
    const db = new DelphiDb(":memory:");
    const m = makeMarket({
      dataSources: ["https://www.ibge.gov.br/gone"],
    });
    db.upsertMarket(m);
    db.upsertWatchedSource({
      marketAddress: m.address,
      url: "https://www.ibge.gov.br/gone",
      kind: "page",
    });
    const feed = "https://servicodados.ibge.gov.br/api/v3/noticias/?qtd=10";
    const g = {
      fetch: vi.fn(async (url: string) =>
        url === feed
          ? {
              ok: true,
              status: 200,
              text: JSON.stringify([{ id: 1 }]),
              headers: new Headers(),
            }
          : { ok: false, status: 404, reason: "wrong_url" },
      ),
    } as never;
    await pollWatchedSources(db, [m], {
      cfg: { dryRun: true } as Config,
      guard: g,
      nowMs,
    });
    const urls = db
      .listWatchedSourcesForMarket(m.address)
      .map((r) => r.url);
    expect(urls).toContain(feed);
    expect(urls).not.toContain("https://www.ibge.gov.br/gone");
  });
});

describe("honest headers + WAF detection", () => {
  it("sends CGResearchBot identity headers and preserves caller headers", async () => {
    const fetchFn = vi.fn(
      async (_url: string, _init?: RequestInit) => okRes(),
    );
    const g = guard(undefined, fetchFn);
    await g.fetch(
      "https://hdr.example/x",
      { headers: { "If-None-Match": '"e1"' } },
      { kind: "page" },
    );
    const init = fetchFn.mock.calls[0]![1] as RequestInit;
    const h = new Headers(init.headers);
    expect(h.get("User-Agent")).toBe(
      "CGResearchBot/1.0 (+https://hackathon.creativegrace.tech/delphi)",
    );
    for (const k of Object.keys(HONEST_BOT_HEADERS)) {
      expect(h.get(k)).toBeTruthy();
    }
    expect(h.get("If-None-Match")).toBe('"e1"');
  });

  it("cf-mitigated: challenge on a 200 is a waf_block and slows the host", async () => {
    const big = "x".repeat(300_000); // eScribe challenge pages are huge
    const g = guard(
      undefined,
      vi.fn(async () =>
        new Response(big, {
          status: 200,
          headers: { "cf-mitigated": "challenge" },
        }),
      ),
    );
    const r = await g.fetch("https://cflarge.example/x", {}, { kind: "page" });
    expect(r.blocked).toBe(true);
    expect(r.reason).toBe("waf_challenge");
    expect(
      g.effectivePollIntervalMs("https://cflarge.example/x", "page", false),
    ).toBe(120_000);
  });
});

describe("host alerting", () => {
  it("dedupes >1h alerts to 1/host/6h, pings recovery, and summarizes every 3h", async () => {
    const db = new DelphiDb(":memory:");
    const sendUrgent = vi.fn(async (_msg: string) => true);
    const deps = { db, telegram: { sendUrgent } } as never;
    const fetchFn = vi.fn(async () => new Response("no", { status: 403 }));
    const g = guard(db, fetchFn);
    const host = "wafhost.example";

    // Three 403s → blockedUntil stair-steps to t0+115m (blockMs 15→30→60).
    await g.fetch(`https://${host}/x`, {}, { kind: "page" });
    nowMs += 20 * 60_000;
    await g.fetch(`https://${host}/x`, {}, { kind: "page" });
    nowMs += 35 * 60_000;
    await g.fetch(`https://${host}/x`, {}, { kind: "page" });

    // t0+70m: still blocked (until t0+115m), blocked >1h → individual + summary.
    nowMs += 15 * 60_000;
    await runHostAlerting(deps, g);
    const msgs = sendUrgent.mock.calls.map((c) => c[0] as string);
    const indiv = msgs.filter((m) => m.includes("Host blocked >1h"));
    expect(indiv).toHaveLength(1);
    expect(indiv[0]).toContain(host);
    expect(indiv[0]).toContain("waf_block");
    expect(msgs.filter((m) => m.includes("3h summary"))).toHaveLength(1);

    // Immediate re-run: deduped, zero new alerts.
    await runHostAlerting(deps, g);
    expect(sendUrgent).toHaveBeenCalledTimes(2);

    // Past blockedUntil (t0+115m) → clean 200 → recovery ping.
    nowMs += 50 * 60_000;
    fetchFn.mockResolvedValueOnce(okRes());
    await g.fetch(`https://${host}/x`, {}, { kind: "page" });
    await runHostAlerting(deps, g);
    const rec = sendUrgent.mock.calls
      .map((c) => c[0] as string)
      .filter((m) => m.includes("Host recovered"));
    expect(rec).toHaveLength(1);
    expect(rec[0]).toContain(host);
  });

  it("buildHostSummaryMessage lists blocked causes + covering feeds + recoveries", () => {
    const msg = buildHostSummaryMessage({
      blocked: [
        {
          host: "a.example",
          cause: "rate_limited",
          blockedSinceMs: nowMs - 3600e3,
          intervalMs: 240_000,
        },
      ],
      recovered: [
        { host: "b.example", intervalMs: 60_000, recoveredAt: nowMs },
      ],
      coveringByHost: { "a.example": "https://feed.example/rss" },
    });
    expect(msg).toContain("a.example — rate_limited");
    expect(msg).toContain("covered by https://feed.example/rss");
    expect(msg).toContain("b.example recovered — polling every 60s");
  });
});

describe("cleanup regression", () => {
  it("no legacy fixed watcher interval remains in src/", () => {
    const walk = (dir: string): string[] =>
      readdirSync(dir).flatMap((f) => {
        const p = join(dir, f);
        return statSync(p).isDirectory() ? walk(p) : p.endsWith(".ts") ? [p] : [];
      });
    const offenders: string[] = [];
    for (const f of walk(join(__dirname, "..", "src"))) {
      if (readFileSync(f, "utf8").includes("WATCH_NORMAL_INTERVAL_MS")) {
        offenders.push(f);
      }
    }
    expect(offenders).toEqual([]);
  });
});

describe("recovery step-down (Bug 1)", () => {
  it("a recovered host's interval steps back DOWN, clears the hold, and keeps promoting every 30m clean", async () => {
    const db = new DelphiDb(":memory:");
    const fetchFn = vi.fn(async () => new Response("no", { status: 403 }));
    const g = guard(db, fetchFn);
    const api = "https://oscillate.example/api/data";
    const iv = () => g.effectivePollIntervalMs(api, "api", false);

    // Three 403 episodes stair-step the learned interval 60s → 300s cap (never 960s/1800s).
    await g.fetch(api, {}, { kind: "api" }); // blocked 15m
    nowMs += 20 * 60_000;
    await g.fetch(api, {}, { kind: "api" }); // blocked 30m
    nowMs += 35 * 60_000;
    await g.fetch(api, {}, { kind: "api" }); // blocked 60m
    expect(iv()).toBe(300_000);

    // Clean 200 past blockedUntil → RECOVERY: 300s halves to 150s, hold
    // cleared, cleanSince restarted — never stuck at the inflated interval.
    nowMs += 65 * 60_000;
    fetchFn.mockResolvedValueOnce(okRes());
    const r = await g.fetch(api, {}, { kind: "api" });
    expect(r.ok).toBe(true);
    expect(iv()).toBe(150_000);
    const rec = g.drainRecoveredHosts();
    expect(rec).toHaveLength(1);
    expect(rec[0]!.host).toBe("oscillate.example");
    const pacing = db.getHostPacing("oscillate.example")!;
    expect(pacing.interval_ms).toBe(150_000);
    expect(pacing.hold_until_ms).toBe(0);
    expect(pacing.clean_since_ms).toBe(nowMs);

    // 5m clean keeps stepping it down toward the 15s API floor.
    fetchFn.mockResolvedValue(okRes()); // host stays clean from here
    nowMs += 6 * 60_000;
    await g.fetch(api, {}, { kind: "api" });
    expect(iv()).toBe(75_000);
    nowMs += 6 * 60_000;
    await g.fetch(api, {}, { kind: "api" });
    expect(iv()).toBe(37_500);
    nowMs += 6 * 60_000;
    await g.fetch(api, {}, { kind: "api" });
    expect(iv()).toBe(18_750);

    // A host slowed only to 120s resets straight to the 60s initial.
    const p2 = "https://mild.example/page";
    fetchFn.mockResolvedValueOnce(new Response("no", { status: 403 }));
    await g.fetch(p2, {}, { kind: "page" }); // 60 → 120, blocked 15m
    nowMs += 20 * 60_000;
    fetchFn.mockResolvedValueOnce(okRes());
    await g.fetch(p2, {}, { kind: "page" });
    expect(g.effectivePollIntervalMs(p2, "page", false)).toBe(60_000);
  });

  it("a 6-7s transatlantic response is NOT flagged as server_down", async () => {
    const fetchFn = vi.fn(async () => {
      nowMs += 6_500; // aviationweather.gov / IBGE / USDA latency
      return okRes();
    });
    const g = guard(undefined, fetchFn);
    const u = "https://slowgov.example/api/x";
    const r = await g.fetch(u, {}, { kind: "api" });
    expect(r.ok).toBe(true);
    // Clean — interval stays at the 60s initial instead of doubling to 120s.
    expect(g.effectivePollIntervalMs(u, "api", false)).toBe(60_000);
  });
});

describe("healthy feed protects same-host page (Bug 1)", () => {
  const mk = (db: DelphiDb) => {
    const m = makeMarket();
    db.upsertMarket(m);
    db.upsertWatchedSource({
      marketAddress: m.address,
      url: "https://avwx.example/api/data/metar",
      kind: "api",
    });
    db.upsertWatchedSource({
      marketAddress: m.address,
      url: "https://avwx.example/metar/data",
      kind: "page",
    });
    const apiRow = db
      .listWatchedSourcesForMarket(m.address)
      .find((r) => r.kind === "api")!;
    db.updateWatchedSourceCheck(apiRow.id, { hash: "h1" }); // proved healthy
    return m;
  };

  it("a market with a healthy feed never fetches its HTML page rows", async () => {
    const db = new DelphiDb(":memory:");
    const m = mk(db);
    const fetchMock = vi.fn(async (url: string) =>
      url.includes("/metar/data")
        ? { ok: false, status: 403, blocked: true, reason: "waf_block" }
        : { ok: true, status: 200, text: "{}", headers: new Headers() });
    const g = {
      fetch: fetchMock,
      isHostCooling: vi.fn(() => false),
      effectivePollIntervalMs: vi.fn(() => 0),
    } as never;
    await pollWatchedSources(db, [m], {
      cfg: { dryRun: true } as Config,
      guard: g,
      nowMs: Date.now(), // last_checked_at was stamped with real time
    });
    const fetched = fetchMock.mock.calls.map((c) => c[0] as string);
    expect(fetched).toContain("https://avwx.example/api/data/metar");
    expect(fetched).not.toContain("https://avwx.example/metar/data");
  });

  it("a 403 page row self-deletes while a same-host feed stays healthy", async () => {
    const db = new DelphiDb(":memory:");
    const m = mk(db);
    // Host cooling → hasHealthyFeed false → the page still gets polled (the
    // live aviationweather case); its 403 must delete it, not re-block the API.
    const g = {
      fetch: vi.fn(async (url: string) =>
        url.includes("/metar/data")
          ? { ok: false, status: 403, blocked: true, reason: "waf_block" }
          : { ok: false, skipped: "host_blocked" }),
      isHostCooling: vi.fn(() => true),
      effectivePollIntervalMs: vi.fn(() => 0),
    } as never;
    await pollWatchedSources(db, [m], {
      cfg: { dryRun: true } as Config,
      guard: g,
      nowMs: Date.now(), // last_checked_at was stamped with real time
    });
    const urls = db
      .listWatchedSourcesForMarket(m.address)
      .map((r) => r.url);
    expect(urls).toContain("https://avwx.example/api/data/metar");
    expect(urls).not.toContain("https://avwx.example/metar/data");
  });
});

describe("recovery alert dedupe (Bug 1)", () => {
  it("oscillating block→clean→block→clean sends only ONE Host recovered alert per 6h", async () => {
    const db = new DelphiDb(":memory:");
    const sendUrgent = vi.fn(async (_m: string) => true);
    const deps = { db, telegram: { sendUrgent } } as never;
    const fetchFn = vi.fn(async () => okRes());
    const g = guard(db, fetchFn);
    const url = "https://flipflop.example/x";
    const block = async () => {
      fetchFn.mockResolvedValueOnce(new Response("no", { status: 403 }));
      await g.fetch(url, {}, { kind: "page" });
    };
    const recover = async () => {
      fetchFn.mockResolvedValueOnce(okRes());
      await g.fetch(url, {}, { kind: "page" });
    };

    // Episode 1: blocked 15m → recover → first (and only) alert.
    await block();
    nowMs += 20 * 60_000;
    await recover();
    await runHostAlerting(deps, g);
    // Episode 2: re-blocked 30m → recover → inside the 6h cooldown → deduped.
    await block();
    nowMs += 35 * 60_000;
    await recover();
    await runHostAlerting(deps, g);
    // Episode 3: re-blocked 60m → recover → still deduped.
    await block();
    nowMs += 65 * 60_000;
    await recover();
    await runHostAlerting(deps, g);

    const rec = sendUrgent.mock.calls
      .map((c) => c[0] as string)
      .filter((m) => m.includes("Host recovered"));
    expect(rec).toHaveLength(1);
    expect(rec[0]).toContain("flipflop.example");
  });
});
