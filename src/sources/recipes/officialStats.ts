import type { CompetitionMarket, OfficialApiResult } from "../../types.js";
import { extractTargetStatPeriod, type StatPeriod } from "../../pipeline/factChecks.js";
import {
  extractTargetInstants,
  extractThreshold,
  getJson,
  haystack,
  MONTH_NUM,
  round2,
  writeCsv,
} from "../apiHelpers.js";

/** Is `date` outside the market's target observation period? */
function outsideStatPeriod(date: Date | undefined, target: StatPeriod | null): boolean {
  if (!target || !date) return false;
  if (target.month !== undefined) {
    return !(date.getUTCFullYear() === target.year && date.getUTCMonth() === target.month - 1);
  }
  if (target.quarter !== undefined) {
    return !(
      date.getUTCFullYear() === target.year &&
      Math.floor(date.getUTCMonth() / 3) + 1 === target.quarter
    );
  }
  return false;
}

// ---------------------------------------------------------------------------
// Official statistics recipe — UK ONS monthly GDP + Brazil BCB SGS series.
// ---------------------------------------------------------------------------

export type OfficialStatsParams =
  | { source: "ons" }
  | { source: "bcb"; code: number; label: string; pairWith?: number };

const BCB_SERIES: { match: RegExp; code: number; label: string; pairWith?: number }[] = [
  { match: /fipe|ipc-?fipe/i, code: 193, label: "IPC-Fipe" },
  // IPCA monthly (433) paired with IPCA-15 mid-month preview (7478) — a strong
  // official leading indicator for the full-month print.
  { match: /ipca|inflation|cpi/i, code: 433, label: "IPCA", pairWith: 7478 },
];

export function matchOfficialStats(m: CompetitionMarket): OfficialStatsParams | null {
  const hay = haystack(m);
  // UK ONS only — a bare /\bgdp\b/ would misroute Japan ESRI GDP markets.
  if (/\bons\b|ons\.gov\.uk|\buk\b.{0,30}\bgdp\b/i.test(hay)) {
    return { source: "ons" };
  }
  if (
    hay.includes("ibge.gov.br") ||
    hay.includes("fipe.org.br") ||
    hay.includes("bcb.gov.br") ||
    /ipca|fipe/i.test(hay)
  ) {
    const s: { code: number; label: string; pairWith?: number } = /ipca-15|ipca15/i.test(
      hay,
    )
      ? { code: 7478, label: "IPCA-15" }
      : (BCB_SERIES.find((b) => b.match.test(hay)) ?? BCB_SERIES[1]);
    return { source: "bcb", code: s.code, label: s.label, pairWith: s.pairWith };
  }
  return null;
}

// --- UK ONS monthly GDP -----------------------------------------------------

async function fetchOnsGdp(
  m: CompetitionMarket,
  dir: string,
): Promise<OfficialApiResult[]> {
  const meta = await getJson<{ links?: { latest_version?: { href?: string } } }>(
    "https://api.beta.ons.gov.uk/v1/datasets/gdp-to-four-decimal-places",
  );
  const versionHref = meta.links?.latest_version?.href;
  if (!versionHref) throw new Error("ONS dataset missing latest_version link");
  const obs = await getJson<{
    observations?: {
      dimensions?: Record<string, { id?: string; label?: string }>;
      observation?: string;
    }[];
  }>(
    `${versionHref}/observations?time=*&geography=K02000001&unofficialstandardindustrialclassification=A--T`,
  );
  const points = (obs.observations ?? [])
    .map((o) => {
      const label = o.dimensions?.Time?.id ?? o.dimensions?.time?.id ?? "";
      const mm = /^([A-Za-z]{3})-(\d{2})$/.exec(label);
      const value = Number(o.observation);
      if (!mm || !Number.isFinite(value)) return null;
      const yy = Number(mm[2]);
      const fullYear = yy >= 90 ? 1900 + yy : 2000 + yy;
      const date = new Date(Date.UTC(fullYear, MONTH_NUM[mm[1].toLowerCase()] ?? 0, 1));
      return { label, date, value };
    })
    .filter((x): x is { label: string; date: Date; value: number } => x !== null)
    .sort((a, b) => a.date.getTime() - b.date.getTime());
  const withMom = points.map((pt, i) => ({
    ...pt,
    mom: i > 0 ? round2((pt.value / points[i - 1].value - 1) * 100) : null,
  }));
  const latest = withMom[withMom.length - 1];

  // Target-month seasonal base rate (observation month from the question,
  // e.g. "for Oct 2026", not the release/settlement date).
  const qMonthHit =
    /\b(january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sep|sept|oct|nov|dec)\b/i.exec(
      m.question,
    );
  const target = extractTargetInstants(m)[0];
  const threshold = extractThreshold(m);
  const targetMonth = qMonthHit
    ? MONTH_NUM[qMonthHit[1].toLowerCase()]
    : target?.getUTCMonth();
  const monthRows = withMom.filter(
    (r) => r.mom !== null && r.date.getUTCMonth() === targetMonth,
  );
  const baseRate = (rows: { mom: number | null }[]) => {
    if (!rows.length || threshold === null) return null;
    const hits = rows.filter((r) => (r.mom ?? 0) >= threshold).length;
    const vals = rows.map((r) => r.mom as number).sort((a, b) => a - b);
    const mean = round2(vals.reduce((a, b) => a + b, 0) / vals.length);
    const median = vals[Math.floor(vals.length / 2)];
    return { n: rows.length, hits, pct: round2((hits / rows.length) * 100), mean, median };
  };
  const cutoff10y = latest ? latest.date.getUTCFullYear() - 10 : 0;
  const allHist = baseRate(monthRows);
  const last10y = baseRate(monthRows.filter((r) => r.date.getUTCFullYear() > cutoff10y));
  const monthName =
    targetMonth !== undefined
      ? new Date(Date.UTC(2026, targetMonth, 1)).toLocaleString("en-US", {
          month: "long",
          timeZone: "UTC",
        })
      : null;
  const baseRateText = (b: ReturnType<typeof baseRate>) =>
    b ? `${b.hits}/${b.n} ≥${threshold}% (${b.pct}%), mean ${b.mean}%, median ${b.median}%` : "n/a";

  // Recent 2026 MoM trend (last 6 readings).
  const recent2026 = withMom
    .filter((r) => r.date.getUTCFullYear() >= 2026 && r.mom !== null)
    .slice(-6);

  // CSV rows 1-10: base-rate summary rows, then newest-first observations.
  const summaryRows: (string | number | null)[][] = [
    ["base_rate_all_history", monthName ?? "", allHist ? `${allHist.hits}/${allHist.n}` : "", allHist?.pct ?? "", allHist?.mean ?? "", allHist?.median ?? ""],
    ["base_rate_last_10y", monthName ?? "", last10y ? `${last10y.hits}/${last10y.n}` : "", last10y?.pct ?? "", last10y?.mean ?? "", last10y?.median ?? ""],
    ["latest_reading", latest?.label ?? "", latest?.value ?? "", "", latest?.mom ?? "", ""],
  ];
  const csvPath = writeCsv(
    dir,
    "ons_gdp_monthly_index",
    ["row_type", "month", "gdp_index_or_hits", "hit_pct", "mom_pct_or_mean", "median"],
    [
      ...summaryRows,
      ...[...withMom].reverse().slice(0, 60).map(
        (r): (string | number | null)[] => ["observation", r.label, r.value, "", r.mom ?? "", ""],
      ),
    ],
  );

  return [
    {
      fetcher: "ons-gdp",
      title: "ONS GDP monthly estimate (A-T index, MoM %)",
      summary:
        (latest
          ? `Latest ONS monthly GDP index: ${latest.label} = ${latest.value} (MoM ${latest.mom}%). `
          : "") +
        (monthName && threshold !== null
          ? `${monthName} MoM ≥${threshold}% base rate — all history: ${baseRateText(allHist)}; last 10y: ${baseRateText(last10y)}.`
          : `${withMom.length} monthly observations.`) +
        (recent2026.length
          ? ` 2026 MoM trend: ${recent2026.map((r) => `${r.label} ${r.mom}%`).join(", ")}.`
          : ""),
      sourceUrl:
        "https://www.ons.gov.uk/economy/grossdomesticproductgdp/datasets/gdptofourdecimalplaces",
      publisher: "UK Office for National Statistics",
      retrievedAtUtc: new Date().toISOString(),
      sourceUpdatedAtUtc: latest?.date.toISOString(),
      // A latest reading outside the market's exact target month is context
      // only — never auto-injected as the submittable fact.
      contextOnly: outsideStatPeriod(latest?.date, extractTargetStatPeriod(m)) || undefined,
      csvPath,
      mathSummary:
        latest && monthName && threshold !== null
          ? `MoM% = (idx/prev_idx - 1)*100; ${monthName} ≥${threshold}% base rate all-time ${baseRateText(allHist)}, last-10y ${baseRateText(last10y)}`
          : latest
            ? `MoM% = (${latest.label} ${latest.value} / prev ${withMom[withMom.length - 2]?.value} - 1) * 100 = ${latest.mom}%`
            : undefined,
    },
  ];
}

// --- Brazil BCB SGS ----------------------------------------------------------

interface BcbPoint {
  date: Date;
  value: number;
}

async function fetchBcbSeries(code: number): Promise<BcbPoint[]> {
  const data = await getJson<{ data: string; valor: string }[]>(
    `https://api.bcb.gov.br/dados/serie/bcdata.sgs.${code}/dados/ultimos/20?formato=json`,
  );
  return data
    .map((d) => {
      const [dd, mm, yyyy] = d.data.split("/").map(Number);
      return { date: new Date(Date.UTC(yyyy, mm - 1, dd)), value: Number(d.valor) };
    })
    .filter((d) => Number.isFinite(d.date.getTime()) && Number.isFinite(d.value))
    .sort((a, b) => a.date.getTime() - b.date.getTime());
}

async function fetchBcbStats(
  m: CompetitionMarket,
  p: { code: number; label: string; pairWith?: number },
  dir: string,
): Promise<OfficialApiResult[]> {
  const parsed = await fetchBcbSeries(p.code);
  // IPCA-15 preview pair: for the full-month IPCA question, SGS 7478 is the
  // official mid-month leading indicator.
  const paired = p.pairWith ? await fetchBcbSeries(p.pairWith).catch(() => []) : [];

  const target = extractTargetInstants(m)[0];
  const targetMonth = target?.getUTCMonth();
  const sameMonth =
    targetMonth !== undefined ? parsed.filter((d) => d.date.getUTCMonth() === targetMonth) : [];
  const seasonalBase =
    sameMonth.length >= 2 ? sameMonth.reduce((a, b) => a + b.value, 0) / sameMonth.length : null;
  const latest = parsed[parsed.length - 1];
  const threshold = extractThreshold(m);
  const trailing = (n: number) => {
    const w = parsed.slice(-n);
    return w.length ? round2(w.reduce((a, b) => a + b.value, 0) / w.length) : null;
  };
  const avg3m = trailing(3);
  const avg6m = trailing(6);
  const hitsGe = threshold !== null ? parsed.filter((d) => d.value >= threshold).length : null;

  // IPCA-15 -> full IPCA historical spread (pair months by calendar month).
  let spreadNote = "";
  if (paired.length) {
    const byMonth = new Map<string, number>();
    for (const d of parsed) byMonth.set(d.date.toISOString().slice(0, 7), d.value);
    const spreads = paired
      .map((d) => {
        const full = byMonth.get(d.date.toISOString().slice(0, 7));
        return full !== undefined ? full - d.value : null;
      })
      .filter((v): v is number => v !== null);
    if (spreads.length) {
      const meanSpread = round2(spreads.reduce((a, b) => a + b, 0) / spreads.length);
      const latest15 = paired[paired.length - 1];
      spreadNote =
        ` IPCA-15 preview ${latest15.value}% (${latest15.date.toISOString().slice(0, 10)}); ` +
        `historical IPCA-15 -> full-IPCA spread mean ${meanSpread}pp over ${spreads.length} paired months ` +
        `(implied full-month ~${round2(latest15.value + meanSpread)}%).`;
    }
  }

  // Exact-series honesty: Fipe markets ask for the 1st quadrissemana (4-week)
  // reading — series 193 is MONTHLY context only, never the actual reading.
  const wantsQuadrissemana = /quadrissemana|four-week|4-week|1ª\s*quadrissemana|first\s+four/i.test(
    `${m.question} ${m.resolutionCriteria}`,
  );
  const seriesCaveat = wantsQuadrissemana
    ? " NOTE: SGS 193 is the MONTHLY IPC-Fipe series — context only, NOT the 1st quadrissemana reading the market settles on."
    : "";

  const csvPath = writeCsv(
    dir,
    `bcb_sgs_${p.code}`,
    ["date", "value_pct"],
    [...parsed].reverse().map((d) => [d.date.toISOString().slice(0, 10), d.value]),
  );
  if (paired.length) {
    writeCsv(
      dir,
      `bcb_sgs_${p.pairWith}_preview`,
      ["date", "value_pct"],
      [...paired].reverse().map((d) => [d.date.toISOString().slice(0, 10), d.value]),
    );
  }

  return [
    {
      fetcher: "bcb-sgs",
      title: `BCB SGS ${p.label} (series ${p.code}) — seasonal base rate`,
      summary:
        `Latest ${p.label}: ${latest ? `${latest.value}% (${latest.date.toISOString().slice(0, 10)})` : "n/a"}. ` +
        `Trailing 3-month avg ${avg3m ?? "n/a"}%, 6-month avg ${avg6m ?? "n/a"}%` +
        (hitsGe !== null ? `; ${hitsGe}/${parsed.length} recent readings ≥${threshold}%` : "") +
        (seasonalBase !== null
          ? `. Same-month base rate over ${sameMonth.length} readings: ${round2(seasonalBase)}%.`
          : ".") +
        spreadNote +
        seriesCaveat,
      sourceUrl: `https://api.bcb.gov.br/dados/serie/bcdata.sgs.${p.code}/dados/ultimos/20?formato=json`,
      publisher: "Banco Central do Brasil / IBGE",
      retrievedAtUtc: new Date().toISOString(),
      sourceUpdatedAtUtc: latest?.date.toISOString(),
      // Wrong-period readings (e.g. Oct on a Nov IPCA market) and the monthly
      // SGS-193 series on a quadrissemana Fipe market are context only.
      contextOnly:
        outsideStatPeriod(latest?.date, extractTargetStatPeriod(m)) ||
        wantsQuadrissemana ||
        undefined,
      csvPath,
      mathSummary:
        `mean of ${sameMonth.length} same-month readings = ${seasonalBase !== null ? round2(seasonalBase) : "n/a"}%` +
        `; 3m avg ${avg3m ?? "n/a"}%, 6m avg ${avg6m ?? "n/a"}%` +
        (hitsGe !== null ? `; ${hitsGe}/${parsed.length} ≥${threshold}%` : "") +
        spreadNote,
    },
  ];
}

export async function fetchOfficialStats(
  m: CompetitionMarket,
  p: OfficialStatsParams,
  dir: string,
): Promise<OfficialApiResult[]> {
  return p.source === "ons" ? fetchOnsGdp(m, dir) : fetchBcbStats(m, p, dir);
}
