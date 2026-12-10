/**
 * METAR target-date forecast fetcher — NOAA/NWS hourly forecast for US
 * stations + JMA 7-day forecast for Japanese stations, >2h before the
 * settlement instant:
 * 1. KORD 12:00 UTC +2°C-or-higher -> NWS 34°F (1.1°C) -> NO fast-note.
 * 2. KDEN -8°C-or-lower threshold parses negative; 19°F -> NO, 14°F -> YES.
 * 3. RJTT 03:00 UTC (12:00 JST, daytime -> tempsMax) 11°C -> JMA 12 -> YES.
 * 4. Regressions: >18h raw obs still too_early; open-meteo/nwps/swpc still
 *    banned by failsProjectionCheck.
 * 5. Event-delta: unchanged re-poll -> contextOnly; flip/swing -> delta.
 */
import { describe, expect, it, vi, afterEach } from "vitest";
import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DelphiDb } from "../src/db/sqlite.js";
import {
  fetchMetar,
  matchMetar,
} from "../src/sources/officialApis.js";
import { extractThreshold } from "../src/sources/apiHelpers.js";
import { buildStructuredFastNote } from "../src/pipeline/researcher.js";
import {
  directionalSignalFailureReason,
  failsProjectionCheck,
  failsDirectionalSignalCheck,
  isOfficialWeatherForecastSource,
  type FactCheckCandidate,
} from "../src/pipeline/factChecks.js";
import { failsNoteIntegrityCheck } from "../src/utils/sanitize.js";
import { isAllowedEvidenceDomain } from "../src/sources/search.js";
import { isLargeRawJsonApiUrl } from "../src/sources/judgeReadability.js";
import { formatVerdictV2 } from "../src/notify/uiV2.js";
import { makeMarket } from "./helpers.js";
import type { Config } from "../src/config/env.js";
import type { RecipeDeps } from "../src/sources/recipes/votesGovLocal.js";

const MON = [
  "Jan", "Feb", "Mar", "Apr", "May", "Jun",
  "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
];
const fmt = (d: Date) =>
  `${MON[d.getUTCMonth()]} ${d.getUTCDate()}, ${d.getUTCFullYear()}`;

/** Settlement instant ~72h out — inside both the NWS 156h and JMA 7-day
 *  horizons, always >2h away, forever deterministic. */
const targetDay = new Date(
  Date.UTC(
    new Date(Date.now() + 72 * 3600e3).getUTCFullYear(),
    new Date(Date.now() + 72 * 3600e3).getUTCMonth(),
    new Date(Date.now() + 72 * 3600e3).getUTCDate(),
  ),
);
const dateStr = fmt(targetDay);
// The market's target instant is the clock time the question names.
const targetMs = targetDay.getTime() + 12 * 3600e3; // 12:00 UTC
const targetIso = new Date(targetMs).toISOString();
const jstDate = new Date(targetMs + 9 * 3600e3).toISOString().slice(0, 10);

const dir = mkdtempSync(join(tmpdir(), "metar-fc-"));
const cfg = { artifactsDir: dir } as Config;

const deps = (db: DelphiDb): RecipeDeps => ({ cfg, db }) as RecipeDeps;

const res = (body: unknown): Response =>
  ({
    ok: true,
    status: 200,
    headers: { get: () => null },
    json: async () => body,
    text: async () => JSON.stringify(body),
  }) as unknown as Response;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// 1. KORD — NWS hourly forecast -> NO fast-note at 34°F vs ">=2°C"
// ---------------------------------------------------------------------------
describe("KORD NWS target-date forecast", () => {
  const kordMarket = () =>
    makeMarket({
      question: `Will the 12:00 UTC METAR for Chicago O'Hare (KORD) on ${dateStr} report a temperature of 2°C or higher?`,
      resolutionCriteria: `Resolves YES if the KORD METAR timed 12:00 UTC on ${dateStr} reports a temperature >= 2°C.`,
    });

  const kordFetch =
    (tempF: number) =>
    async (input: unknown): Promise<Response> => {
      const url = String(input);
      if (url.includes("aviationweather.gov")) {
        return res([
          {
            icaoId: "KORD",
            lat: 41.9602,
            lon: -87.9316,
            temp: 1,
            reportTime: new Date().toISOString(),
            obsTime: Math.floor(Date.now() / 1000),
            rawOb: "KORD 101651Z 35010KT 10SM CLR 01/M03 A3021",
          },
        ]);
      }
      if (url.includes("api.weather.gov/points/")) {
        expect(url).toContain("41.9602,-87.9316");
        return res({
          properties: {
            forecastHourly:
              "https://api.weather.gov/gridpoints/LOT/76,73/forecast/hourly",
          },
        });
      }
      if (url.includes("forecast/hourly")) {
        const mk = (offsetH: number) => ({
          startTime: new Date(targetMs + offsetH * 3600e3).toISOString(),
          endTime: new Date(targetMs + (offsetH + 1) * 3600e3).toISOString(),
          temperature: tempF,
          temperatureUnit: "F",
          shortForecast: "Mostly Sunny",
        });
        return res({
          properties: {
            generatedAt: "2026-12-10T20:00:00Z",
            updateTime: "2026-12-10T20:00:00Z",
            periods: [mk(-1), mk(0), mk(1), mk(2), mk(3), mk(-2), mk(-3)],
          },
        });
      }
      throw new Error("unexpected url " + url);
    };

  it("34°F (1.1°C) vs >=2°C -> NO note on the clean NWS URL", async () => {
    const db = new DelphiDb(":memory:");
    vi.stubGlobal("fetch", kordFetch(34));
    const m = kordMarket();
    const p = matchMetar(m)!;
    expect(p.icao).toBe("KORD");
    const out = await fetchMetar(m, p, dir, deps(db));
    expect(out).toHaveLength(1);
    const r = out[0]!;
    expect(r.fetcher).toBe("metar");
    expect(r.sourceType).toBe("official_api");
    expect(r.directionHint).toBe("no");
    expect(r.sourceUrl).toBe(
      "https://forecast.weather.gov/MapClick.php?lat=41.9602&lon=-87.9316",
    );
    expect(r.publisher).toBe("NOAA National Weather Service");
    expect(r.summary).toContain("1.1°C");
    expect(r.summary).toContain("34°F");
    expect(r.summary).toMatch(/forecast not met/);
    expect(r.mathSummary).toContain("margin=-0.9");
    expect(r.materialDelta).toBe(true); // first poll fires the blitz
    expect(r.contextOnly).toBeUndefined();

    // Compact CSV — target row first, strictly <2KB.
    const csv = readFileSync(r.csvPath!, "utf8");
    expect(statSync(r.csvPath!).size).toBeLessThan(2048);
    const lines = csv.trim().split("\n");
    expect(lines[0]).toBe(
      "source,generated_at_utc,local_time,utc_time,temp_f,temp_c,short_forecast",
    );
    expect(lines[1]).toContain(targetIso); // target period is row 1

    // Structured fast-path: 0 LLM calls, NO note.
    const built = buildStructuredFastNote(m, r);
    expect(built?.direction).toBe("no");
    expect(built?.sourceType).toBe("official_api");
    expect(failsNoteIntegrityCheck(built!.note)).toBeNull();

    // Deterministic gates pass on an official forecast.
    const cand: FactCheckCandidate = {
      claim: r.summary,
      note: r.summary,
      dateUtc: r.sourceUpdatedAtUtc,
      direction: "no",
      sourceUrl: r.sourceUrl,
      sourceType: r.sourceType,
    };
    expect(failsDirectionalSignalCheck(m, cand)).toBe(false);
    expect(failsProjectionCheck(m, cand)).toBe(false);
    expect(isAllowedEvidenceDomain(r.sourceUrl, m)).toBe(true);
    expect(isOfficialWeatherForecastSource(r.sourceUrl)).toBe(true);
    db.close();
  });
});

// ---------------------------------------------------------------------------
// 2. KDEN — negative threshold parsing + under-direction margins
// ---------------------------------------------------------------------------
describe("KDEN negative threshold", () => {
  const kdenMarket = () =>
    makeMarket({
      question: `Will the KDEN METAR timed 12:00 UTC on ${dateStr} report a temperature of -8°C or lower?`,
      resolutionCriteria: `Resolves YES if the KDEN METAR timed 12:00 UTC on ${dateStr} reports a temperature <= -8°C.`,
    });

  it("extractThreshold parses -8 (not +8); wantsUnder via 'or lower'", () => {
    const m = kdenMarket();
    expect(extractThreshold(m)).toBe(-8);
    // Date fragments must never be misread as negative temperatures.
    expect(
      extractThreshold(
        makeMarket({
          question: `Will X happen by ${dateStr} (2026-12-13) reporting 15 articles?`,
        }),
      ),
    ).toBe(15);
  });

  const kdenFetch = (tempF: number) => async (input: unknown) => {
    const url = String(input);
    if (url.includes("aviationweather.gov")) {
      return res([
        {
          icaoId: "KDEN",
          lat: 39.8617,
          lon: -104.673,
          temp: -9,
          reportTime: new Date().toISOString(),
          obsTime: Math.floor(Date.now() / 1000),
        },
      ]);
    }
    if (url.includes("api.weather.gov/points/")) {
      return res({
        properties: {
          forecastHourly:
            "https://api.weather.gov/gridpoints/BOU/62,60/forecast/hourly",
        },
      });
    }
    if (url.includes("forecast/hourly")) {
      return res({
        properties: {
          generatedAt: new Date().toISOString(),
          periods: [
            {
              startTime: targetIso,
              endTime: new Date(targetMs + 3600e3).toISOString(),
              temperature: tempF,
              temperatureUnit: "F",
              shortForecast: "Clear",
            },
          ],
        },
      });
    }
    throw new Error("unexpected " + url);
  };

  it("19°F (-7.2°C) vs <=-8°C -> NO (margin +0.8°C)", async () => {
    const db = new DelphiDb(":memory:");
    vi.stubGlobal("fetch", kdenFetch(19));
    const m = kdenMarket();
    const r = (await fetchMetar(m, matchMetar(m)!, dir, deps(db)))[0]!;
    expect(r.directionHint).toBe("no");
    expect(r.mathSummary).toContain("margin=+0.8");
    expect(r.summary).toMatch(/forecast not met/);
    db.close();
  });

  it("14°F (-10.0°C) vs <=-8°C -> YES", async () => {
    const db = new DelphiDb(":memory:");
    vi.stubGlobal("fetch", kdenFetch(14));
    const m = kdenMarket();
    const r = (await fetchMetar(m, matchMetar(m)!, dir, deps(db)))[0]!;
    expect(r.directionHint).toBe("yes");
    expect(r.mathSummary).toContain("margin=-2");
    expect(r.summary).toMatch(/forecast MET/);
    db.close();
  });
});

// ---------------------------------------------------------------------------
// 3. RJTT — JMA 7-day forecast, daytime JST -> tempsMax comparison
// ---------------------------------------------------------------------------
describe("RJTT JMA target-date forecast", () => {
  // 03:00 UTC == 12:00 JST — daytime window compares tempsMax.
  const rjttTargetMs = targetDay.getTime() + 3 * 3600e3; // 03:00 UTC
  const rjtt = new Date(rjttTargetMs);
  const rjttDateStr = fmt(rjtt);
  const rjttJstDate = new Date(rjttTargetMs + 9 * 3600e3)
    .toISOString()
    .slice(0, 10);

  const rjttMarket = () =>
    makeMarket({
      question: `Will the Tokyo Haneda (RJTT) METAR timed 03:00 UTC on ${rjttDateStr} report a temperature of 11°C or higher?`,
      resolutionCriteria: `Resolves YES if the RJTT METAR timed 03:00 UTC on ${rjttDateStr} reports a temperature >= 11°C.`,
    });

  const jmaPayload = (tMax: number) => [
    {
      reportDatetime: new Date(Date.now() - 3600e3).toISOString(),
      timeSeries: [
        {
          timeDefines: [`${rjttJstDate}T00:00:00+09:00`],
          areas: [
            {
              area: { name: "東京地方", code: "130010" },
              temps: [""],
            },
          ],
        },
      ],
    },
    {
      reportDatetime: new Date(Date.now() - 3600e3).toISOString(),
      timeSeries: [
        { timeDefines: [`${rjttJstDate}T00:00:00+09:00`], areas: [] },
        {
          timeDefines: [
            `${rjttJstDate}T00:00:00+09:00`,
            new Date(rjttTargetMs + 9 * 3600e3 + 24 * 3600e3)
              .toISOString()
              .slice(0, 10) + "T00:00:00+09:00",
          ],
          areas: [
            {
              area: { name: "東京", code: "44132" },
              tempsMin: [6, 7],
              tempsMax: [tMax, 13],
              tempsMaxLower: [tMax - 2, 11],
              tempsMaxUpper: [tMax + 2, 15],
            },
          ],
        },
      ],
    },
  ];

  it("tempsMax 12 vs >=11°C at 12:00 JST -> YES fast-note + JMA URL", async () => {
    const db = new DelphiDb(":memory:");
    vi.stubGlobal("fetch", async (input: unknown) => {
      const url = String(input);
      if (url.includes("jma.go.jp")) return res(jmaPayload(12));
      throw new Error("unexpected " + url);
    });
    const m = rjttMarket();
    const p = matchMetar(m)!;
    expect(p.icao).toBe("RJTT");
    const out = await fetchMetar(m, p, dir, deps(db));
    expect(out).toHaveLength(1);
    const r = out[0]!;
    // aviationweather.gov was never needed — JMA ran first.
    expect(r.sourceUrl).toBe(
      "https://www.jma.go.jp/bosai/forecast/data/forecast/130000.json",
    );
    expect(r.publisher).toBe("Japan Meteorological Agency (JMA)");
    expect(r.directionHint).toBe("yes");
    expect(r.summary).toContain("tempMax 12°C");
    expect(r.summary).toContain("tempMin 6°C");
    expect(r.summary).toMatch(/forecast MET/);
    expect(r.materialDelta).toBe(true);

    const csv = readFileSync(r.csvPath!, "utf8");
    expect(statSync(r.csvPath!).size).toBeLessThan(2048);
    const lines = csv.trim().split("\n");
    expect(lines[0]).toContain("temp_min_c");
    expect(lines[1]).toContain(rjttJstDate);
    expect(lines[1]).toContain(",6,12,10,14,");

    const built = buildStructuredFastNote(m, r);
    expect(built?.direction).toBe("yes");

    const cand: FactCheckCandidate = {
      claim: r.summary,
      note: r.summary,
      dateUtc: r.sourceUpdatedAtUtc,
      direction: "yes",
      sourceUrl: r.sourceUrl,
      sourceType: r.sourceType,
    };
    expect(failsDirectionalSignalCheck(m, cand)).toBe(false);
    expect(failsProjectionCheck(m, cand)).toBe(false);
    expect(isAllowedEvidenceDomain(r.sourceUrl, m)).toBe(true);
    db.close();
  });
});

// ---------------------------------------------------------------------------
// 4. Regressions — stale raw observations + banned forecast sources
// ---------------------------------------------------------------------------
describe("regressions", () => {
  it(">18h-early raw aviationweather.gov METAR obs still too_early", () => {
    const m = makeMarket({
      question: `Will the 12:00 UTC METAR for Chicago O'Hare (KORD) on ${dateStr} report a temperature of 2°C or higher?`,
    });
    const cand: FactCheckCandidate = {
      note: "Latest KORD METAR temperature: 1°C — raw observation reading.",
      claim: "KORD latest METAR temp 1°C",
      direction: "no",
      sourceUrl:
        "https://aviationweather.gov/api/data/metar?ids=KORD&format=json",
      sourceType: "metar",
      dateUtc: new Date().toISOString(), // ~72h before target -> >18h early
    };
    expect(directionalSignalFailureReason(m, cand)).toBe(
      "weather_reading_too_early",
    );
  });

  it("open-meteo / nwps / pegelonline / swpc forecasts still banned", () => {
    const m = makeMarket({
      question: `Will the 12:00 UTC METAR for KORD on ${dateStr} report 2°C or higher?`,
    });
    for (const url of [
      "https://api.open-meteo.com/v1/forecast?x=1",
      "https://water.noaa.gov/nwps/river/abc",
      "https://www.pegelonline.wsv.de/gast/stammdaten?pegelnr=1",
      "https://services.swpc.noaa.gov/products/3-day-geomag-forecast.json",
    ]) {
      expect(
        failsProjectionCheck(m, {
          note: "forecast",
          sourceUrl: url,
          sourceType: "web",
        }),
      ).toBe(true);
      expect(isOfficialWeatherForecastSource(url)).toBe(false);
    }
    // And an open-meteo URL inside the NOTE text still fails.
    expect(
      failsProjectionCheck(m, {
        note: "per api.open-meteo.com hourly forecast the temp is 1°C",
        sourceUrl: "https://example.com/article",
        sourceType: "web",
      }),
    ).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 5. Event-delta — unchanged re-poll is contextOnly; a swing re-fires
// ---------------------------------------------------------------------------
describe("event-delta re-poll", () => {
  it("unchanged JMA re-poll -> contextOnly; crossing flip -> materialDelta", async () => {
    const db = new DelphiDb(":memory:");
    const rjttTargetMsInner = targetDay.getTime() + 3 * 3600e3;
    const rjtt = new Date(rjttTargetMsInner);
    const rjttJst = new Date(rjttTargetMsInner + 9 * 3600e3)
      .toISOString()
      .slice(0, 10);
    const m = makeMarket({
      question: `Will the Tokyo Haneda (RJTT) METAR timed 03:00 UTC on ${fmt(rjtt)} report a temperature of 11°C or higher?`,
    });
    const payload = (tMax: number) => [
      { reportDatetime: new Date().toISOString(), timeSeries: [] },
      {
        reportDatetime: new Date().toISOString(),
        timeSeries: [
          {
            timeDefines: [`${rjttJst}T00:00:00+09:00`],
            areas: [
              {
                area: { name: "東京", code: "44132" },
                tempsMin: [6],
                tempsMax: [tMax],
              },
            ],
          },
        ],
      },
    ];
    let tMax = 12;
    vi.stubGlobal("fetch", async () => res(payload(tMax)));

    const p = matchMetar(m)!;
    const d = deps(db);
    const first = (await fetchMetar(m, p, dir, d))[0]!;
    expect(first.materialDelta).toBe(true); // first poll fires
    const second = (await fetchMetar(m, p, dir, d))[0]!;
    expect(second.contextOnly).toBe(true); // unchanged -> suppressed
    expect(second.materialDelta).toBeUndefined();
    tMax = 10; // threshold flip (12->10 crosses below 11)
    const third = (await fetchMetar(m, p, dir, d))[0]!;
    expect(third.materialDelta).toBe(true);
    expect(third.directionHint).toBe("no");
    db.close();
  });
});

// ---------------------------------------------------------------------------
// 6. JMA link readability + $0 verdict labels
// ---------------------------------------------------------------------------
describe("JMA link readability + verdict labels", () => {
  it("small JMA forecast JSON survives isLargeRawJsonApiUrl; >8KB stripped", () => {
    const jma =
      "https://www.jma.go.jp/bosai/forecast/data/forecast/130000.json";
    expect(isLargeRawJsonApiUrl(jma)).toBe(false);
    expect(isLargeRawJsonApiUrl(jma, { bodyBytes: 12000 })).toBe(true);
    // Huge raw JSON APIs stay stripped.
    expect(
      isLargeRawJsonApiUrl(
        "https://data.elexon.co.uk/bmrs/api/v1/balancing?format=json",
      ),
    ).toBe(true);
    expect(isLargeRawJsonApiUrl("https://nodejs.org/dist/index.json")).toBe(
      true,
    );
  });

  it("$0 verdict label shows verdict, not a below_minimum mis-label", () => {
    const base = {
      question: "Will the RJTT METAR report 11°C?",
      direction: "yes" as const,
      bountyUsd: 0,
    };
    const unverifiable = formatVerdictV2({
      ...base,
      verdict: "unverifiable",
      judgeReason: "We could not verify the source page.",
    });
    expect(unverifiable.html).toContain("unverifiable");
    expect(unverifiable.html).not.toContain("below_minimum");
    // accepted + explicit zeroPayReason still reads below_minimum.
    const belowMin = formatVerdictV2({
      ...base,
      verdict: "accepted",
      zeroPayReason: "below_minimum",
    });
    expect(belowMin.html).toContain("below_minimum");
    // Non-accepted verdicts never fall back to below_minimum.
    const dup = formatVerdictV2({ ...base, verdict: "duplicate" });
    expect(dup.html).toContain("duplicate");
    expect(dup.html).not.toContain("below_minimum");
  });
});
