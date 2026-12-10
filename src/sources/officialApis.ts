import type { CompetitionMarket, OfficialApiResult } from "../types.js";
import type { DelphiDb } from "../db/sqlite.js";
import type { Config } from "../config/env.js";
import type { ProviderRouter } from "../llm/providerRouter.js";
import {
  extractTargetInstants,
  extractThreshold,
  getJson,
  getText,
  haystack,
  round2,
  writeCsv,
} from "./apiHelpers.js";
import {
  matchSoftwareRelease,
  fetchSoftwareRelease,
} from "./recipes/softwareReleases.js";
import {
  matchOfficialStats as matchOfficialStatsRecipe,
  fetchOfficialStats as fetchOfficialStatsRecipe,
  type OfficialStatsParams,
} from "./recipes/officialStats.js";
import {
  matchVotesGovLocal,
  fetchVotesGovLocal,
  type RecipeDeps,
} from "./recipes/votesGovLocal.js";

// Re-export shared helpers for existing imports/tests.
export { extractTargetInstants, extractThreshold } from "./apiHelpers.js";

// ---------------------------------------------------------------------------
// Delegating wrappers — keep legacy export names for tests while the real
// implementations live in src/sources/recipes/*.
// ---------------------------------------------------------------------------

export function matchGithub(m: CompetitionMarket): { owner: string; repo: string } | null {
  const p = matchSoftwareRelease(m);
  return p ? { owner: p.owner, repo: p.repo } : null;
}


export function matchOfficialStats(m: CompetitionMarket): OfficialStatsParams | null {
  return matchOfficialStatsRecipe(m);
}

export async function fetchOfficialStats(
  m: CompetitionMarket,
  p: OfficialStatsParams,
  dir: string,
): Promise<OfficialApiResult[]> {
  return fetchOfficialStatsRecipe(m, p, dir);
}

// ---------------------------------------------------------------------------
// 6. NOAA SWPC observed planetary K index (1-minute real-time observations —
//    never the 3-day forecast, which earns $0 as a public forecast).
// ---------------------------------------------------------------------------

function matchSwpc(m: CompetitionMarket): Record<string, never> | null {
  const hay = haystack(m);
  if (hay.includes("swpc.noaa.gov") || /\bk-?index\b|\bkp\b|geomagnetic/i.test(hay)) {
    return {};
  }
  return null;
}

const SWPC_KP_URL =
  "https://services.swpc.noaa.gov/json/planetary_k_index_1m.json";

async function fetchSwpc(
  m: CompetitionMarket,
  _p: Record<string, never>,
  dir: string,
  deps?: RecipeDeps,
): Promise<OfficialApiResult[]> {
  const obs = await getJson<
    { time_tag?: string; kp_index?: number | null; estimated_kp?: number | null }[]
  >(SWPC_KP_URL);
  const alerts = await getJson<unknown[]>(
    "https://services.swpc.noaa.gov/products/alerts.json",
  ).catch(() => []);

  // Observations only — strictly after the market opened so the fact is NEW.
  const listedMs = Date.parse(m.listedAt);
  const rows: (string | number | null)[][] = [];
  let maxKp = 0;
  let maxAt = "";
  for (const o of obs ?? []) {
    const t = Date.parse(o.time_tag ?? "");
    if (!Number.isFinite(t)) continue;
    if (Number.isFinite(listedMs) && t <= listedMs) continue;
    const kp = Number.isFinite(Number(o.kp_index))
      ? Number(o.kp_index)
      : Number(o.estimated_kp);
    if (!Number.isFinite(kp)) continue;
    const iso = new Date(t).toISOString();
    rows.push([iso, kp]);
    if (kp > maxKp) {
      maxKp = kp;
      maxAt = iso;
    }
  }

  const threshold = extractThreshold(m) ?? 5.0;
  const reached = maxKp >= threshold;

  const csvPath = writeCsv(
    dir,
    "swpc_observed_kp_1m",
    ["time_utc", "observed_kp"],
    rows,
  );

  // Event-delta persistence — an unchanged Kp snapshot must never emit a
  // submittable candidate; only a real new event clears contextOnly.
  const deltaKey = `feed_delta_${m.address}_noaa-swpc-geomag`;
  const prev = (() => {
    try {
      return JSON.parse(deps?.db?.getState(deltaKey) ?? "null") as {
        maxKp?: number;
        alertCount?: number;
      } | null;
    } catch {
      return null;
    }
  })();
  const stormAlerts = (alerts ?? []).filter((a) => {
    const s = JSON.stringify(a);
    return /geomagnetic|storm|g[1-5]|kp/i.test(s);
  });
  const swpcMaterialDelta =
    reached &&
    (prev === null ||
      prev.maxKp === undefined ||
      (prev.maxKp < threshold && maxKp >= threshold) ||
      maxKp - (prev.maxKp ?? 0) >= 0.5 ||
      stormAlerts.length > (prev.alertCount ?? 0));
  deps?.db?.setState(
    deltaKey,
    JSON.stringify({ maxKp, alertCount: stormAlerts.length }),
  );

  return [
    {
      fetcher: "noaa-swpc-geomag",
      title: "NOAA SWPC observed planetary K index (1-min)",
      summary:
        `Max observed Kp since market open: ${maxKp}` +
        (maxAt ? ` at ${maxAt}` : "") +
        ` (G1 storm threshold Kp>=${threshold}); ` +
        `${rows.length} 1-minute observation(s); ${alerts.length} live alert(s).`,
      sourceUrl: SWPC_KP_URL,
      publisher: "NOAA Space Weather Prediction Center",
      retrievedAtUtc: new Date().toISOString(),
      sourceUpdatedAtUtc: maxAt || undefined,
      csvPath,
      mathSummary: `max observed Kp = ${maxKp} vs threshold ${threshold} (${rows.length} obs since listing)`,
      // Below threshold this is research context, not a submittable fact —
      // a guaranteed-rejected forecast-style candidate is never created.
      // Event-delta-only: routine snapshots stay contextOnly even above
      // threshold — only a NEW material event (first reach, Kp jump >=0.5,
      // or a new official storm alert) is submittable.
      contextOnly: reached && swpcMaterialDelta ? undefined : true,
      materialDelta: reached && swpcMaterialDelta ? true : undefined,
    },
  ];
}

// ---------------------------------------------------------------------------
// 7. Wikipedia siteinfo & growth rate
// ---------------------------------------------------------------------------

function matchWikipedia(m: CompetitionMarket): Record<string, never> | null {
  const hay = haystack(m);
  if (
    /siteinfo|wikipedia[^\n]{0,60}articles?|articles?[^\n]{0,60}wikipedia|special:statistics|wikimedia\.org\/api/i.test(
      hay,
    )
  ) {
    return {};
  }
  return null;
}

async function fetchWikipedia(
  m: CompetitionMarket,
  _p: Record<string, never>,
  dir: string,
  deps?: RecipeDeps,
): Promise<OfficialApiResult[]> {
  // Final-6h pre-cutoff sniper ONLY — Wikipedia siteinfo extrapolations earn
  // $0 as routine snapshots, so the fetcher sleeps outside the kill window
  // or when the market already carries a submission.
  const hoursToCutoff =
    (Date.parse(m.evidenceCutoffAt) - Date.now()) / 3600e3;
  const marketSubs = deps?.db?.totalSubmissionsOnMarket?.(m.address) ?? 0;
  if (
    !(hoursToCutoff > 0 && hoursToCutoff <= 6) ||
    marketSubs > 0
  ) {
    return [];
  }
  const stats = await getJson<{ query: { statistics: { articles: number; pages: number; edits: number } } }>(
    "https://en.wikipedia.org/w/api.php?action=query&meta=siteinfo&siprop=statistics&format=json",
  );
  const articles = stats.query.statistics.articles;
  const threshold = extractThreshold(m);

  const end = new Date();
  const start = new Date(end.getTime() - 30 * 86_400_000);
  const fmt = (d: Date) => d.toISOString().slice(0, 10).replace(/-/g, "");
  const metrics = await getJson<{
    items: { results: { timestamp: string; edited_pages?: number; new_pages?: number }[] }[];
  }>(
    `https://wikimedia.org/api/rest_v1/metrics/edited-pages/new/en.wikipedia.org/all-editor-types/content/daily/${fmt(start)}/${fmt(end)}`,
  ).catch(() => null);

  const daily = (metrics?.items?.[0]?.results ?? [])
    .map((r) => ({ day: r.timestamp.slice(0, 10), n: r.edited_pages ?? r.new_pages ?? 0 }))
    .sort((a, b) => a.day.localeCompare(b.day));
  const last14 = daily.slice(-14);
  const avg14 = last14.length ? last14.reduce((a, b) => a + b.n, 0) / last14.length : null;
  const avg30 = daily.length ? daily.reduce((a, b) => a + b.n, 0) / daily.length : null;

  const target = extractTargetInstants(m)[0];
  const hoursLeft = target ? (target.getTime() - Date.now()) / 3600e3 : null;
  const gap = threshold !== null ? threshold - articles : null;
  const requiredPerDay =
    gap !== null && hoursLeft && hoursLeft > 0 ? gap / (hoursLeft / 24) : null;

  const csvPath = writeCsv(
    dir,
    "wikipedia_daily_new_pages",
    ["day_utc", "new_content_pages"],
    daily.map((d) => [d.day, d.n]),
  );

  return [
    {
      fetcher: "wikipedia-siteinfo",
      title: "English Wikipedia article count & growth rate",
      summary:
        `Current articles: ${articles.toLocaleString()}` +
        (gap !== null ? `; gap to ${threshold} = ${gap.toLocaleString()}` : "") +
        (avg14 !== null ? `; avg new pages/day 14d=${round2(avg14)}, 30d=${round2(avg30 ?? 0)}` : "") +
        (requiredPerDay !== null ? `; required rate ${round2(requiredPerDay)}/day over ${round2(hoursLeft!)}h left` : ""),
      sourceUrl: "https://en.wikipedia.org/wiki/Special:Statistics",
      publisher: "Wikimedia APIs (siteinfo + REST metrics)",
      retrievedAtUtc: new Date().toISOString(),
      csvPath,
      mathSummary:
        `required = gap/${hoursLeft !== null ? round2(hoursLeft) : "?"}h vs actual avg ${avg14 !== null ? round2(avg14) : "n/a"}/day`,
    },
  ];
}

// ---------------------------------------------------------------------------
// 8a. Aviationweather.gov METAR — the authoritative observed-temperature
//     feed for airport-weather markets. General ICAO extraction: any
//     4-letter uppercase station code named in the question/criteria/
//     dataSources (EPWA, KJFK, EGLL, KNYC — never a hardcoded airport list).
// ---------------------------------------------------------------------------

const METAR_ICAO_STOP = new Set([
  "WILL", "DOES", "THAT", "THIS", "WITH", "FROM", "HAVE", "BEEN", "WERE",
  "WHEN", "WHAT", "EACH", "MORE", "MOST", "LESS", "OVER", "UNDER",
  "ABOVE", "BELOW", "UTC", "GMT", "METAR",
]);

interface MetarParams {
  icao: string;
}

export function matchMetar(m: CompetitionMarket): MetarParams | null {
  const text = `${m.question}\n${m.resolutionCriteria ?? ""}\n${(m.dataSources ?? []).join("\n")}`;
  if (!/\bmetar\b|aviationweather\.gov/i.test(text)) return null;
  // Explicit ids= param in a data-source URL wins.
  const idm = /[?&]ids=([A-Za-z]{4})\b/.exec(text);
  if (idm) return { icao: idm[1]!.toUpperCase() };
  // Otherwise the first plausible 4-letter station code in the text.
  for (const mm of text.matchAll(/\b([A-Z]{4})\b/g)) {
    const code = mm[1]!;
    if (!METAR_ICAO_STOP.has(code)) return { icao: code };
  }
  return null;
}

/** First target instant in the question — prefer the first instant after
 *  listing, else the first instant at all. */
function metarTargetMs(m: CompetitionMarket): number | undefined {
  const instants = extractTargetInstants(m);
  if (!instants.length) return undefined;
  const listedMs = Date.parse(m.listedAt);
  const after = instants
    .map((d) => d.getTime())
    .filter((t) => Number.isFinite(t) && t > listedMs);
  return (after.length ? after : instants.map((d) => d.getTime()))[0];
}

const METAR_WANTS_UNDER_RE =
  /\b(?:under|below|less than|at most|drop|or lower|or less|at or below)\b/i;

const METAR_USE_F = (m: CompetitionMarket): boolean =>
  /°\s*F\b|fahrenheit|\b\d+(?:\.\d+)?\s*F\b/i.test(
    `${m.question} ${m.resolutionCriteria ?? ""}`,
  );

const round1 = (n: number): number => Number(n.toFixed(1));

/** Keep a writeCsv row set strictly under `maxBytes` — row order is already
 *  priority-sorted (target row first), so trim from the tail. */
function capCsvRows(
  headers: string[],
  rows: (string | number | null | undefined)[][],
  maxBytes = 2048,
): (string | number | null | undefined)[][] {
  const size = (rs: (string | number | null | undefined)[][]): number =>
    Buffer.byteLength(
      [headers.join(","), ...rs.map((r) => r.join(","))].join("\n"),
      "utf8",
    );
  while (rows.length > 1 && size(rows) >= maxBytes) rows.pop();
  return rows;
}

// ---------------------------------------------------------------------------
// 8a-i. NOAA/NWS hourly forecast — target-date forecast for US METAR
//       markets while the settlement instant is still >2h out. Lat/lon come
//       from the station's own aviationweather.gov METAR record.
// ---------------------------------------------------------------------------

const NWS_UA = "cg-research-miner/1.0 (contact@creativegrace.tech)";
const NWS_HEADERS = {
  "User-Agent": NWS_UA,
  Accept: "application/geo+json, application/json",
};

interface NwsPeriod {
  startTime: string;
  endTime: string;
  temperature: number;
  temperatureUnit: string;
  shortForecast?: string;
}

async function fetchNwsForecast(
  m: CompetitionMarket,
  p: MetarParams,
  dir: string,
  deps: RecipeDeps | undefined,
  targetMs: number,
  lat: number,
  lon: number,
): Promise<OfficialApiResult | null> {
  const points = await getJson<{
    properties?: { forecastHourly?: string };
  }>(`https://api.weather.gov/points/${lat},${lon}`, { headers: NWS_HEADERS });
  const hourlyUrl = points?.properties?.forecastHourly;
  if (!hourlyUrl) return null;
  const hourly = await getJson<{
    properties?: {
      generatedAt?: string;
      updateTime?: string;
      periods?: NwsPeriod[];
    };
  }>(hourlyUrl, { headers: NWS_HEADERS });
  const props = hourly?.properties;
  const periods = (props?.periods ?? []).filter(
    (x) => Number.isFinite(Date.parse(x.startTime)) && Number.isFinite(x.temperature),
  );
  if (!periods.length) return null;

  // The hourly period covering targetMs, else the closest within 2 hours —
  // anything beyond the ~156h NWS horizon simply misses and falls back.
  let target = periods.find(
    (x) => Date.parse(x.startTime) <= targetMs && targetMs < Date.parse(x.endTime),
  );
  if (!target) {
    target = periods
      .filter(
        (x) => Math.abs(Date.parse(x.startTime) - targetMs) <= 2 * 3600e3,
      )
      .sort(
        (a, b) =>
          Math.abs(Date.parse(a.startTime) - targetMs) -
          Math.abs(Date.parse(b.startTime) - targetMs),
      )[0];
  }
  if (!target) return null;

  const f2c = (f: number): number => round1(((f - 32) * 5) / 9);
  const c2f = (c: number): number => round1((c * 9) / 5 + 32);
  const temps = (x: NwsPeriod): { f: number; c: number } =>
    x.temperatureUnit === "C"
      ? { f: c2f(x.temperature), c: x.temperature }
      : { f: x.temperature, c: f2c(x.temperature) };

  const useF = METAR_USE_F(m);
  const unit = useF ? "F" : "C";
  const threshold = extractThreshold(m);
  const wantsUnder = METAR_WANTS_UNDER_RE.test(m.question);
  const tt = temps(target);
  const val = useF ? tt.f : tt.c;
  const crossed =
    threshold !== null
      ? wantsUnder
        ? val <= threshold
        : val >= threshold
      : false;
  const margin = threshold !== null ? round2(val - threshold) : null;

  // 6-hour window around the target instant, target period FIRST so it is
  // always CSV row 1.
  const window = periods
    .filter((x) => Math.abs(Date.parse(x.startTime) - targetMs) <= 3 * 3600e3)
    .sort(
      (a, b) =>
        Math.abs(Date.parse(a.startTime) - targetMs) -
        Math.abs(Date.parse(b.startTime) - targetMs),
    );
  const genRaw = props?.generatedAt ?? props?.updateTime;
  const genMs = genRaw ? Date.parse(genRaw) : NaN;
  const genIso = Number.isFinite(genMs)
    ? new Date(genMs).toISOString()
    : new Date().toISOString();
  const headers = [
    "source",
    "generated_at_utc",
    "local_time",
    "utc_time",
    "temp_f",
    "temp_c",
    "short_forecast",
  ];
  const rows = capCsvRows(
    headers,
    window.map((x) => {
      const t = temps(x);
      return [
        "NWS forecastHourly",
        genIso,
        x.startTime,
        new Date(Date.parse(x.startTime)).toISOString(),
        t.f,
        t.c,
        x.shortForecast ?? "",
      ];
    }),
  );
  const csvPath = writeCsv(dir, `nws_${p.icao.toLowerCase()}_forecast`, headers, rows);

  // Event-delta — first forecast poll fires the blitz; later polls need a
  // threshold flip or a >=2°C (4°F) forecast swing.
  const deltaKey = `feed_delta_${m.address}_metar_forecast`;
  const prev = (() => {
    try {
      return JSON.parse(deps?.db?.getState(deltaKey) ?? "null") as {
        temp?: number;
        crossed?: boolean;
      } | null;
    } catch {
      return null;
    }
  })();
  const materialDelta =
    prev === null ||
    crossed !== (prev.crossed ?? false) ||
    (prev.temp !== undefined &&
      Math.abs(val - prev.temp) >= (useF ? 4 : 2));
  deps?.db?.setState(deltaKey, JSON.stringify({ temp: val, crossed }));

  const targetIso = new Date(targetMs).toISOString();
  const metPhrase = `forecast ${crossed ? "MET" : "not met"}`;
  return {
    fetcher: "metar",
    sourceType: "official_api",
    title: `NWS hourly forecast ${p.icao} ${targetIso}`,
    summary:
      `NWS hourly forecast for ${p.icao}: ${tt.f}°F (${tt.c}°C)` +
      ` at ${targetIso}` +
      (threshold !== null
        ? ` (market threshold ${wantsUnder ? "<=" : ">="} ${threshold}°${unit} — ${metPhrase}, margin ${margin! >= 0 ? "+" : ""}${margin}°${unit})`
        : "") +
      (target.shortForecast ? `; "${target.shortForecast}"` : "") +
      `; generated ${genIso}.`,
    sourceUrl: `https://forecast.weather.gov/MapClick.php?lat=${lat}&lon=${lon}`,
    publisher: "NOAA National Weather Service",
    retrievedAtUtc: new Date().toISOString(),
    sourceUpdatedAtUtc: genIso,
    csvPath,
    mathSummary:
      threshold !== null
        ? `forecast=${tt.c}°C (${tt.f}°F) vs threshold ${wantsUnder ? "<=" : ">="} ${threshold}°${unit}; margin=${margin! >= 0 ? "+" : ""}${margin}°${unit}`
        : undefined,
    directionHint: threshold !== null ? (crossed ? "yes" : "no") : undefined,
    contextOnly: materialDelta ? undefined : true,
    materialDelta: materialDelta ? true : undefined,
  };
}

// ---------------------------------------------------------------------------
// 8a-ii. JMA 7-day forecast — target-date forecast for Japanese METAR
//        markets (RJTT/RJAA Tokyo, RJBB/RJOO Osaka, RJCC Sapporo, RJFF
//        Fukuoka) while the settlement instant is still >2h out.
// ---------------------------------------------------------------------------

const JMA_STATIONS: Record<
  string,
  { office: string; station: string; city: string }
> = {
  RJTT: { office: "130000", station: "44132", city: "Tokyo" },
  RJAA: { office: "130000", station: "44132", city: "Tokyo" },
  RJBB: { office: "270000", station: "62078", city: "Osaka" },
  RJOO: { office: "270000", station: "62078", city: "Osaka" },
  RJCC: { office: "016000", station: "14163", city: "Sapporo" },
  RJFF: { office: "400000", station: "82182", city: "Fukuoka" },
};

interface JmaSeries {
  timeDefines?: string[];
  areas?: {
    area?: { name?: string; code?: string };
    temps?: (number | string)[];
    tempsMin?: (number | string)[];
    tempsMax?: (number | string)[];
    tempsMaxLower?: (number | string)[];
    tempsMaxUpper?: (number | string)[];
  }[];
}

async function fetchJmaForecast(
  m: CompetitionMarket,
  p: MetarParams,
  dir: string,
  deps: RecipeDeps | undefined,
  targetMs: number,
  st: { office: string; station: string; city: string },
): Promise<OfficialApiResult | null> {
  const data = await getJson<
    { reportDatetime?: string; timeSeries?: JmaSeries[] }[]
  >(`https://www.jma.go.jp/bosai/forecast/data/forecast/${st.office}.json`);
  if (!Array.isArray(data) || !data.length) return null;

  // JST calendar date + hour for the target instant (JST = UTC+9).
  const jst = new Date(targetMs + 9 * 3600e3);
  const targetDateJst = jst.toISOString().slice(0, 10);
  const jstHour = jst.getUTCHours();

  const pick = (
    series: JmaSeries[] | undefined,
    field: "tempsMin" | "tempsMax" | "tempsMaxLower" | "tempsMaxUpper",
  ): number | null => {
    for (const ts of series ?? []) {
      const idx = (ts.timeDefines ?? []).findIndex((t) =>
        t.startsWith(targetDateJst),
      );
      if (idx < 0) continue;
      const areas = (ts.areas ?? []).filter((a) =>
        Array.isArray(a[field]),
      );
      const area =
        areas.find((a) => a.area?.code === st.station) ?? areas[0];
      const v = area?.[field]?.[idx];
      const n = typeof v === "string" && v !== "" ? Number(v) : typeof v === "number" ? v : NaN;
      if (Number.isFinite(n)) return n;
    }
    return null;
  };

  let tMin = pick(data[1]?.timeSeries, "tempsMin");
  let tMax = pick(data[1]?.timeSeries, "tempsMax");
  const tMaxLo = pick(data[1]?.timeSeries, "tempsMaxLower");
  const tMaxHi = pick(data[1]?.timeSeries, "tempsMaxUpper");

  // Today/tomorrow carry "" in the 7-day block — fall back to the
  // short-range temps[] series, index closest to the target JST hour.
  if (tMax === null || tMin === null) {
    for (const ts of data[0]?.timeSeries ?? []) {
      const defs = ts.timeDefines ?? [];
      const dayIdx = defs
        .map((t, i) => ({ t, i }))
        .filter((x) => x.t.startsWith(targetDateJst));
      if (!dayIdx.length) continue;
      const areas = (ts.areas ?? []).filter((a) => Array.isArray(a.temps));
      const area =
        areas.find((a) => a.area?.code === st.station) ?? areas[0];
      if (!area) continue;
      const best = dayIdx.sort(
        (a, b) =>
          Math.abs(
            new Date(Date.parse(a.t) + 9 * 3600e3).getUTCHours() - jstHour,
          ) -
          Math.abs(
            new Date(Date.parse(b.t) + 9 * 3600e3).getUTCHours() - jstHour,
          ),
      )[0]!;
      const v = area.temps?.[best.i];
      const n = typeof v === "string" && v !== "" ? Number(v) : typeof v === "number" ? v : NaN;
      if (Number.isFinite(n)) {
        // Short-range temps[] is the single forecast temp — treat as the
        // daytime max by JST convention (used only when max/min missing).
        if (tMax === null && jstHour >= 9 && jstHour <= 18) tMax = n;
        if (tMin === null && !(jstHour >= 9 && jstHour <= 18)) tMin = n;
        if (tMax === null && tMin === null) tMax = n;
      }
    }
  }

  // Daytime JST (09–18) compares tempsMax; overnight compares tempsMin
  // (tempsMax fallback when min is unavailable).
  const daytime = jstHour >= 9 && jstHour <= 18;
  const tC = daytime ? tMax : (tMin ?? tMax);
  if (tC === null) return null;

  const useF = METAR_USE_F(m);
  const unit = useF ? "F" : "C";
  const tF = round1((tC * 9) / 5 + 32);
  const val = useF ? tF : tC;
  const threshold = extractThreshold(m);
  const wantsUnder = METAR_WANTS_UNDER_RE.test(m.question);
  const crossed =
    threshold !== null
      ? wantsUnder
        ? val <= threshold
        : val >= threshold
      : false;
  const margin = threshold !== null ? round2(val - threshold) : null;

  const reportDt = data[1]?.reportDatetime ?? data[0]?.reportDatetime;
  const reportMs = reportDt ? Date.parse(reportDt) : NaN;
  const reportIso = Number.isFinite(reportMs)
    ? new Date(reportMs).toISOString()
    : new Date().toISOString();
  const targetIso = new Date(targetMs).toISOString();

  const headers = [
    "source",
    "report_datetime_utc",
    "station",
    "target_date_jst",
    "target_utc",
    "temp_min_c",
    "temp_max_c",
    "temp_max_lower_c",
    "temp_max_upper_c",
    "threshold_c",
    "margin_c",
  ];
  const marginC = threshold !== null ? round2(tC - threshold) : "";
  const rows = capCsvRows(headers, [
    [
      "JMA forecast",
      reportIso,
      st.city,
      targetDateJst,
      targetIso,
      tMin ?? "",
      tMax ?? "",
      tMaxLo ?? "",
      tMaxHi ?? "",
      threshold ?? "",
      marginC,
    ],
  ]);
  const csvPath = writeCsv(dir, `jma_${p.icao.toLowerCase()}_forecast`, headers, rows);

  const deltaKey = `feed_delta_${m.address}_metar_forecast`;
  const prev = (() => {
    try {
      return JSON.parse(deps?.db?.getState(deltaKey) ?? "null") as {
        temp?: number;
        crossed?: boolean;
      } | null;
    } catch {
      return null;
    }
  })();
  const materialDelta =
    prev === null ||
    crossed !== (prev.crossed ?? false) ||
    (prev.temp !== undefined &&
      Math.abs(val - prev.temp) >= (useF ? 4 : 2));
  deps?.db?.setState(deltaKey, JSON.stringify({ temp: val, crossed }));

  const metPhrase = `forecast ${crossed ? "MET" : "not met"}`;
  return {
    fetcher: "metar",
    sourceType: "official_api",
    title: `JMA forecast ${st.city} ${targetDateJst}`,
    summary:
      `JMA forecast for ${st.city} (${p.icao}) on ${targetDateJst} JST` +
      ` (target ${targetIso}):` +
      ` tempMin ${tMin ?? "n/a"}°C, tempMax ${tMax ?? "n/a"}°C` +
      (tMaxLo !== null && tMaxHi !== null
        ? ` (range ${tMaxLo}–${tMaxHi}°C)`
        : "") +
      `; comparison temp ${tC}°C (${tF}°F)` +
      (threshold !== null
        ? ` (market threshold ${wantsUnder ? "<=" : ">="} ${threshold}°${unit} — ${metPhrase}, margin ${margin! >= 0 ? "+" : ""}${margin}°${unit})`
        : "") +
      `; reported ${reportIso}.`,
    sourceUrl: `https://www.jma.go.jp/bosai/forecast/#area_type=offices&area_code=${st.office}`,
    publisher: "Japan Meteorological Agency (JMA)",
    retrievedAtUtc: new Date().toISOString(),
    sourceUpdatedAtUtc: reportIso,
    csvPath,
    mathSummary:
      threshold !== null
        ? `forecast=${tC}°C (${tF}°F) vs threshold ${wantsUnder ? "<=" : ">="} ${threshold}°${unit}; margin=${margin! >= 0 ? "+" : ""}${margin}°${unit}`
        : undefined,
    directionHint: threshold !== null ? (crossed ? "yes" : "no") : undefined,
    contextOnly: materialDelta ? undefined : true,
    materialDelta: materialDelta ? true : undefined,
  };
}

export async function fetchMetar(
  m: CompetitionMarket,
  p: MetarParams,
  dir: string,
  deps?: RecipeDeps,
): Promise<OfficialApiResult[]> {
  const nowMs = Date.now();
  const targetMs = metarTargetMs(m);
  const futureTarget =
    targetMs !== undefined && targetMs - nowMs > 2 * 3600e3;

  // Japan: the JMA target-date forecast runs BEFORE the raw-observation
  // path — a >2h-out settlement never needs aviationweather.gov to succeed.
  const jma = JMA_STATIONS[p.icao];
  if (futureTarget && jma) {
    const r = await fetchJmaForecast(m, p, dir, deps, targetMs, jma).catch(
      () => null,
    );
    if (r) return [r];
  }

  const url = `https://aviationweather.gov/api/data/metar?ids=${p.icao}&format=json`;
  const obs = await getJson<
    {
      icaoId?: string;
      lat?: number;
      lon?: number;
      temp?: number | null;
      reportTime?: string;
      // Live API returns a Unix epoch (seconds) NUMBER here.
      obsTime?: number | string;
      receiptTime?: string;
      rawOb?: string;
    }[]
  >(url);
  const listed = obs?.length ? obs : [];
  // Observation timestamp in ms: numeric obsTime is epoch seconds (or ms if
  // huge); otherwise prefer the ISO reportTime, then a string obsTime, then
  // receiptTime.
  const obsMs = (o: (typeof listed)[number]): number => {
    if (typeof o.obsTime === "number" && Number.isFinite(o.obsTime)) {
      return o.obsTime > 1e12 ? o.obsTime : o.obsTime * 1000;
    }
    return Date.parse(
      o.reportTime ??
        (typeof o.obsTime === "string" ? o.obsTime : undefined) ??
        o.receiptTime ??
        "",
    );
  };
  // Latest observation by the API's own timestamps.
  let latest: (typeof listed)[number] | null = null;
  let latestMs = -Infinity;
  for (const o of listed) {
    const t = obsMs(o);
    if (Number.isFinite(t) && t > latestMs) {
      latestMs = t;
      latest = o;
    }
  }
  if (!latest) return [];

  // US/Alaska/Hawaii station with a >2h-out target — official NWS hourly
  // forecast for the target instant (station lat/lon from the METAR record).
  if (
    futureTarget &&
    /^K[A-Z]{3}$|^P[AH][A-Z]{2}$/.test(p.icao) &&
    Number.isFinite(Number(latest.lat)) &&
    Number.isFinite(Number(latest.lon))
  ) {
    const r = await fetchNwsForecast(
      m,
      p,
      dir,
      deps,
      targetMs,
      Number(latest.lat),
      Number(latest.lon),
    ).catch(() => null);
    if (r) return [r];
  }

  const tempC = Number(latest.temp);
  if (!Number.isFinite(tempC)) return [];
  const useF = /°\s*F\b|fahrenheit|\b\d+(?:\.\d+)?\s*F\b/i.test(
    `${m.question} ${m.resolutionCriteria ?? ""}`,
  );
  const temp = useF ? tempC * 9 / 5 + 32 : tempC;
  const unit = useF ? "F" : "C";
  const obsIso = new Date(latestMs).toISOString();

  const threshold = extractThreshold(m);
  const wantsUnder =
    /\b(?:under|below|less than|at most|drop|or lower|or less|at or below)\b/i.test(
      m.question,
    );
  const crossed =
    threshold !== null
      ? wantsUnder
        ? temp <= threshold
        : temp >= threshold
      : false;

  // Event-delta persistence — a routine re-poll of the same METAR is never
  // a submittable note; only a real move clears contextOnly.
  const deltaKey = `feed_delta_${m.address}_metar`;
  const prev = (() => {
    try {
      return JSON.parse(deps?.db?.getState(deltaKey) ?? "null") as {
        temp?: number;
        crossed?: boolean;
      } | null;
    } catch {
      return null;
    }
  })();
  const swing = prev?.temp !== undefined ? Math.abs(temp - prev.temp) : 0;
  const swingLimit = useF ? 4 : 2;
  const hoursToCutoff =
    (Date.parse(m.evidenceCutoffAt) - Date.now()) / 3600e3;
  const marketSubs = deps?.db?.totalSubmissionsOnMarket?.(m.address) ?? 0;
  const finalWindow = hoursToCutoff > 0 && hoursToCutoff <= 6 && marketSubs === 0;
  const materialDelta =
    (crossed && !(prev?.crossed ?? false)) ||
    swing >= swingLimit ||
    finalWindow;
  deps?.db?.setState(deltaKey, JSON.stringify({ temp, crossed }));

  const csvPath = writeCsv(
    dir,
    `metar_${p.icao.toLowerCase()}_obs`,
    ["obs_time_utc", `temp_${unit.toLowerCase()}`, "raw_ob"],
    listed.slice(0, 24).map((o) => {
      const ms = obsMs(o);
      return [
        Number.isFinite(ms)
          ? new Date(ms).toISOString()
          : (o.reportTime ?? o.receiptTime ?? ""),
        useF && Number.isFinite(Number(o.temp))
          ? round2((Number(o.temp) * 9) / 5 + 32)
          : (o.temp ?? ""),
        o.rawOb ?? "",
      ];
    }),
  );

  return [
    {
      fetcher: "metar",
      title: `aviationweather.gov METAR ${p.icao} latest observation`,
      summary:
        `Latest ${p.icao} METAR temperature: ${round2(temp)}°${unit}` +
        ` at ${obsIso}` +
        (threshold !== null
          ? ` (market threshold ${wantsUnder ? "<=" : ">="} ${threshold}°${unit} — currently ${crossed ? "MET" : "not met"})`
          : "") +
        `; ${listed.length} recent observation(s).`,
      sourceUrl: url,
      publisher: "NOAA Aviation Weather Center",
      retrievedAtUtc: new Date().toISOString(),
      sourceUpdatedAtUtc: obsIso,
      csvPath,
      mathSummary: `temp=${round2(temp)}°${unit} vs threshold ${threshold ?? "n/a"} (${wantsUnder ? "under" : "over"} test); swing=${round2(swing)}°${unit}`,
      contextOnly: materialDelta ? undefined : true,
      materialDelta: materialDelta ? true : undefined,
    },
  ];
}

// ---------------------------------------------------------------------------
// 8b. USDM Drought Monitor — official weekly state drought-severity stats.
//     Resolves the US state from a standard FIPS table (general geography,
//     never a hardcoded market), then reads usdmdataservices.unl.edu.
// ---------------------------------------------------------------------------

const US_STATES: Record<string, { abbr: string; fips: string }> = {
  alabama: { abbr: "AL", fips: "01" }, alaska: { abbr: "AK", fips: "02" },
  arizona: { abbr: "AZ", fips: "04" }, arkansas: { abbr: "AR", fips: "05" },
  california: { abbr: "CA", fips: "06" }, colorado: { abbr: "CO", fips: "08" },
  connecticut: { abbr: "CT", fips: "09" }, delaware: { abbr: "DE", fips: "10" },
  florida: { abbr: "FL", fips: "12" }, georgia: { abbr: "GA", fips: "13" },
  hawaii: { abbr: "HI", fips: "15" }, idaho: { abbr: "ID", fips: "16" },
  illinois: { abbr: "IL", fips: "17" }, indiana: { abbr: "IN", fips: "18" },
  iowa: { abbr: "IA", fips: "19" }, kansas: { abbr: "KS", fips: "20" },
  kentucky: { abbr: "KY", fips: "21" }, louisiana: { abbr: "LA", fips: "22" },
  maine: { abbr: "ME", fips: "23" }, maryland: { abbr: "MD", fips: "24" },
  massachusetts: { abbr: "MA", fips: "25" }, michigan: { abbr: "MI", fips: "26" },
  minnesota: { abbr: "MN", fips: "27" }, mississippi: { abbr: "MS", fips: "28" },
  missouri: { abbr: "MO", fips: "29" }, montana: { abbr: "MT", fips: "30" },
  nebraska: { abbr: "NE", fips: "31" }, nevada: { abbr: "NV", fips: "32" },
  "new hampshire": { abbr: "NH", fips: "33" },
  "new jersey": { abbr: "NJ", fips: "34" },
  "new mexico": { abbr: "NM", fips: "35" },
  "new york": { abbr: "NY", fips: "36" },
  "north carolina": { abbr: "NC", fips: "37" },
  "north dakota": { abbr: "ND", fips: "38" }, ohio: { abbr: "OH", fips: "39" },
  oklahoma: { abbr: "OK", fips: "40" }, oregon: { abbr: "OR", fips: "41" },
  pennsylvania: { abbr: "PA", fips: "42" },
  "rhode island": { abbr: "RI", fips: "44" },
  "south carolina": { abbr: "SC", fips: "45" },
  "south dakota": { abbr: "SD", fips: "46" },
  tennessee: { abbr: "TN", fips: "47" }, texas: { abbr: "TX", fips: "48" },
  utah: { abbr: "UT", fips: "49" }, vermont: { abbr: "VT", fips: "50" },
  virginia: { abbr: "VA", fips: "51" }, washington: { abbr: "WA", fips: "53" },
  "west virginia": { abbr: "WV", fips: "54" },
  wisconsin: { abbr: "WI", fips: "55" }, wyoming: { abbr: "WY", fips: "56" },
};
const USDM_ABBR: Record<string, string> = Object.fromEntries(
  Object.values(US_STATES).map((s) => [s.abbr, s.fips]),
);

interface UsdmParams {
  fips: string;
  stateName: string;
}

function matchUsdm(m: CompetitionMarket): UsdmParams | null {
  const text = `${m.question}\n${m.resolutionCriteria ?? ""}\n${(m.dataSources ?? []).join("\n")}`;
  const lower = text.toLowerCase();
  if (
    !/\busdm\b|droughtmonitor\.unl\.edu|drought\.gov\/states|u\.?s\.?\s*drought\s*monitor/i.test(
      text,
    )
  ) {
    return null;
  }
  // drought.gov/states/<slug> in a data source wins.
  const slug = /drought\.gov\/states\/([a-z-]+)/i.exec(text)?.[1];
  if (slug) {
    const name = slug.replace(/-/g, " ").toLowerCase();
    const st = US_STATES[name];
    if (st) return { fips: st.fips, stateName: name };
    const byAbbr = USDM_ABBR[slug.toUpperCase()];
    if (byAbbr) return { fips: byAbbr, stateName: slug };
  }
  // Full state name in the question/criteria.
  for (const [name, st] of Object.entries(US_STATES)) {
    if (lower.includes(name)) return { fips: st.fips, stateName: name };
  }
  // Bare uppercase abbreviation ("IL", "MS").
  for (const mm of text.matchAll(/\b([A-Z]{2})\b/g)) {
    const fips = USDM_ABBR[mm[1]!];
    if (fips) return { fips, stateName: mm[1]! };
  }
  return null;
}

function parseUsdmDate(v: unknown): number {
  if (typeof v !== "string" || !v) return NaN;
  const dotNet = /\/Date\((\d+)/.exec(v);
  if (dotNet) return Number(dotNet[1]);
  const t = Date.parse(v);
  if (Number.isFinite(t)) return t;
  const slash = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(v.trim());
  if (slash) {
    return Date.UTC(Number(slash[3]), Number(slash[1]) - 1, Number(slash[2]));
  }
  return NaN;
}

async function fetchUsdm(
  m: CompetitionMarket,
  p: UsdmParams,
  dir: string,
  deps?: RecipeDeps,
): Promise<OfficialApiResult[]> {
  const listedMs = Date.parse(m.listedAt);
  const end = new Date();
  const start = new Date(
    Number.isFinite(listedMs)
      ? Math.min(listedMs - 7 * 86_400_000, end.getTime() - 30 * 86_400_000)
      : end.getTime() - 60 * 86_400_000,
  );
  const fmt = (d: Date) => d.toISOString().slice(0, 10);
  const url =
    `https://usdmdataservices.unl.edu/api/StateStatistics/` +
    `GetDroughtSeverityStatisticsByAreaPercent?aoi=${p.fips}` +
    `&startdate=${fmt(start)}&enddate=${fmt(end)}&statisticsType=1`;
  // Live API returns lowercase keys; an older PascalCase dialect exists too.
  // statisticsType=1 tiers are ALREADY CUMULATIVE (d0 = D0–D4 = 100 - none,
  // d1 = D1–D4, ...) — never sum them again.
  const rows = await getJson<Record<string, unknown>[]>(url);
  if (!Array.isArray(rows) || rows.length === 0) return [];

  const field = (r: Record<string, unknown>, ...keys: string[]): unknown => {
    for (const k of keys) if (r[k] !== undefined && r[k] !== null) return r[k];
    return undefined;
  };
  const num = (v: unknown) => (Number.isFinite(Number(v)) ? Number(v) : 0);

  const dated = rows
    .map((r) => ({
      r,
      ms: Math.max(
        parseUsdmDate(field(r, "mapDate", "MapDate")),
        parseUsdmDate(field(r, "validStart", "ValidStart")),
        0,
      ),
    }))
    .filter((x) => x.ms > 0)
    .sort((a, b) => a.ms - b.ms);
  if (!dated.length) return [];
  const latest = dated[dated.length - 1]!;
  const mapIso = new Date(latest.ms).toISOString();
  const none = num(field(latest.r, "none", "None"));
  const d0 = num(field(latest.r, "d0", "D0"));
  const d1 = num(field(latest.r, "d1", "D1"));
  const d2 = num(field(latest.r, "d2", "D2"));
  const d3 = num(field(latest.r, "d3", "D3"));
  const d4 = num(field(latest.r, "d4", "D4"));

  // Exact severity tier the market asks for.
  const q = `${m.question} ${m.resolutionCriteria ?? ""}`;
  let pct: number;
  let label: string;
  if (/\bd4\b|exceptional\s+drought/i.test(q)) {
    pct = d4;
    label = "D4 (exceptional drought)";
  } else if (/\bd3\b|extreme\s+drought/i.test(q)) {
    pct = d3;
    label = "D3+ (extreme drought)";
  } else if (/\bd2\b|severe\s+drought/i.test(q)) {
    pct = d2;
    label = "D2+ (severe drought)";
  } else if (/\bd1\b|moderate\s+drought/i.test(q)) {
    pct = d1;
    label = "D1+ (moderate drought)";
  } else {
    pct = d0 > 0 ? d0 : 100 - none;
    label = "D0+ (abnormally dry)";
  }
  const tiers =
    `D0+ ${round2(d0)}%, D1+ ${round2(d1)}%, D2+ ${round2(d2)}%, ` +
    `D3+ ${round2(d3)}%, D4 ${round2(d4)}%`;

  const threshold = extractThreshold(m);
  const wantsUnder = /\b(?:under|below|less than|at most)\b/i.test(m.question);
  const crossed =
    threshold !== null
      ? wantsUnder
        ? pct <= threshold
        : pct >= threshold
      : false;

  // Event-delta: a NEW map published after listing is material; a re-poll
  // of the same MapDate is context only.
  const deltaKey = `feed_delta_${m.address}_usdm`;
  const prev = (() => {
    try {
      return JSON.parse(deps?.db?.getState(deltaKey) ?? "null") as {
        mapDate?: string;
        pct?: number;
      } | null;
    } catch {
      return null;
    }
  })();
  const newMapAfterListing =
    Number.isFinite(listedMs) && latest.ms > listedMs;
  const materialDelta =
    newMapAfterListing && (prev === null || prev.mapDate !== mapIso);
  deps?.db?.setState(
    deltaKey,
    JSON.stringify({ mapDate: mapIso, pct }),
  );

  const csvPath = writeCsv(
    dir,
    `usdm_${p.fips}_severity`,
    ["map_date", "none_pct", "d0plus_pct", "d1plus_pct", "d2plus_pct", "d3plus_pct", "d4_pct"],
    dated.map((x) => [
      new Date(x.ms).toISOString().slice(0, 10),
      num(field(x.r, "none", "None")),
      round2(num(field(x.r, "d0", "D0"))),
      round2(num(field(x.r, "d1", "D1"))),
      round2(num(field(x.r, "d2", "D2"))),
      round2(num(field(x.r, "d3", "D3"))),
      round2(num(field(x.r, "d4", "D4"))),
    ]),
  );

  return [
    {
      fetcher: "usdm",
      title: `US Drought Monitor ${p.stateName} severity stats`,
      summary:
        `Latest USDM map for ${p.stateName} (${mapIso.slice(0, 10)}): ` +
        `${round2(pct)}% ${label}` +
        (threshold !== null
          ? ` vs market threshold ${wantsUnder ? "<=" : ">="} ${threshold}% — currently ${crossed ? "MET" : "not met"}`
          : "") +
        `; all tiers ${tiers}.`,
      sourceUrl: url,
      publisher: "US Drought Monitor (National Drought Mitigation Center)",
      retrievedAtUtc: new Date().toISOString(),
      sourceUpdatedAtUtc: mapIso,
      csvPath,
      mathSummary: `${label}=${round2(pct)}% vs threshold ${threshold ?? "n/a"}% on ${mapIso.slice(0, 10)}`,
      contextOnly: materialDelta ? undefined : true,
      materialDelta: materialDelta ? true : undefined,
    },
  ];
}

// ---------------------------------------------------------------------------
// 8. Official grid / system-operator demand data — Elexon BMRS (GB), REE
//    esios (Spain), CAISO (California). Operator-published demand series are
//    primary facts, NOT the banned public weather/forecast restatements.
// ---------------------------------------------------------------------------

type TsoKind = "elexon" | "ree" | "caiso";

function matchGridTso(m: CompetitionMarket): TsoKind | null {
  const hay = haystack(m);
  if (/elexon|bmrs|\bindo\b/i.test(hay)) return "elexon";
  if (/ree\.es|esios|red el[ée]ctrica/i.test(hay)) return "ree";
  if (/caiso/i.test(hay)) return "caiso";
  return null;
}

const ELEXON_FORECAST_URL =
  "https://data.elexon.co.uk/bmrs/api/v1/forecast/demand/day-ahead?format=json";
const ELEXON_OUTTURN_URL =
  "https://data.elexon.co.uk/bmrs/api/v1/demand/outturn?format=json";
const ELEXON_OUTTURN_SUMMARY_URL =
  "https://data.elexon.co.uk/bmrs/api/v1/demand/outturn/summary?format=json";
const CAISO_DEMAND_URL = "https://www.caiso.com/outlook/current/demand.csv";
const CAISO_NETDEMAND_URL =
  "https://www.caiso.com/outlook/current/netdemand.csv";

/**
 * Fetcher-error firewall: any text matching this is an internal failure
 * (exception, HTTP 4xx/5xx, stack trace) — NEVER evidence. Such results are
 * dropped before extraction, drafting, or submission.
 */
const FETCHER_ERROR_RE =
  /\b(?:fetcher\s+error|is\s+not\s+iterable|http\s+(?:4\d\d|5\d\d)\b|typeerror:|referenceerror:|syntaxerror:|econnrefused|etimedout|stack\s*trace|cannot\s+read\s+propert|\bat\s+\S+\.(?:ts|js):\d+|\bat\s+\S+\s*\([^)]*\.(?:ts|js):\d+)/i;

export function isFetcherErrorText(text: string | null | undefined): boolean {
  return !!text && FETCHER_ERROR_RE.test(text);
}

/**
 * Elexon BMRS returns `{ metadata, data: [...] }` on the JSON endpoints and
 * a bare array on /demand/outturn/summary — handle both. Demand lives under
 * different keys per endpoint (nationalDemand, initialDemandOutturn, demand,
 * transmissionSystemDemand, initialTransmissionSystemDemandOutturn).
 */
export function extractElexonRows(
  payload: unknown,
): { at: string; mw: number; published?: string }[] {
  const arr = Array.isArray(payload)
    ? payload
    : Array.isArray((payload as { data?: unknown[] } | null)?.data)
      ? ((payload as { data: unknown[] }).data as unknown[])
      : [];
  const rows: { at: string; mw: number; published?: string }[] = [];
  for (const r of arr) {
    const o = r as Record<string, unknown> | null;
    if (!o || typeof o !== "object") continue;
    const mw = [
      o.nationalDemand,
      o.initialDemandOutturn,
      o.demand,
      o.transmissionSystemDemand,
      o.initialTransmissionSystemDemandOutturn,
    ].find((n): n is number => typeof n === "number" && Number.isFinite(n) && n > 100);
    const at = typeof o.startTime === "string" ? o.startTime : null;
    if (mw === undefined || !at || !Number.isFinite(Date.parse(at))) continue;
    rows.push({
      at,
      mw,
      published: typeof o.publishTime === "string" ? o.publishTime : undefined,
    });
  }
  return rows;
}

/**
 * America/Los_Angeles UTC offset (ms) at a UTC instant: what the LA wall
 * clock shows minus UTC — e.g. -8h in winter, -7h in summer.
 */
function laOffsetMs(utcMs: number): number {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone: "America/Los_Angeles",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    })
      .formatToParts(new Date(utcMs))
      .filter((p) => p.type !== "literal")
      .map((p) => [p.type, p.value]),
  );
  const wallAsUtc = Date.UTC(
    Number(parts.year),
    Number(parts.month) - 1,
    Number(parts.day),
    Number(parts.hour) % 24,
    Number(parts.minute),
    Number(parts.second),
  );
  return wallAsUtc - utcMs;
}

/** True when the "CSV" is actually an HTML error page (404 etc.). */
export function validateCaisoCsv(csv: string): boolean {
  if (/<html|<!doctype|<head|<body/i.test(csv.slice(0, 2000))) return false;
  const head = csv.split("\n", 2)[0] ?? "";
  return /,/.test(head) && /\d|time/i.test(head);
}

/**
 * CAISO outlook CSVs are Pacific-time `HH:MM` rows (or ISO timestamps) with
 * named demand columns. Prefer `Current demand`, then `Hour ahead forecast`,
 * then `Day ahead forecast`; only finite MW > 100 counts.
 */
export function parseCaisoCsvRows(
  csv: string,
): { at: string; mw: number }[] {
  const lines = csv.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length < 2) return [];
  const header = lines[0]!.split(",").map((h) => h.trim().toLowerCase());
  // Preference order per row: Current demand > Hour ahead > Day ahead.
  const prefCols = [
    header.findIndex((h) => /^current demand$/.test(h)),
    header.findIndex((h) => /hour ahead forecast/.test(h)),
    header.findIndex((h) => /day ahead forecast/.test(h)),
  ].filter((i) => i >= 0);
  if (prefCols.length === 0) return [];
  // Today's date in America/Los_Angeles for HH:MM rows.
  const laDate = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Los_Angeles",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
  const rows: { at: string; mw: number }[] = [];
  for (const line of lines.slice(1)) {
    const cols = line.split(",");
    let mw = NaN;
    for (const idx of prefCols) {
      const v = Number((cols[idx] ?? "").trim());
      if (Number.isFinite(v) && v > 100) {
        mw = v;
        break;
      }
    }
    if (!Number.isFinite(mw)) continue;
    const t = (cols[0] ?? "").trim();
    let at: string | null = null;
    if (Number.isFinite(Date.parse(t))) {
      at = new Date(Date.parse(t)).toISOString();
    } else if (/^\d{1,2}:\d{2}$/.test(t)) {
      // HH:MM Pacific -> UTC ISO on today's LA date (DST-safe: resolve the
      // offset at the guessed instant, then re-resolve once for boundary
      // cases).
      const guessUtc = Date.parse(`${laDate}T${t.padStart(5, "0")}:00Z`);
      const off1 = laOffsetMs(guessUtc);
      const off2 = laOffsetMs(guessUtc - off1);
      at = new Date(guessUtc - off2).toISOString();
    }
    if (!at) continue;
    rows.push({ at, mw });
  }
  return rows;
}

/**
 * Official TSO JSON/CSV fetcher. Extracts MW demand readings vs the market
 * threshold, writes a CSV artifact, and reports the feed's own publish
 * timestamp for staleness checks. Strictly operator endpoints — never
 * weather models, never Open-Meteo.
 */
export async function fetchOfficialGridTso(
  m: CompetitionMarket,
  artifactsDir: string,
  db?: {
    getState(k: string): string | null;
    setState(k: string, v: string): void;
    totalSubmissionsOnMarket?(marketAddress: string): number;
  },
): Promise<OfficialApiResult[]> {
  const kind = matchGridTso(m);
  if (!kind) return [];
  const threshold = extractThreshold(m);
  const rows: { at: string; mw: number; published?: string }[] = [];
  let sourceUrl = "";
  let title = "";
  let publisher = "";
  let sourceUpdatedAtUtc: string | undefined;

  if (kind === "elexon") {
    sourceUrl = ELEXON_FORECAST_URL;
    title = "Elexon BMRS national demand (MW)";
    publisher = "Elexon BMRS";
    // Live BMRS shape is { metadata, data: [...] }; fall back through the
    // official alternates when the primary yields no valid rows.
    for (const url of [
      ELEXON_FORECAST_URL,
      ELEXON_OUTTURN_URL,
      ELEXON_OUTTURN_SUMMARY_URL,
    ]) {
      const payload = await getJson<unknown>(url).catch(() => null);
      const parsed = extractElexonRows(payload);
      if (parsed.length) {
        sourceUrl = url;
        rows.push(...parsed);
        break;
      }
    }
    const pubs = rows.map((r) => r.published).filter((p): p is string => !!p);
    if (pubs.length) sourceUpdatedAtUtc = pubs.sort().at(-1);
  } else if (kind === "ree") {
    const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
    sourceUrl =
      `https://apidatos.ree.es/en/datos/demanda/evolucion` +
      `?start_date=${day(Date.now())}T00:00` +
      `&end_date=${day(Date.now() + 2 * 86400e3)}T23:59&time_trunc=hour`;
    title = "REE esios peninsular demand evolution (MW)";
    publisher = "Red Eléctrica de España (esios)";
    const data = await getJson<{
      data?: { attributes?: { content?: { attributes?: { title?: string; values?: { value?: number; datetime?: string }[] } }[] } };
    }>(sourceUrl);
    for (const c of data?.data?.attributes?.content ?? []) {
      for (const v of c?.attributes?.values ?? []) {
        if (typeof v.value !== "number" || !v.datetime) continue;
        rows.push({ at: v.datetime, mw: v.value });
      }
    }
    if (rows.length) sourceUpdatedAtUtc = rows.map((r) => r.at).sort().at(-1);
  } else {
    title = "CAISO demand outlook (MW)";
    publisher = "California ISO";
    sourceUrl = CAISO_DEMAND_URL;
    // Live outlook CSV: /outlook/current/demand.csv primary, the official
    // /outlook/current/netdemand.csv alternate when the primary 404s or
    // serves an HTML error page.
    for (const url of [CAISO_DEMAND_URL, CAISO_NETDEMAND_URL]) {
      const csv = await getText(url).catch(() => "");
      if (!csv || !validateCaisoCsv(csv)) continue;
      const parsed = parseCaisoCsvRows(csv);
      if (parsed.length) {
        sourceUrl = url;
        rows.push(...parsed);
        break;
      }
    }
    // CAISO: demand.csv holds ALL 288 5-min rows for the day incl. future
    // day-ahead forecasts up to 23:55 PST. The source "updated at" is the
    // latest OBSERVED row (<= now), never a future forecast stamp (which
    // failed publishedAfterMarketOpened on live #653).
    const observed = rows.filter((r) => Date.parse(r.at) <= Date.now());
    if (observed.length) {
      sourceUpdatedAtUtc = observed.map((r) => r.at).sort().at(-1);
    } else {
      sourceUpdatedAtUtc = new Date().toISOString();
    }
  }

  // Fetcher-error firewall: a dead endpoint or unparseable payload returns
  // NOTHING — never a "Fetcher error:" summary that could reach a note.
  if (!rows.length) {
    console.log(
      `[fetcher-error] grid-tso-${kind}: no MW readings parsed from ${sourceUrl}`,
    );
    return [];
  }

  rows.sort((a, b) => a.at.localeCompare(b.at));
  const peak = rows.reduce((p, r) => (r.mw > p.mw ? r : p), rows[0]!);
  // "latest" = latest OBSERVED row (<= now); CAISO rows past now are
  // day-ahead forecasts kept in the CSV but never reported as observed.
  const observedRows = rows.filter((r) => Date.parse(r.at) <= Date.now());
  const latest = observedRows[observedRows.length - 1] ?? rows[rows.length - 1]!;
  const latestLabel = observedRows.length
    ? "latest observed demand"
    : "latest day-ahead demand";

  // Event-delta-only gate — an unchanged routine midday snapshot is never
  // a submittable fact. A candidate clears contextOnly ONLY on a real
  // material event vs the persisted previous snapshot:
  //   * threshold side flip, or a move from >5% away to within 3% of T;
  //   * >=5% relative change or >=1500 MW shift in latest/peak MW;
  //   * official alert/emergency keyword in the payload; or
  //   * first snapshot inside the final-6h pre-cutoff window on an
  //     unsubmitted market.
  const deltaKey = `feed_delta_${m.address}_grid-tso-${kind}`;
  const prevSnap = (() => {
    try {
      return JSON.parse(db?.getState(deltaKey) ?? "null") as {
        latestMw?: number;
        peakMw?: number;
        aboveThreshold?: boolean;
        updatedAtUtc?: string;
      } | null;
    } catch {
      return null;
    }
  })();
  const aboveThreshold =
    threshold !== null ? latest.mw >= threshold : false;
  const nearThreshold =
    threshold !== null &&
    Math.abs(latest.mw - threshold) <= threshold * 0.03;
  const relChange = (a: number, b: number) =>
    b === 0 ? Infinity : Math.abs(a - b) / Math.abs(b);
  const prevFarFromT =
    prevSnap !== null &&
    prevSnap.latestMw !== undefined &&
    threshold !== null &&
    Math.abs(prevSnap.latestMw - threshold) > threshold * 0.05;
  const hoursToCutoff =
    (Date.parse(m.evidenceCutoffAt) - Date.now()) / 3600e3;
  const priorSubs = db?.totalSubmissionsOnMarket?.(m.address) ?? 0;
  const alertKeyword =
    /\b(emergency|alert|warning|blackout|shortfall|deficit)\b/i.test(
      JSON.stringify(rows.slice(-5)),
    );
  const materialDelta =
    prevSnap === null
      ? hoursToCutoff > 0 && hoursToCutoff <= 6 && priorSubs === 0
      : (threshold !== null && prevSnap.aboveThreshold !== aboveThreshold) ||
        (nearThreshold && prevFarFromT) ||
        (prevSnap.latestMw !== undefined &&
          (relChange(latest.mw, prevSnap.latestMw) >= 0.05 ||
            Math.abs(latest.mw - prevSnap.latestMw) >= 1500)) ||
        (prevSnap.peakMw !== undefined &&
          (relChange(peak.mw, prevSnap.peakMw) >= 0.05 ||
            Math.abs(peak.mw - prevSnap.peakMw) >= 1500)) ||
        alertKeyword;
  db?.setState(
    deltaKey,
    JSON.stringify({
      latestMw: latest.mw,
      peakMw: peak.mw,
      aboveThreshold,
      updatedAtUtc: sourceUpdatedAtUtc ?? new Date().toISOString(),
    }),
  );

  const delta =
    threshold !== null ? round2(latest.mw - threshold) : null;
  // Summary-first compact CSV — Delphi's truncating reader ALWAYS sees the
  // verified day_peak / latest reading, the market threshold, and the delta
  // inside the first ~300 bytes; the ~25 rows nearest the peak follow,
  // capped strictly under 3,000 bytes.
  const csvHeaders = [
    "metric",
    "time_utc",
    "demand_mw",
    "threshold_mw",
    "delta_mw",
    "publish_time",
  ];
  const csvRows: (string | number | null | undefined)[][] = [
    [
      "day_peak",
      peak.at,
      peak.mw,
      threshold,
      threshold !== null ? round2(peak.mw - threshold) : "",
      peak.published ?? "",
    ],
    ["latest", latest.at, latest.mw, threshold, delta, latest.published ?? ""],
  ];
  const nearPeak = rows
    .slice()
    .sort(
      (a, b) =>
        Math.abs(Date.parse(a.at) - Date.parse(peak.at)) -
        Math.abs(Date.parse(b.at) - Date.parse(peak.at)),
    )
    .slice(0, 25)
    .sort((a, b) => a.at.localeCompare(b.at));
  for (const r of nearPeak) {
    csvRows.push([
      "window_row",
      r.at,
      r.mw,
      threshold,
      threshold !== null ? round2(r.mw - threshold) : "",
      r.published ?? "",
    ]);
  }
  while (
    csvRows.length > 2 &&
    Buffer.byteLength(
      `${csvHeaders.join(",")}\n${csvRows.map((r) => r.map(String).join(",")).join("\n")}`,
      "utf8",
    ) > 3000
  ) {
    csvRows.pop();
  }
  const csvPath = writeCsv(
    artifactsDir,
    `grid_tso_${kind}`,
    csvHeaders,
    csvRows,
  );

  return [
    {
      fetcher: `grid-tso-${kind}`,
      title,
      summary:
        `${publisher}: ${latestLabel} ${round2(latest.mw)} MW at ${latest.at}` +
        `; day peak ${round2(peak.mw)} MW at ${peak.at}` +
        (threshold !== null
          ? `; vs threshold ${threshold} MW (delta ${delta})`
          : "") +
        `. ${observedRows.length} observed interval(s) of ${rows.length} day rows since ${rows[0]!.at}.`,
      sourceUrl,
      publisher,
      retrievedAtUtc: new Date().toISOString(),
      sourceUpdatedAtUtc,
      csvPath,
      mathSummary:
        `latest=${round2(latest.mw)} MW peak=${round2(peak.mw)} MW` +
        (delta !== null ? ` delta ${delta}` : "") +
        ` n=${rows.length}`,
      // Routine unchanged snapshot = research context only; a material
      // event-delta is the ONLY submittable form of this feed.
      contextOnly: materialDelta ? undefined : true,
      materialDelta: materialDelta ? true : undefined,
    },
  ];
}

// ---------------------------------------------------------------------------
// registry
// ---------------------------------------------------------------------------

interface Fetcher {
  name: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  match(m: CompetitionMarket): any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  run(
    m: CompetitionMarket,
    p: any,
    dir: string,
    deps?: RecipeDeps,
  ): Promise<OfficialApiResult[]>;
  /** Whether this fetcher needs search/db deps to be useful. */
  needsDeps?: boolean;
}

const FETCHERS: Fetcher[] = [
  {
    name: "software-release",
    match: matchSoftwareRelease,
    run: (m, p, dir) => fetchSoftwareRelease(m, p, dir),
  },
  {
    name: "metar",
    match: matchMetar,
    run: (m, p, dir, deps) => fetchMetar(m, p, dir, deps),
  },
  {
    name: "usdm",
    match: matchUsdm,
    run: (m, p, dir, deps) => fetchUsdm(m, p, dir, deps),
  },
  // rivers (nws-nwps-stageflow + wsv-pegelonline), weather-metar
  // (open-meteo ensemble), wikipedia (siteinfo extrapolation), and
  // grid-energy (weather forecasts + day-ahead demand forecasts) are ALL
  // disabled — pure forecast/extrapolation candidates earn $0, so the miner
  // must only propose newly published primary facts.
  {
    name: "swpc",
    match: matchSwpc,
    run: (m, p, dir, deps) => fetchSwpc(m, p, dir, deps),
  },
  {
    name: "grid-tso",
    match: matchGridTso,
    run: (m, _p, dir, deps) => fetchOfficialGridTso(m, dir, deps?.db),
  },
  {
    name: "wikipedia",
    match: matchWikipedia,
    run: (m, p, dir, deps) => fetchWikipedia(m, p, dir, deps),
  },
  {
    name: "official-stats",
    match: matchOfficialStatsRecipe,
    run: (m, p, dir) => fetchOfficialStatsRecipe(m, p, dir),
  },
  {
    name: "votes-gov-local",
    match: matchVotesGovLocal,
    run: (m, p, dir, deps) => fetchVotesGovLocal(m, p, dir, deps),
    needsDeps: true,
  },
];

/** US NWS/NWPS river-gauge market — banned (public forecast restatements). */
export function isUsNwsRiverMarket(m: CompetitionMarket): boolean {
  const t = `${m.question}\n${m.resolutionCriteria ?? ""}\n${(m.dataSources ?? []).join("\n")}`;
  return /nwps|water\.noaa\.gov|national water prediction|river forecast/i.test(
    t,
  );
}

export function hasOfficialApiMatch(m: CompetitionMarket): boolean {
  return FETCHERS.some((f) => f.match(m) !== null);
}

/** Name of the first fetcher that matches — the authoritative recipe bucket. */
export function officialApiMatchName(m: CompetitionMarket): string | null {
  return FETCHERS.find((f) => f.match(m) !== null)?.name ?? null;
}

/**
 * Fetchers whose official API payload IS the entire evidence bundle —
 * web search on these markets can only produce restatements, so
 * runResearchCycle skips LLM query planning AND searchWeb entirely.
 * votes-gov-local and official-stats are deliberately NOT pure: they still
 * benefit from targeted primary-record queries / upstream indicators.
 */
export const PURE_DIRECT_FEED_FETCHERS = new Set([
  "metar",
  "usdm",
  "wikipedia",
  "grid-tso",
  "swpc",
  "software-release",
]);

/** Name of the first non-web-search fetcher that matches, or null. */
export function isDirectFeedMarket(m: CompetitionMarket): string | null {
  return (
    FETCHERS.find((f) => f.name !== "votes-gov-local" && f.match(m) !== null)
      ?.name ?? null
  );
}

/** Name ONLY when the market is a pure direct feed (web search skipped). */
export function isPureDirectFeedMarket(
  m: CompetitionMarket,
): string | null {
  return (
    FETCHERS.find(
      (f) => PURE_DIRECT_FEED_FETCHERS.has(f.name) && f.match(m) !== null,
    )?.name ?? null
  );
}

export async function fetchOfficialEvidence(
  m: CompetitionMarket,
  artifactsDir: string,
  deps?: RecipeDeps,
  opts?: { skipFetchers?: Set<string> },
): Promise<OfficialApiResult[]> {
  const out: OfficialApiResult[] = [];
  for (const f of FETCHERS) {
    if (opts?.skipFetchers?.has(f.name)) continue;
    const params = f.match(m);
    if (params === null) continue;
    if (f.needsDeps && !deps) continue;
    try {
      const results = await f.run(m, params, artifactsDir, deps);
      // Firewall: fetcher-error text (exceptions, HTTP 4xx/5xx, stack
      // traces) is NEVER evidence — drop it before extraction/drafting.
      for (const r of results) {
        if (isFetcherErrorText(r.summary) || isFetcherErrorText(r.title)) {
          console.log(
            `[fetcher-error] ${f.name}: dropped error-text result`,
          );
          continue;
        }
        out.push(r);
      }
    } catch (err) {
      console.log(
        `[fetcher-error] ${f.name}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  return out;
}
