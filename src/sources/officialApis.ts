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
import { matchGridEnergy, fetchGridEnergy } from "./recipes/gridEnergy.js";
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
// 6. NOAA SWPC geomagnetic 3-day forecast
// ---------------------------------------------------------------------------

function matchSwpc(m: CompetitionMarket): Record<string, never> | null {
  const hay = haystack(m);
  if (hay.includes("swpc.noaa.gov") || /\bk-?index\b|\bkp\b|geomagnetic/i.test(hay)) {
    return {};
  }
  return null;
}

async function fetchSwpc(
  m: CompetitionMarket,
  _p: Record<string, never>,
  dir: string,
): Promise<OfficialApiResult[]> {
  const text = await getText("https://services.swpc.noaa.gov/text/3-day-geomag-forecast.txt");
  const alerts = await getJson<unknown[]>(
    "https://services.swpc.noaa.gov/products/alerts.json",
  ).catch(() => []);

  // Parse the "Kp Indices" table: header row of UT ranges, then "Mon DD" rows.
  const rows: (string | number | null)[][] = [];
  const slotHours: number[] = [];
  const headerRe = /(\d{2})-(\d{2})UT/g;
  for (const hm of text.matchAll(headerRe)) {
    slotHours.push(Number(hm[1]));
  }
  const dayRe =
    /^\s*([A-Z][a-z]{2})\s+(\d{1,2})\s+((?:\d+\.\d+\s+){7,8}\d+\.\d+)/gm;
  const monthNum: Record<string, number> = {
    Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5,
    Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11,
  };
  const now = new Date();
  let maxKp = 0;
  let dm: RegExpExecArray | null;
  while ((dm = dayRe.exec(text)) !== null) {
    const month = monthNum[dm[1]];
    const day = Number(dm[2]);
    const kps = dm[3].trim().split(/\s+/).map(Number);
    kps.forEach((kp, i) => {
      const h = slotHours[i] ?? i * 3;
      const dt = new Date(Date.UTC(now.getUTCFullYear(), month, day, h));
      rows.push([dt.toISOString(), kp]);
      if (Number.isFinite(kp)) maxKp = Math.max(maxKp, kp);
    });
  }

  // G1 storm probability lines: "Minor Storm ... NN% NN% NN%"
  const g1 = /Minor Storm[^\n]*?(\d+)%[^\d]+(\d+)%[^\d]+(\d+)%/i.exec(text);

  const csvPath = writeCsv(
    dir,
    "swpc_3day_geomag_kp",
    ["slot_start_utc", "predicted_kp"],
    rows,
  );

  return [
    {
      fetcher: "noaa-swpc-geomag",
      title: "NOAA SWPC 3-day geomagnetic forecast",
      summary:
        `Max predicted Kp over window: ${maxKp}` +
        (g1 ? `; minor storm (G1) probabilities ${g1[1]}%/${g1[2]}%/${g1[3]}%` : "") +
        `; ${alerts.length} live alert(s).`,
      sourceUrl: "https://services.swpc.noaa.gov/text/3-day-geomag-forecast.txt",
      publisher: "NOAA Space Weather Prediction Center",
      retrievedAtUtc: new Date().toISOString(),
      csvPath,
      mathSummary: `max Kp = ${maxKp} (G1 storm threshold Kp>=5)${g1 ? `; G1 probs ${g1[1]}/${g1[2]}/${g1[3]}%` : ""}`,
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
  // (open-meteo ensemble), and wikipedia (siteinfo extrapolation) are ALL
  // disabled — pure forecast/extrapolation candidates earn $0, so the miner
  // must only propose newly published primary facts.
  {
    name: "grid-energy",
    match: matchGridEnergy,
    run: (m, p, dir) => fetchGridEnergy(m, p, dir),
  },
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
