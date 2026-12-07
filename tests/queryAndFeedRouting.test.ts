import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DelphiDb } from "../src/db/sqlite.js";
import type { Config } from "../src/config/env.js";
import type { MarketRanking } from "../src/types.js";
import {
  isDirectFeedMarket,
  isPureDirectFeedMarket,
} from "../src/sources/officialApis.js";
import {
  validateSearchQuery,
  verifiedSiteDomainsForMarket,
} from "../src/sources/search.js";
import { makeMarket } from "./helpers.js";

// Mock ONLY the two network primitives — domain gates stay real.
const mockSearchWeb = vi.fn();
const mockFetchSanitizedPage = vi.fn();
vi.mock("../src/sources/search.js", async (importOriginal) => {
  const orig =
    await importOriginal<typeof import("../src/sources/search.js")>();
  return {
    ...orig,
    searchWeb: (...a: unknown[]) => mockSearchWeb(...a),
    fetchSanitizedPage: (...a: unknown[]) => mockFetchSanitizedPage(...a),
  };
});
import {
  followThroughToOfficialSource,
  resolveMarketQueryPlan,
  runResearchCycle,
} from "../src/pipeline/researcher.js";
import { discoverWatchedSourcesForMarket } from "../src/pipeline/sourceWatcher.js";

const artifactsDir = mkdtempSync(join(tmpdir(), "qfr-"));
const cfgStub = (over: Partial<Config> = {}) =>
  ({ dryRun: true, artifactsDir, ...over }) as Config;
const rankingStub = (over: Partial<MarketRanking> = {}): MarketRanking => ({
  eligible: true,
  score: 10,
  priorityTier: 1,
  isNewMarket: false,
  isUrgentCutoff: false,
  hoursToCutoff: 48,
  judgementRemainingUsd: 10,
  ...over,
});

afterEach(() => {
  vi.unstubAllGlobals();
  mockSearchWeb.mockReset();
  mockFetchSanitizedPage.mockReset();
});

// ===========================================================================
// (a) Zero invented site: domains — anywhere.
// ===========================================================================
describe("no invented domains", () => {
  const metarMarket = () =>
    makeMarket({
      question:
        "Will the METAR for Warsaw Chopin (EPWA) report under 23.0 F?",
      dataSources: [],
    });

  it("followThroughToOfficialSource never targets an invented .com", async () => {
    const ft = await followThroughToOfficialSource(
      metarMarket(),
      {
        claim: "METAR temperature fell",
        sourceUrl: "https://news.example.com/a",
      },
      { db: new DelphiDb(":memory:"), cfg: cfgStub() } as never,
    );
    // No verified hosts -> no follow-through at all.
    expect(ft).toBeNull();
    for (const call of mockSearchWeb.mock.calls) {
      expect(String(call[0])).not.toContain("utcmetarforwarsawchopin");
      expect(String(call[0])).not.toMatch(/site:\S*chopin/i);
    }
  });

  it("discoverWatchedSourcesForMarket never watches an invented .com", () => {
    const db = new DelphiDb(":memory:");
    const urls = discoverWatchedSourcesForMarket(metarMarket(), db);
    expect(urls.every((u) => !/warsawchopin|metarfor/i.test(u))).toBe(true);
    expect(urls.every((u) => !u.includes(".com/") || /^\S*\.com/.test(u))).toBe(
      true,
    );
    db.close();
  });

  it("verifiedSiteDomainsForMarket only yields declared registrable domains", () => {
    const m = makeMarket({
      dataSources: [
        "https://www.riigikogu.ee/tegevus/eelnoud",
        "https://en.wikipedia.org/wiki/X",
        "not-a-url",
      ],
    });
    const d = verifiedSiteDomainsForMarket(m, "https://nodejs.org/dist/");
    expect(d.has("riigikogu.ee")).toBe(true);
    expect(d.has("nodejs.org")).toBe(true);
    // wiki/aggregator junk never becomes a site: scope.
    expect(d.has("wikipedia.org")).toBe(false);
    expect(d.size).toBe(2);
  });
});

// ===========================================================================
// (b) Hard query validator.
// ===========================================================================
describe("validateSearchQuery", () => {
  const allowed = new Set(["riigikogu.ee", "bundestag.de"]);

  it("rejects raw-question garbage", () => {
    const bad = [
      "Will the USDM publish by Dec 10?",
      "USDM publish by Dec 10, 2026 20:30 UTC its Dec 8 map showing under 15.7% of Illi",
      "showing under 15.7 of Illinois",
      "above 23.0",
      "temp at least 42",
      "Kp or higher",
      "Warsaw METAR 2026-12-10",
      "report 20:30 utc",
      "temperature per the nws",
      "one",
      "a b c d e f g h i",
      "KJFK temp trend...",
      "unterminated \"quote fragment",
      "",
    ];
    for (const q of bad) expect(validateSearchQuery(q, allowed)).toBeNull();
  });

  it("accepts crisp 3-6 word queries", () => {
    const good = [
      "Argentina trigo 2026/27 Bolsa de Cereales",
      "Bundestag 21/8869 Pflegeneuordnungsgesetz",
      "Rosario Grain Exchange Argentina wheat 2026",
      "Banxico encuesta INPC noviembre 2026",
      "Warsaw Chopin METAR December",
      "USDM Illinois drought December",
    ];
    for (const q of good) {
      expect(validateSearchQuery(q, allowed)).toBe(q);
    }
  });

  it("rejects unverified site: domains, allows declared ones", () => {
    expect(
      validateSearchQuery("site:utcmetarforwarsawchopin.com EPWA temp", allowed),
    ).toBeNull();
    // ANY site: is rejected when no allowed set exists.
    expect(validateSearchQuery("site:reuters.com oil price")).toBeNull();
    expect(validateSearchQuery("site:reuters.com oil price", new Set())).toBeNull();
    // Declared domain + its subdomains pass.
    expect(
      validateSearchQuery("site:riigikogu.ee seadus 123", allowed),
    ).toBe("site:riigikogu.ee seadus 123");
    expect(
      validateSearchQuery("site:dserver.bundestag.de Drucksache 21/8869", allowed),
    ).toBe("site:dserver.bundestag.de Drucksache 21/8869");
  });
});

// ===========================================================================
// (c) 6h SQLite query plan cache + free-only LLM planner.
// ===========================================================================
describe("resolveMarketQueryPlan cache + free-only LLM", () => {
  const market = () =>
    makeMarket({
      question:
        "Will Argentina's wheat production for 2026/27 exceed 21 million tonnes?",
      dataSources: ["https://www.bolsadecereales.com/"],
    });

  it("second call within 6h makes 0 LLM calls", async () => {
    const db = new DelphiDb(":memory:");
    const writeFreeJson = vi.fn(async () => ({
      data: {
        localLanguage: "es",
        localQuery: "Argentina trigo 2026/27 Bolsa de Cereales",
        englishQuery: "Argentina wheat harvest 2026",
        upstreamQuery: "Rosario Grain Exchange wheat 2026",
        keyEntity: "Argentina wheat production",
      },
      provider: "groq" as const,
    }));
    const deps = {
      db,
      cfg: cfgStub(),
      router: { writeFreeJson },
    } as never;
    const p1 = await resolveMarketQueryPlan(market(), deps, null, null);
    expect(writeFreeJson).toHaveBeenCalledTimes(1);
    expect(p1.englishQueries).toContain("Argentina wheat harvest 2026");
    expect(p1.englishQueries).toContain(
      "Rosario Grain Exchange wheat 2026",
    );
    expect(p1.localQueries).toContain(
      "Argentina trigo 2026/27 Bolsa de Cereales",
    );
    const p2 = await resolveMarketQueryPlan(market(), deps, null, null);
    expect(writeFreeJson).toHaveBeenCalledTimes(1); // cache hit
    expect(p2.englishQueries).toEqual(p1.englishQueries);
    db.close();
  });

  it("cache expires after 6h", async () => {
    const db = new DelphiDb(":memory:");
    const writeFreeJson = vi.fn(async () => ({
      data: { englishQuery: "Argentina wheat harvest 2026" },
      provider: "groq" as const,
    }));
    const deps = {
      db,
      cfg: cfgStub(),
      router: { writeFreeJson },
    } as never;
    await resolveMarketQueryPlan(market(), deps, null, null);
    // Stale entries are invisible to the reader.
    expect(
      db.getCachedQueryPlan(
        market().address,
        6 * 3600_000,
        Date.now() + 6 * 3600_000 + 1,
      ),
    ).toBeNull();
    // A real second call AFTER expiry re-plans.
    db.clearQueryPlanCache();
    await resolveMarketQueryPlan(market(), deps, null, null);
    expect(writeFreeJson).toHaveBeenCalledTimes(2);
    db.close();
  });

  it("falls back to clean 4-6 keyword queries when all free providers fail", async () => {
    const db = new DelphiDb(":memory:");
    const writeFreeJson = vi.fn(async () => {
      throw new Error("all free providers down");
    });
    const deps = {
      db,
      cfg: cfgStub(),
      router: { writeFreeJson },
    } as never;
    const plan = await resolveMarketQueryPlan(market(), deps, null, null);
    const eq = plan.englishQueries ?? [];
    expect(eq.length).toBeGreaterThanOrEqual(1);
    const fallbackAllowed = verifiedSiteDomainsForMarket(market());
    for (const q of eq) {
      // site: scopes only ever target declared dataSources domains.
      expect(validateSearchQuery(q, fallbackAllowed)).not.toBeNull();
      expect(q).not.toMatch(/will|publish by|showing under/i);
      if (/site:/i.test(q)) expect(q).toContain("bolsadecereales.com");
    }
    // LLM junk never survives validation.
    const badRouter = {
      writeFreeJson: vi.fn(async () => ({
        data: {
          englishQuery:
            "Will Argentina's wheat publish by Dec 10, 2026 20:30 UTC above 23.0",
          upstreamQuery: "site:invented-fake-domain.xyz wheat",
          localQuery: "showing under 15.7%",
        },
        provider: "groq" as const,
      })),
    };
    db.clearQueryPlanCache();
    const p2 = await resolveMarketQueryPlan(
      market(),
      { db, cfg: cfgStub(), router: badRouter } as never,
      null,
      null,
    );
    for (const q of [
      ...(p2.englishQueries ?? []),
      ...(p2.localQueries ?? []),
    ]) {
      expect(validateSearchQuery(q, verifiedSiteDomainsForMarket(market()))).not.toBeNull();
      expect(q).not.toContain("invented-fake-domain");
    }
    db.close();
  });
});

// ===========================================================================
// (d) Direct feed routing.
// ===========================================================================
describe("direct feed routing", () => {
  it("isPureDirectFeedMarket matches METAR/USDM/Wikipedia/CAISO/SWPC/GitHub", () => {
    expect(
      isPureDirectFeedMarket(
        makeMarket({
          question: "Will the METAR for Warsaw Chopin (EPWA) report under 23.0 F?",
        }),
      ),
    ).toBe("metar");
    expect(
      isPureDirectFeedMarket(
        makeMarket({
          question:
            "Will the USDM's Dec 8 map show under 15.7% of Illinois in drought?",
        }),
      ),
    ).toBe("usdm");
    expect(
      isPureDirectFeedMarket(
        makeMarket({
          question: "Will Wikipedia siteinfo show 7,000,000 articles by Dec 10?",
        }),
      ),
    ).toBe("wikipedia");
    expect(
      isPureDirectFeedMarket(
        makeMarket({
          question: "Will CAISO demand exceed 42,000 MW on December 9?",
          dataSources: ["https://www.caiso.com/"],
        }),
      ),
    ).toBe("grid-tso");
    expect(
      isPureDirectFeedMarket(
        makeMarket({
          question: "Will a geomagnetic storm (Kp index) hit 5.0 by Dec 10?",
          dataSources: ["https://www.swpc.noaa.gov/"],
        }),
      ),
    ).toBe("swpc");
    expect(
      isPureDirectFeedMarket(
        makeMarket({
          question: "Will nodejs/node release v24.2.0 on GitHub by Dec 10?",
          dataSources: ["https://github.com/nodejs/node"],
        }),
      ),
    ).toBe("software-release");
    // Scheduled-release (official-stats) markets are direct feeds but NOT
    // pure — upstream indicator queries still run for them.
    const stats = makeMarket({
      question: "Will UK ONS GDP for November exceed 0.2%?",
      dataSources: ["https://www.ons.gov.uk/"],
    });
    expect(isDirectFeedMarket(stats)).toBe("official-stats");
    expect(isPureDirectFeedMarket(stats)).toBeNull();
    // A plain news market is neither.
    const news = makeMarket({
      question: "Will the mayor resign by Friday?",
    });
    expect(isDirectFeedMarket(news)).toBeNull();
    expect(isPureDirectFeedMarket(news)).toBeNull();
  });

  it("fetchMetar parses the official JSON feed (EPWA)", async () => {
    const { fetchOfficialEvidence } = await import(
      "../src/sources/officialApis.js"
    );
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (String(url).includes("aviationweather.gov")) {
          // Live shape: obsTime is a Unix epoch NUMBER, reportTime ISO.
          return new Response(
            JSON.stringify([
              {
                icaoId: "EPWA",
                receiptTime: "2026-12-07T23:06:05.420Z",
                obsTime: 1796684400,
                reportTime: "2026-12-07T23:00:00.000Z",
                temp: 1,
                rawOb: "METAR EPWA 072300Z 32010KT 1",
              },
              {
                icaoId: "EPWA",
                obsTime: 1796680800,
                reportTime: "2026-12-07T22:00:00.000Z",
                temp: 0,
                rawOb: "METAR EPWA 072200Z 32010KT 0",
              },
            ]),
            { status: 200 },
          );
        }
        return new Response("{}", { status: 200 });
      }),
    );
    const db = new DelphiDb(":memory:");
    const m = makeMarket({
      question: "Will the METAR for Warsaw Chopin (EPWA) report under 23.0 F?",
    });
    const res = await fetchOfficialEvidence(m, artifactsDir, {
      db,
      cfg: cfgStub(),
    });
    expect(res.length).toBeGreaterThanOrEqual(1);
    const r = res.find((x) => x.fetcher === "metar")!;
    expect(r.sourceUrl).toContain("ids=EPWA");
    // 1°C -> 33.8°F, above the under-23 threshold -> not crossed.
    expect(r.summary).toContain("33.8");
    expect(r.summary).toContain("not met");
    // Numeric epoch parsed -> ISO, never NaN.
    expect(r.sourceUpdatedAtUtc).toBe("2026-12-07T23:00:00.000Z");
    db.close();
  });

  it("fetchUsdm parses the official JSON feed (Illinois)", async () => {
    const { fetchOfficialEvidence } = await import(
      "../src/sources/officialApis.js"
    );
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (String(url).includes("usdmdataservices.unl.edu")) {
          // Live lowercase shape; statisticsType=1 values are ALREADY
          // cumulative (d2 alone is D2–D4 = 15.76, never d2+d3+d4).
          return new Response(
            JSON.stringify([
              {
                mapDate: "2026-12-01T00:00:00",
                stateAbbreviation: "IL",
                none: 16.44,
                d0: 83.56,
                d1: 52.82,
                d2: 15.76,
                d3: 3.38,
                d4: 0.0,
                validStart: "2026-12-01T00:00:00",
                validEnd: "2026-12-07T23:59:59",
                statisticFormatID: 1,
              },
              // Older PascalCase row must still parse for map-date sort.
              {
                MapDate: "2026-11-24",
                ValidStart: "11/24/2026",
                None: 18.0,
                D0: 82.0,
                D1: 50.0,
                D2: 14.0,
                D3: 3.0,
                D4: 0,
              },
            ]),
            { status: 200 },
          );
        }
        return new Response("{}", { status: 200 });
      }),
    );
    const db = new DelphiDb(":memory:");
    const m = makeMarket({
      question:
        "Will the USDM's Dec 8 map show under 20% of Illinois in D2+ severe drought?",
      listedAt: new Date(Date.now() - 10 * 86_400_000).toISOString(),
    });
    const res = await fetchOfficialEvidence(m, artifactsDir, {
      db,
      cfg: cfgStub(),
    });
    const r = res.find((x) => x.fetcher === "usdm")!;
    expect(r).toBeDefined();
    expect(r.sourceUrl).toContain("aoi=17"); // Illinois FIPS
    // D2+ reads the cumulative tier exactly: 15.76, NOT 15.76+3.38+0=19.14
    // and NOT the old double-sum 71.96.
    expect(r.summary).toContain("15.76");
    expect(r.summary).toContain("D2+ (severe drought)");
    expect(r.summary).not.toContain("71.96");
    expect(r.mathSummary).toContain("15.76");
    db.close();
  });

  it("runResearchCycle performs 0 searchWeb calls on pure feeds", async () => {
    const db = new DelphiDb(":memory:");
    const metar = makeMarket({
      address: "0x" + "1".repeat(40),
      question: "Will the METAR for Warsaw Chopin (EPWA) report under 23.0 F?",
    });
    const usdm = makeMarket({
      address: "0x" + "2".repeat(40),
      question:
        "Will the USDM's Dec 8 map show under 15.7% of Illinois in drought?",
    });
    const wiki = makeMarket({
      address: "0x" + "3".repeat(40),
      question: "Will Wikipedia siteinfo show 7,000,000 articles by Dec 10?",
      evidenceCutoffAt: new Date(Date.now() + 5 * 3600e3).toISOString(),
    });
    for (const m of [metar, usdm, wiki]) db.upsertMarket(m);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        const u = String(url);
        if (u.includes("aviationweather.gov")) {
          return new Response(
            JSON.stringify([
              { icaoId: "EPWA", temp: -4, obsTime: new Date().toISOString() },
            ]),
            { status: 200 },
          );
        }
        if (u.includes("usdmdataservices.unl.edu")) {
          return new Response(
            JSON.stringify([
              {
                MapDate: new Date().toISOString().slice(0, 10),
                None: 84.3, D0: 10.2, D1: 5.5, D2: 0, D3: 0, D4: 0,
              },
            ]),
            { status: 200 },
          );
        }
        if (u.includes("wikipedia.org")) {
          return new Response(
            JSON.stringify({
              query: {
                statistics: { articles: 6999000, pages: 60000000, edits: 1 },
              },
              items: [{ results: [] }],
            }),
            { status: 200 },
          );
        }
        return new Response("[]", { status: 200 });
      }),
    );
    const writeFreeJson = vi.fn();
    const deps = {
      db,
      cfg: cfgStub(),
      router: { writeFreeJson },
    } as never;
    const res = await runResearchCycle(
      [metar, usdm, wiki].map((market) => ({
        market,
        ranking: rankingStub(),
      })),
      deps,
      { concurrency: 1 },
    );
    expect(res.marketsConsidered).toBe(3);
    expect(mockSearchWeb).not.toHaveBeenCalled();
    // LLM planning is skipped for pure feeds too.
    expect(writeFreeJson).not.toHaveBeenCalled();
    db.close();
  });
});

// ===========================================================================
// (e) Coverage-gap tracking.
// ===========================================================================
describe("coverage-gap tracking", () => {
  it("records a 0-result web-search market, clears it when results arrive", async () => {
    const db = new DelphiDb(":memory:");
    const market = makeMarket({
      address: "0x" + "9".repeat(40),
      question: "Will the mayor of Llandudno resign by Friday?",
    });
    db.upsertMarket(market);
    const deps = { db, cfg: cfgStub() } as never;
    mockSearchWeb.mockResolvedValue([]);
    const r1 = await runResearchCycle(
      [{ market, ranking: rankingStub() }],
      deps,
      { concurrency: 1 },
    );
    expect(r1.log.join("\n")).toContain("[coverage-gap]");
    const gaps1 = JSON.parse(
      db.getState("coverage_gaps_json") ?? "{}",
    ) as Record<string, unknown>;
    expect(gaps1[market.address]).toBeDefined();

    // A page with real content clears the gap on the next run.
    db.clearQueryPlanCache();
    db.clearMarketNoNewEvidence(market.address);
    mockSearchWeb.mockResolvedValue([
      { url: "https://town-news.example.com/mayor/quit", title: "Mayor quits" },
    ]);
    mockFetchSanitizedPage.mockResolvedValue(
      "The mayor announced resignation in a formal statement. ".repeat(10),
    );
    await runResearchCycle(
      [{ market, ranking: rankingStub() }],
      deps,
      { concurrency: 1 },
    );
    const gaps2 = JSON.parse(
      db.getState("coverage_gaps_json") ?? "{}",
    ) as Record<string, unknown>;
    expect(gaps2[market.address]).toBeUndefined();
    db.close();
  });
});
