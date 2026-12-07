import type { CompetitionMarket, OfficialApiResult } from "../../types.js";
import {
  extractTargetInstants,
  extractThreshold,
  getJson,
  haystack,
  round2,
  writeCsv,
} from "../apiHelpers.js";

// ---------------------------------------------------------------------------
// Grid / energy recipe — official system-operator series + weather drivers
// (cold/wind drive heating & electricity demand; HDD drives gas storage draws).
// ---------------------------------------------------------------------------

export type GridParams =
  | { kind: "elexon" }
  | { kind: "spain_ree" }
  | { kind: "caiso" }
  | { kind: "eia_gas" };

export function matchGridEnergy(m: CompetitionMarket): GridParams | null {
  const hay = haystack(m);
  if (hay.includes("bmrs") || hay.includes("elexon")) return { kind: "elexon" };
  if (hay.includes("ree.es") || hay.includes("red electrica") || /\bree\b/.test(hay)) {
    return { kind: "spain_ree" };
  }
  if (hay.includes("caiso") || hay.includes("oasis.caiso")) return { kind: "caiso" };
  if (
    hay.includes("eia.gov") &&
    (hay.includes("gas storage") || hay.includes("natural gas") || hay.includes("bcf"))
  ) {
    return { kind: "eia_gas" };
  }
  return null;
}

interface CitySpot {
  name: string;
  lat: number;
  lon: number;
  weight?: number;
}

const GRID_CITIES: Record<GridParams["kind"], CitySpot[]> = {
  elexon: [
    { name: "London", lat: 51.5074, lon: -0.1278, weight: 0.6 },
    { name: "Manchester", lat: 53.4808, lon: -2.2426, weight: 0.4 },
  ],
  spain_ree: [
    { name: "Madrid", lat: 40.4168, lon: -3.7038, weight: 0.6 },
    { name: "Barcelona", lat: 41.3874, lon: 2.1686, weight: 0.4 },
  ],
  caiso: [
    { name: "Los Angeles", lat: 34.0522, lon: -118.2437, weight: 0.5 },
    { name: "San Francisco", lat: 37.7749, lon: -122.4194, weight: 0.25 },
    { name: "Sacramento", lat: 38.5816, lon: -121.4944, weight: 0.25 },
  ],
  eia_gas: [
    { name: "Chicago", lat: 41.8781, lon: -87.6298, weight: 0.3 },
    { name: "New York", lat: 40.7128, lon: -74.006, weight: 0.3 },
    { name: "Dallas", lat: 32.7767, lon: -96.797, weight: 0.2 },
    { name: "Atlanta", lat: 33.749, lon: -84.388, weight: 0.2 },
  ],
};

interface CityWeather {
  city: CitySpot;
  /** mean 2m temp (C) over the market's target day; null if out of range. */
  meanTempC: number | null;
  meanWindMs: number | null;
  /** HDD vs 18C base over the target day. */
  hdd: number | null;
}

async function fetchCityWeather(city: CitySpot, target: Date): Promise<CityWeather> {
  try {
    const targetDate = target.toISOString().slice(0, 10);
    const data = await getJson<{ hourly?: Record<string, unknown> }>(
      `https://api.open-meteo.com/v1/forecast?latitude=${city.lat}&longitude=${city.lon}` +
        `&hourly=temperature_2m,wind_speed_10m&forecast_days=${Math.min(
          16,
          Math.max(2, Math.ceil((target.getTime() - Date.now()) / 86_400_000) + 1),
        )}&timezone=UTC`,
    );
    const times = (data.hourly?.time as string[] | undefined) ?? [];
    const temps = (data.hourly?.temperature_2m as (number | null)[] | undefined) ?? [];
    const winds = (data.hourly?.wind_speed_10m as (number | null)[] | undefined) ?? [];
    const dayIdx = times
      .map((t, i) => ({ t, i }))
      .filter(({ t }) => t.slice(0, 10) === targetDate)
      .map(({ i }) => i);
    const dayTemps = dayIdx.map((i) => temps[i]).filter((v): v is number => typeof v === "number");
    const dayWinds = dayIdx.map((i) => winds[i]).filter((v): v is number => typeof v === "number");
    const meanTempC = dayTemps.length ? dayTemps.reduce((a, b) => a + b, 0) / dayTemps.length : null;
    const meanWindMs = dayWinds.length ? dayWinds.reduce((a, b) => a + b, 0) / dayWinds.length : null;
    const hdd = meanTempC !== null ? Math.max(0, 18 - meanTempC) : null;
    return { city, meanTempC: meanTempC !== null ? round2(meanTempC) : null, meanWindMs: meanWindMs !== null ? round2(meanWindMs) : null, hdd: hdd !== null ? round2(hdd) : null };
  } catch {
    return { city, meanTempC: null, meanWindMs: null, hdd: null };
  }
}

function popWeightedHdd(weather: CityWeather[]): number | null {
  const usable = weather.filter((w) => w.hdd !== null && (w.city.weight ?? 0) > 0);
  if (!usable.length) return null;
  const wsum = usable.reduce((a, b) => a + (b.city.weight ?? 0), 0);
  return round2(usable.reduce((a, b) => a + b.hdd! * (b.city.weight ?? 0), 0) / wsum);
}

async function fetchElexonGrid(
  m: CompetitionMarket,
  dir: string,
): Promise<OfficialApiResult[]> {
  const threshold = extractThreshold(m);
  const target = extractTargetInstants(m)[0] ?? new Date(Date.now() + 24 * 3600e3);
  const forecast = await getJson<
    | {
        data?: {
          startTime?: string;
          settlementDate?: string;
          settlementPeriod?: number;
          demand?: number;
          nationalDemand?: number;
          transmissionSystemDemand?: number;
        }[];
      }
    | {
        startTime?: string;
        settlementDate?: string;
        settlementPeriod?: number;
        demand?: number;
        nationalDemand?: number;
        transmissionSystemDemand?: number;
      }[]
  >("https://data.elexon.co.uk/bmrs/api/v1/forecast/demand/day-ahead");
  const outturn = await getJson<Record<string, unknown>>(
    "https://data.elexon.co.uk/bmrs/api/v1/demand/outturn/daily",
  ).catch(() =>
    getJson<Record<string, unknown>>(
      "https://data.elexon.co.uk/bmrs/api/v1/demand/outturn/summary",
    ).catch(() => null),
  );
  const weather = await Promise.all(
    GRID_CITIES.elexon.map((c) => fetchCityWeather(c, target)),
  );

  const list = Array.isArray(forecast)
    ? forecast
    : Array.isArray((forecast as { data?: unknown[] }).data)
      ? (forecast as {
          data: {
            startTime?: string;
            settlementDate?: string;
            settlementPeriod?: number;
            demand?: number;
            nationalDemand?: number;
            transmissionSystemDemand?: number;
          }[];
        }).data
      : [];
  const demandOf = (e: (typeof list)[number]): number | null =>
    e.nationalDemand ?? e.demand ?? e.transmissionSystemDemand ?? null;
  const peak = list.reduce<number | null>(
    (acc, e) => {
      const v = demandOf(e);
      return v !== null ? Math.max(acc ?? -Infinity, v) : acc;
    },
    null,
  );
  // Demand forecast at the market's target half-hour (closest period start).
  const atTargetRow = list
    .filter((e) => e.startTime)
    .sort(
      (a, b) =>
        Math.abs(new Date(a.startTime!).getTime() - target.getTime()) -
        Math.abs(new Date(b.startTime!).getTime() - target.getTime()),
    )[0];
  const atTarget = atTargetRow ? demandOf(atTargetRow) : null;

  const weatherSummary = weather
    .map((w) => `${w.city.name}: ${w.meanTempC ?? "?"}°C, wind ${w.meanWindMs ?? "?"} m/s`)
    .join("; ");
  const rows: (string | number | null)[][] = [
    [
      "summary_demand_at_target_mw",
      atTargetRow?.startTime ?? target.toISOString(),
      atTarget,
      `day-ahead national demand forecast at ${atTargetRow?.startTime ?? "n/a"}` +
        (threshold !== null && atTarget !== null
          ? ` vs threshold ${threshold} MW (delta ${round2(atTarget - threshold)})`
          : ""),
    ],
    ["summary_peak_demand_mw", target.toISOString().slice(0, 10), peak, "max over day-ahead forecast"],
    ...weather.map(
      (w): (string | number | null)[] => [
        `weather_${w.city.name}`,
        target.toISOString().slice(0, 10),
        w.meanTempC,
        `wind ${w.meanWindMs ?? "?"} m/s, HDD ${w.hdd ?? "?"}`,
      ],
    ),
    ...list.map(
      (e) =>
        [
          "settlement_period",
          e.startTime ?? e.settlementDate ?? null,
          demandOf(e),
          `SP ${e.settlementPeriod ?? "?"}`,
        ] as (string | number | null)[],
    ),
  ];
  const csvPath = writeCsv(
    dir,
    "elexon_demand_weather",
    ["row_type", "date_or_period", "value_mw_or_temp_c", "note"],
    rows,
  );

  return [
    {
      fetcher: "elexon-grid",
      title: "Elexon GB day-ahead demand forecast + weather drivers",
      summary:
        `${list.length} settlement periods in day-ahead national demand forecast; ` +
        `demand at target (${atTargetRow?.startTime ?? "n/a"}) = ${atTarget ?? "n/a"} MW` +
        (threshold !== null && atTarget !== null
          ? ` vs threshold ${threshold} MW (delta ${round2(atTarget - threshold)})`
          : "") +
        `; forecast peak ${peak ?? "n/a"} MW` +
        `. Weather drivers on ${target.toISOString().slice(0, 10)}: ${weatherSummary} (cold & low wind push INDO demand up).`,
      sourceUrl: "https://data.elexon.co.uk/bmrs/api/v1/forecast/demand/day-ahead",
      publisher: "Elexon Insights BMRS + Open-Meteo",
      retrievedAtUtc: new Date().toISOString(),
      csvPath,
      mathSummary:
        `atTarget=${atTarget ?? "n/a"} MW (${atTargetRow?.startTime ?? "n/a"}); ` +
        `max(day-ahead demand)=${peak ?? "n/a"} MW; weather=${weatherSummary}; outturn fetched=${outturn ? "yes" : "no"}`,
    },
  ];
}

async function fetchRegionalGrid(
  m: CompetitionMarket,
  kind: Exclude<GridParams["kind"], "elexon">,
  dir: string,
): Promise<OfficialApiResult[]> {
  const target = extractTargetInstants(m)[0] ?? new Date(Date.now() + 24 * 3600e3);
  const threshold = extractThreshold(m);
  const weather = await Promise.all(GRID_CITIES[kind].map((c) => fetchCityWeather(c, target)));
  const label =
    kind === "spain_ree"
      ? "Spain REE peninsula demand"
      : kind === "caiso"
        ? "CAISO California demand"
        : "EIA Lower-48 natural gas storage";
  const hdd = popWeightedHdd(weather);
  const weatherSummary = weather
    .map((w) => `${w.city.name}: ${w.meanTempC ?? "?"}°C, wind ${w.meanWindMs ?? "?"} m/s, HDD ${w.hdd ?? "?"}`)
    .join("; ");

  const rows: (string | number | null)[][] = [
    [
      "population_weighted_hdd",
      target.toISOString().slice(0, 10),
      hdd,
      kind === "eia_gas" ? "18C base; heating demand drives storage withdrawals" : null,
    ],
    ...weather.map(
      (w): (string | number | null)[] => [
        `weather_${w.city.name}`,
        target.toISOString().slice(0, 10),
        w.meanTempC,
        `wind ${w.meanWindMs ?? "?"} m/s, HDD ${w.hdd ?? "?"}, weight ${w.city.weight ?? "-"}`,
      ],
    ),
  ];
  const csvPath = writeCsv(
    dir,
    `${kind}_weather_drivers`,
    ["row_type", "date", "value", "note"],
    rows,
  );

  return [
    {
      fetcher: `grid-${kind}`,
      title: `${label} — weather demand drivers`,
      summary:
        `${label}: regional weather on ${target.toISOString().slice(0, 10)} -> ${weatherSummary}` +
        (hdd !== null ? `. Population-weighted HDD=${hdd} (18C base)` : "") +
        (threshold !== null ? `; market threshold ${threshold}` : ""),
      sourceUrl: "https://api.open-meteo.com/v1/forecast",
      publisher: "Open-Meteo (weather driver analysis)",
      retrievedAtUtc: new Date().toISOString(),
      csvPath,
      mathSummary: `pop-weighted HDD=${hdd ?? "n/a"}; cities=${weatherSummary}` +
        (threshold !== null ? `; threshold=${threshold}` : ""),
    },
  ];
}

export async function fetchGridEnergy(
  m: CompetitionMarket,
  p: GridParams,
  dir: string,
): Promise<OfficialApiResult[]> {
  return p.kind === "elexon"
    ? fetchElexonGrid(m, dir)
    : fetchRegionalGrid(m, p.kind, dir);
}
