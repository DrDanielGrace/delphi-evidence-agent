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
  if (hay.includes("wikipedia") || hay.includes("siteinfo") || hay.includes("wikimedia")) {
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
  const csvPath = writeCsv(
    artifactsDir,
    `grid_tso_${kind}`,
    ["time_utc", "demand_mw", "publish_time"],
    rows.map((r) => [r.at, r.mw, r.published ?? ""]),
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
