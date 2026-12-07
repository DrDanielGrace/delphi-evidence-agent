import type { CompetitionMarket, OfficialApiResult } from "../types.js";
import type { DelphiDb } from "../db/sqlite.js";
import type { Config } from "../config/env.js";
import type { ProviderRouter } from "../llm/providerRouter.js";
import {
  extractTargetInstants,
  extractThreshold,
  getJson,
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

export function matchWeather(m: CompetitionMarket): null {
  // weather-metar / open-meteo ensemble markets are banned (synthetic
  // projections earned $0) — no fetcher, never proposed again.
  return null;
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
      contextOnly: reached ? undefined : true,
    },
  ];
}

// ---------------------------------------------------------------------------
// 7. Wikipedia siteinfo & growth rate
// ---------------------------------------------------------------------------

function matchWikipedia(m: CompetitionMarket): Record<string, never> | null {
  const hay = haystack(m);
  if (hay.includes("wikipedia") || hay.includes("siteinfo") || hay.includes("wikimedia")) {
    return {};
  }
  return null;
}

async function fetchWikipedia(
  m: CompetitionMarket,
  _p: Record<string, never>,
  dir: string,
): Promise<OfficialApiResult[]> {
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
  // rivers (nws-nwps-stageflow + wsv-pegelonline), weather-metar
  // (open-meteo ensemble), wikipedia (siteinfo extrapolation), and
  // grid-energy (weather forecasts + day-ahead demand forecasts) are ALL
  // disabled — pure forecast/extrapolation candidates earn $0, so the miner
  // must only propose newly published primary facts.
  { name: "swpc", match: matchSwpc, run: fetchSwpc },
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

export async function fetchOfficialEvidence(
  m: CompetitionMarket,
  artifactsDir: string,
  deps?: RecipeDeps,
): Promise<OfficialApiResult[]> {
  const out: OfficialApiResult[] = [];
  for (const f of FETCHERS) {
    const params = f.match(m);
    if (params === null) continue;
    if (f.needsDeps && !deps) continue;
    try {
      const results = await f.run(m, params, artifactsDir, deps);
      out.push(...results);
    } catch (err) {
      out.push({
        fetcher: f.name,
        title: `${f.name} fetch failed`,
        summary: `Fetcher error: ${err instanceof Error ? err.message : String(err)}`,
        sourceUrl: "",
        publisher: "",
        retrievedAtUtc: new Date().toISOString(),
      });
    }
  }
  return out;
}
