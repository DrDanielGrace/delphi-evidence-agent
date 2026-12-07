import type { CompetitionMarket } from "../types.js";

export type MarketRecipe =
  | "river"
  | "weather_metar"
  | "grid_energy"
  | "official_stats"
  | "software_release"
  | "votes_gov_local"
  | "generic";

export interface MarketRulesSpec {
  recipe: MarketRecipe;
  /** Signed numeric threshold (e.g. -1 for "-1°C or lower"). */
  threshold: number | null;
  comparator: ">=" | ">" | "<=" | "<" | null;
  unit:
    | "ft"
    | "m"
    | "cm"
    | "C"
    | "F"
    | "MW"
    | "Bcf"
    | "Mt"
    | "%"
    | "Kp"
    | "articles"
    | "count"
    | null;
  /** Event valid time (the moment the reading/forecast applies to). */
  targetTimeUtc: string | null;
  /** Settlement/evidence deadline — distinct from the event time. */
  settlementDeadlineUtc: string | null;
  aggregation: "instant" | "daily_min" | "daily_max" | "period_max" | "release_by_deadline";
  /** Gauge LID / ICAO / owner/repo / series code when identifiable. */
  stationOrSeries: string | null;
  /** Exact-series flag (e.g. "first four-week Dec 2026" vs generic monthly). */
  exactSeriesRequirement: string | null;
}

const MONTH_NUM: Record<string, number> = {
  jan: 0, january: 0, feb: 1, february: 1, mar: 2, march: 2,
  apr: 3, april: 3, may: 4, jun: 5, june: 5, jul: 6, july: 6,
  aug: 7, august: 7, sep: 8, sept: 8, september: 8, oct: 9, october: 9,
  nov: 10, november: 10, dec: 11, december: 11,
};
const MONTH_RE =
  "(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)";

/** Timezone abbreviations -> offset hours from UTC. */
const TZ_OFFSET_H: Record<string, number> = {
  utc: 0, gmt: 0, z: 0,
  cet: 1, cest: 2, met: 1,
  pst: -8, pdt: -7, pt: -8, pacific: -8,
  est: -5, edt: -4, et: -5, eastern: -5,
  cst: -6, cdt: -5, mst: -7, mdt: -6,
  hst: -10, jst: 9, kst: 9, art: -3, brt: -3, bst: 1, ist: 5.5,
};

// ---------------------------------------------------------------------------
// Threshold extraction — strict signed, ignoring clock times, dates, years,
// versions (1.27.5), and bill/case numbers (T-57/24, bare 1591).
// ---------------------------------------------------------------------------

const UNIT_RE =
  /(°\s*C|°C|°\s*F|°F|degC|degF|feet|ft\b|cm\b|meters?|metres?|\bMW\b|\bGW\b|\bBcf\b|\bMt\b|\bKp\b|knots?|%|percent|articles?|pages?|points?)/i;

function unitOf(raw: string): MarketRulesSpec["unit"] {
  const u = raw.replace(/\s/g, "").toLowerCase();
  if (u === "°c" || u === "degc" || u === "c") return "C";
  if (u === "°f" || u === "degf" || u === "f") return "F";
  if (u === "ft" || u === "feet") return "ft";
  if (u === "cm") return "cm";
  if (u === "mw" || u === "gw") return "MW";
  if (u === "bcf") return "Bcf";
  if (u === "mt") return "Mt";
  if (u === "kp") return "Kp";
  if (u === "%" || u === "percent") return "%";
  if (u === "article" || u === "articles") return "articles";
  if (u === "m" || u === "meter" || u === "meters" || u === "metre" || u === "metres") return "m";
  if (u === "knot" || u === "knots") return "count";
  if (u === "page" || u === "pages" || u === "point" || u === "points") return "count";
  return null;
}

/** Masks substrings that must never be read as thresholds. */
function maskNoise(text: string): string {
  let t = ` ${text} `;
  t = t.replace(/\d{1,2}:\d{2}(?::\d{2})?/g, " ");                 // clock times
  t = t.replace(/\bT-\d+\/\d+\b/gi, " ");                          // case numbers T-57/24
  t = t.replace(/\bv?\d+\.\d+(?:\.\d+)+\b/g, " ");                 // versions 1.27.5
  t = t.replace(/\b(?:19|20)\d{2}\b/g, " ");                       // years
  t = t.replace(
    new RegExp(`\\b${MONTH_RE}\\s+\\d{1,2}(?:st|nd|rd|th)?\\b`, "gi"),
    " ",
  );                                                             // Dec 8 / October 3rd
  t = t.replace(/\b\d{4}-\d{2}-\d{2}T\d[\d:.]*Z?\b/g, " ");        // ISO stamps
  return t;
}

function num(s: string): number {
  return Number(s.replace(/,/g, ""));
}

function findThreshold(
  text: string,
): { threshold: number; comparator: MarketRulesSpec["comparator"]; unit: MarketRulesSpec["unit"] } | null {
  const masked = maskNoise(text);

  // Pass 1: comparator word/symbol directly followed by number (+unit).
  const cmpNum = new RegExp(
    `(≥|>=|<=|≤|>|<|at least|at most|or more|or higher|or lower|or less|` +
      `above|below|over|under|exceed(?:s|ing)?|reach(?:es)?|drop(?:s)? below|` +
      `rise(?:s)? above|threshold of|minimum of|maximum of|of)` +
      `\\s*(?:a\\s+)?(?:about\\s+|around\\s+|approximately\\s+)?` +
      `(-?\\d[\\d,]*(?:\\.\\d+)?)\\s*(${UNIT_RE.source.slice(1, -1)})?`,
    "gi",
  );
  let m: RegExpExecArray | null;
  while ((m = cmpNum.exec(masked)) !== null) {
    const op = m[1].toLowerCase();
    // Bare "of"/"over" is too weak alone — require a unit nearby.
    const weakOp = /^(of|over|above|below|under|reach(?:es)?)$/.test(op);
    const unit = m[3] ? unitOf(m[3]) : null;
    if (weakOp && !unit) continue;
    let comparator: MarketRulesSpec["comparator"];
    if (op === "<" || op === "≤" || op === "<=" || /at most|or lower|or less|maximum of/.test(op)) {
      comparator = op === "<" ? "<" : "<=";
    } else if (op === ">" || op === "≥" || op === ">=" || /at least|or more|or higher|threshold of|minimum of/.test(op)) {
      comparator = op === ">" ? ">" : ">=";
    } else if (/below|under|drop/.test(op)) comparator = "<";
    else if (/above|over|exceed|more than/.test(op)) comparator = ">";
    else comparator = ">=";
    return { threshold: num(m[2]), comparator, unit };
  }

  // Pass 1b: number (+unit) FOLLOWED by a comparator phrase —
  // "-1°C or lower", "0.50% or more", "24 ft or higher".
  const numCmp = new RegExp(
    `(-?\\d[\\d,]*(?:\\.\\d+)?)\\s*(${UNIT_RE.source.slice(1, -1)})?\\s*` +
      `(or more|or higher|or lower|or less|or above|or below|above|below|over|under|higher|lower)\\b`,
    "gi",
  );
  while ((m = numCmp.exec(masked)) !== null) {
    const unit = m[2] ? unitOf(m[2]) : null;
    const op = m[3].toLowerCase();
    // Bare above/below/over/under/higher/lower without a unit is too weak.
    if (/^(above|below|over|under|higher|lower)$/.test(op) && !unit) continue;
    let comparator: MarketRulesSpec["comparator"];
    if (/or lower|or less/.test(op)) comparator = "<=";
    else if (/or more|or higher|or above/.test(op)) comparator = ">=";
    else if (/below|under|lower/.test(op)) comparator = "<";
    else comparator = ">";
    return { threshold: num(m[1]), comparator, unit };
  }

  // Pass 2: number directly attached to a unit ("-1°C", "42,500 MW", "38°F").
  const numUnit = new RegExp(`(-?\\d[\\d,]*(?:\\.\\d+)?)\\s*(${UNIT_RE.source.slice(1, -1)})`, "gi");
  while ((m = numUnit.exec(masked)) !== null) {
    const unit = unitOf(m[2]);
    if (!unit) continue;
    // Percentages: only treat as threshold when a comparator keyword is near.
    return { threshold: num(m[1]), comparator: null, unit };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Time parsing — timezone-aware event time vs settlement deadline.
// ---------------------------------------------------------------------------

const TIME_RE =
  /(\d{1,2}):(\d{2})(?::\d{2})?\s*(?:hours?|h)?\s*(UTC|GMT|CET|CEST|PST|PDT|EST|EDT|CST|MST|HST|JST|ART|BRT|BST|Pacific|Eastern|Z|z)?/gi;

function tzOffsetMinutes(abbr: string | undefined): number {
  if (!abbr) return 0;
  const off = TZ_OFFSET_H[abbr.toLowerCase()];
  return off !== undefined ? Math.round(off * 60) : 0;
}

/** All candidate event times (dates in the question carrying an explicit time). */
function eventTimesFromQuestion(question: string): Date[] {
  const out: Date[] = [];
  const build = (
    year: number,
    monthIdx: number,
    day: number,
    hh: number,
    mm: number,
    tz: string | undefined,
  ): Date => new Date(Date.UTC(year, monthIdx, day, hh, mm) - tzOffsetMinutes(tz) * 60e3);

  // "<time> <tz> on <Mon> <D>, <YYYY>" e.g. "12:00 UTC on Dec 8, 2026",
  // "20:30 CET on December 10 2026".
  const reA = new RegExp(
    `(\\d{1,2}):(\\d{2})\\s*(UTC|GMT|CET|CEST|PST|PDT|EST|EDT|CST|MST|HST|JST|ART|BRT|BST|Pacific|Eastern|Z)?` +
      `\\s*(?:on|of)?\\s*(${MONTH_RE})\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?,?\\s*(\\d{4})`,
    "gi",
  );
  // "<Mon> <D>, <YYYY> at <time> <tz>" e.g. "December 8, 2026 at 17:00 Pacific".
  const reB = new RegExp(
    `(${MONTH_RE})\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?,?\\s*(\\d{4})` +
      `\\s*(?:at|by)?\\s*(\\d{1,2}):(\\d{2})\\s*(UTC|GMT|CET|CEST|PST|PDT|EST|EDT|CST|MST|HST|JST|ART|BRT|BST|Pacific|Eastern|Z)?`,
    "gi",
  );
  let m: RegExpExecArray | null;
  while ((m = reA.exec(question)) !== null) {
    out.push(
      build(
        Number(m[6]),
        MONTH_NUM[m[4].toLowerCase().replace(/\.$/, "")] ?? 0,
        Number(m[5]),
        Number(m[1]),
        Number(m[2]),
        m[3],
      ),
    );
  }
  while ((m = reB.exec(question)) !== null) {
    out.push(
      build(
        Number(m[3]),
        MONTH_NUM[m[1].toLowerCase().replace(/\.$/, "")] ?? 0,
        Number(m[2]),
        Number(m[4]),
        Number(m[5]),
        m[6],
      ),
    );
  }
  return out.filter((d) => Number.isFinite(d.getTime()));
}

/** Settlement/evidence deadline: last ISO timestamp in the criteria text. */
function settlementDeadline(resolutionCriteria: string): Date | null {
  const iso = [...resolutionCriteria.matchAll(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?Z?/g)]
    .map((x) => Date.parse(x[0]))
    .filter(Number.isFinite)
    .map((t) => new Date(t));
  return iso.length ? iso[iso.length - 1] : null;
}

// ---------------------------------------------------------------------------
// Recipe detection + entity extraction.
// ---------------------------------------------------------------------------

// NWS 5-char gauge LID (3-4 letters + 1-2 digits) — e.g. `(ABCD1)`, `gauge ABCD1`.
const NWPS_LID_RE = /\b([A-Z]{3,4}\d{1,2})\b/;
// ICAO station code — any standalone 4-letter uppercase token in METAR text.
const ICAO_RE = /\b([A-Z]{4})\b/;

function detectStation(
  text: string,
  recipe: MarketRecipe,
): string | null {
  if (recipe === "river") {
    const g = /gauges?\/([A-Za-z0-9]+)/i.exec(text);
    if (g) return g[1].toUpperCase();
    const named = /gauge\s+at\s+([A-Z][a-zA-Z]+)/.exec(text);
    if (named) return named[1];
    const lid = NWPS_LID_RE.exec(text);
    if (lid) return lid[1];
  }
  if (recipe === "weather_metar") {
    const g = ICAO_RE.exec(text);
    if (g && /^[A-Z]{4}$/.test(g[1])) return g[1];
    if (/Central Park|New York City|\bNYC\b/i.test(text)) return "KNYC";
  }
  return null;
}

export function parseMarketRules(m: CompetitionMarket): MarketRulesSpec {
  const q = m.question ?? "";
  const rc = m.resolutionCriteria ?? "";
  const text = `${q}\n${rc}\n${(m.dataSources ?? []).join("\n")}`;
  const low = text.toLowerCase();

  // ---- recipe ----
  let recipe: MarketRecipe = "generic";
  if (
    /water\.noaa\.gov\/gauges|nwps|pegelonline|wsv\.de|river|stage|gauge/i.test(low) &&
    /(ft|cm|stage|gauge|level|pegel)/i.test(low)
  ) {
    recipe = "river";
  } else if (
    /metar|aviationweather|temperature|°c|°f|central park/i.test(low)
  ) {
    recipe = "weather_metar";
  } else if (
    /elexon|bmrs|demand|grid|ree\b|caiso|eia|gas storage|\bMW\b|gigawatt|electricity/i.test(low)
  ) {
    recipe = "grid_energy";
  } else if (
    /github\.com|golang|kubernetes|oven-sh|node\.?js|\bbun\s+v?\d|\bgo\s+v?\d|releas(?:e|ed|es)\s+v?\d+\.\d+\.\d+/i.test(low)
  ) {
    recipe = "software_release";
  } else if (
    /ons\.gov|ons\b|\bgdp\b|bcb\.gov|fipe|ipca|inflation|cpi\b|ons\b|statistics|census/i.test(low)
  ) {
    recipe = "official_stats";
  } else if (
    /votes_government|cities_local|local_language/i.test(m.category) ||
    // Question + source URLs only: resolutionCriteria boilerplate contains
    // "resolution"/"court" on every market and must not trigger this bucket.
    /parliament|council|court|vote|bill|\bresolution\b|election|docket|agenda|verdict|lawsuit/i.test(
      `${q}\n${(m.dataSources ?? []).join("\n")}`,
    )
  ) {
    recipe = "votes_gov_local";
  }

  // ---- threshold / comparator / unit ----
  const t = findThreshold(`${q}\n${rc}`);

  // ---- times ----
  const events = eventTimesFromQuestion(q);
  let target = events[0] ?? null;
  // Question may name a date without a clock time; fall back to midday UTC.
  if (!target) {
    const d = new RegExp(`(${MONTH_RE})\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?,?\\s*(\\d{4})`, "i").exec(q);
    if (d) {
      target = new Date(
        Date.UTC(Number(d[3]), MONTH_NUM[d[1].toLowerCase()] ?? 0, Number(d[2]), 12, 0),
      );
    }
  }
  // Time-of-day alone ("20:30 CET") with a separate date elsewhere in question.
  if (target) {
    const tm = new RegExp(
      `(\\d{1,2}):(\\d{2})\\s*(UTC|GMT|CET|CEST|PST|PDT|EST|EDT|CST|MST|HST|JST|ART|BRT|BST|Pacific|Eastern|Z)`,
      "i",
    ).exec(q);
    if (tm && events.length === 0) {
      target = new Date(
        Date.UTC(target.getUTCFullYear(), target.getUTCMonth(), target.getUTCDate()) -
          0 +
          (Number(tm[1]) * 60 + Number(tm[2]) - tzOffsetMinutes(tm[3])) * 60e3,
      );
    }
  }
  // Explicit deadline in the criteria wins; market evidence cutoff is the
  // fallback only when the criteria carries no timestamp.
  const deadline =
    settlementDeadline(rc) ?? settlementDeadline(m.evidenceCutoffAt ?? "");

  // ---- aggregation ----
  let aggregation: MarketRulesSpec["aggregation"] = "instant";
  if (/min(?:imum)?\s+temp|low\s+temp|daily\s+(min|low)|coldest/i.test(text)) {
    aggregation = "daily_min";
  } else if (/max(?:imum)?\s+temp|high\s+temp|daily\s+(max|high)|warmest/i.test(text)) {
    aggregation = "daily_max";
  } else if (/highest|peak|period\s+max|recorded.*window/i.test(text)) {
    aggregation = "period_max";
  } else if (/release|publish|announce|report|bulletin|docket|filed/i.test(text)) {
    aggregation = "release_by_deadline";
  }

  // ---- station / series / exact-series requirement ----
  const stationOrSeries =
    recipe === "river" || recipe === "weather_metar"
      ? detectStation(text, recipe)
      : recipe === "software_release"
        ? (() => {
            const gh = /github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)/i.exec(text);
            if (gh) return `${gh[1]}/${gh[2]}`;
            const repo = /\b(golang\/go|kubernetes\/kubernetes|oven-sh\/bun|nodejs\/node)\b/i.exec(text);
            if (repo) return repo[1];
            if (/kubernetes/i.test(text)) return "kubernetes/kubernetes";
            if (/oven-sh|\bbun\b/i.test(text)) return "oven-sh/bun";
            if (/node\.?js|nodejs/i.test(text)) return "nodejs/node";
            if (/golang|\bgo\s+v?\d/i.test(text)) return "golang/go";
            return null;
          })()
        : null;

  let exactSeriesRequirement: string | null = null;
  if (/quadrissemana|four-week|4-week|first\s+four/i.test(text)) {
    const mo = new RegExp(`(${MONTH_RE})\\s+(\\d{4})`, "i").exec(text);
    exactSeriesRequirement = mo
      ? `first four-week (1ª quadrissemana) reading for ${mo[1]} ${mo[2]} — NOT the plain monthly series`
      : "first four-week (1ª quadrissemana) reading — NOT the plain monthly series";
  } else if (/first\s+estimate|firstestimate/i.test(text) && /gdp/i.test(text)) {
    const mo = new RegExp(`(${MONTH_RE})\\s+(\\d{4})`, "i").exec(text);
    exactSeriesRequirement = mo
      ? `${mo[1]} ${mo[2]} monthly GDP first estimate, MoM`
      : "monthly GDP first estimate, MoM";
  } else if (recipe === "software_release") {
    const v = /\bv?(\d+\.\d+(?:\.\d+)?)\b/.exec(q);
    if (v) exactSeriesRequirement = `release version ${v[1]}`;
  }

  return {
    recipe,
    threshold: t?.threshold ?? null,
    comparator: t?.comparator ?? null,
    unit: t?.unit ?? null,
    targetTimeUtc: target?.toISOString() ?? null,
    settlementDeadlineUtc: deadline?.toISOString() ?? null,
    aggregation,
    stationOrSeries,
    exactSeriesRequirement,
  };
}
