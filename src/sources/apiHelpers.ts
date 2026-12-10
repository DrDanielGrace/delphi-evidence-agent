import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { CompetitionMarket } from "../types.js";

export const UA = "cg-research-miner/1.0 (evidence miner; contact via delphi)";
const FETCH_TIMEOUT_MS = 15_000;

export async function getJson<T = unknown>(
  url: string,
  init: RequestInit = {},
): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: { "User-Agent": UA, Accept: "application/json", ...(init.headers ?? {}) },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return (await res.json()) as T;
}

export async function getText(url: string, init: RequestInit = {}): Promise<string> {
  const res = await fetch(url, {
    ...init,
    headers: { "User-Agent": UA, ...(init.headers ?? {}) },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res.text();
}

export function writeCsv(
  artifactsDir: string,
  slug: string,
  headers: string[],
  rows: (string | number | null | undefined)[][],
): string {
  mkdirSync(resolve(artifactsDir), { recursive: true });
  const esc = (v: string | number | null | undefined) => {
    const s = v === null || v === undefined ? "" : String(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const body = [headers.map(esc).join(","), ...rows.map((r) => r.map(esc).join(","))].join(
    "\n",
  );
  const path = join(artifactsDir, `${slug}.csv`);
  writeFileSync(path, body + "\n", "utf8");
  return path;
}

export function haystack(m: CompetitionMarket): string {
  return [m.question, m.resolutionCriteria, ...(m.dataSources ?? [])]
    .join("\n")
    .toLowerCase();
}

export const MONTH_NUM: Record<string, number> = {
  jan: 0, january: 0, feb: 1, february: 1, mar: 2, march: 2,
  apr: 3, april: 3, may: 4, jun: 5, june: 5, jul: 6, july: 6,
  aug: 7, august: 7, sep: 8, sept: 8, september: 8, oct: 9, october: 9,
  nov: 10, november: 10, dec: 11, december: 11,
};

export const MONTH_RE =
  "(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)";

/** Human dates in the question text ("12:00 UTC on Dec 8, 2026", "December 8, 2026", "8 December 2026"). */
function parseHumanDates(question: string): Date[] {
  const out = new Map<number, Date>();
  const timeRe = /(\d{1,2}):(\d{2})\s*(?:UTC|GMT|Z)?/i;
  // Long-front sentences like "Will the 12:00 UTC METAR for Chicago O'Hare
  // (KORD) on Dec 13, 2026 ..." put the clock ~50 chars before the date —
  // look back 80, then fall back to the question's first explicit UTC time.
  const firstUtc = /(\d{1,2}):(\d{2})\s*UTC/i.exec(question);
  const nearTime = (idx: number): number => {
    const window = question.slice(Math.max(0, idx - 80), idx + 60);
    const t = timeRe.exec(window);
    if (t) return Number(t[1]);
    return firstUtc ? Number(firstUtc[1]) : 12; // date-only -> midday UTC
  };
  const nearMinute = (idx: number): number => {
    const window = question.slice(Math.max(0, idx - 80), idx + 60);
    const t = timeRe.exec(window);
    if (t) return Number(t[2]);
    return firstUtc ? Number(firstUtc[2]) : 0;
  };

  const reA = new RegExp(
    `\\b${MONTH_RE}\\s+(\\d{1,2})(?:st|nd|rd|th)?,?\\s+(\\d{4})\\b`,
    "gi",
  );
  let m: RegExpExecArray | null;
  while ((m = reA.exec(question)) !== null) {
    const month = MONTH_NUM[m[1].toLowerCase()];
    const day = Number(m[2]);
    const year = Number(m[3]);
    if (month === undefined || day < 1 || day > 31) continue;
    const d = new Date(Date.UTC(year, month, day, nearTime(m.index), nearMinute(m.index)));
    out.set(d.getTime(), d);
  }

  const reB = new RegExp(
    `\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+${MONTH_RE}\\s+(\\d{4})\\b`,
    "gi",
  );
  while ((m = reB.exec(question)) !== null) {
    const day = Number(m[1]);
    const month = MONTH_NUM[m[2].toLowerCase()];
    const year = Number(m[3]);
    if (month === undefined || day < 1 || day > 31) continue;
    const d = new Date(Date.UTC(year, month, day, nearTime(m.index), nearMinute(m.index)));
    out.set(d.getTime(), d);
  }
  return [...out.values()].sort((a, b) => a.getTime() - b.getTime());
}

/**
 * Target instants: human dates in the question FIRST (the actual event time),
 * then ISO8601 timestamps found anywhere (latest first — settlement deadlines).
 */
export function extractTargetInstants(m: CompetitionMarket): Date[] {
  const human = parseHumanDates(m.question);
  const text = `${m.question}\n${m.resolutionCriteria}`;
  const re = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?Z?/g;
  const iso: Date[] = [];
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    let s = match[0];
    if (!s.endsWith("Z")) s += "Z";
    if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}Z$/.test(s)) s = s.replace("Z", ":00Z");
    const d = new Date(s);
    if (!Number.isNaN(d.getTime())) iso.push(d);
  }
  iso.sort((a, b) => b.getTime() - a.getTime());
  const seen = new Set(human.map((d) => d.getTime()));
  return [...human, ...iso.filter((d) => !seen.has(d.getTime()))];
}

/** First plausible numeric threshold in the criteria/question. */
export function extractThreshold(m: CompetitionMarket): number | null {
  const text = `${m.question} ${m.resolutionCriteria}`;
  const norm = (v: string) => Number(v.replace(/,/g, "").replace("−", "-"));
  const re =
    /(?:under|over|above|below|at least|at most|exceed|reach|threshold of|of)\s+(?:a\s+)?(?:about\s+)?([-−]?\d[\d,]*(?:\.\d+)?)/i;
  const m1 = re.exec(text);
  if (m1) return norm(m1[1]);
  // Optional leading sign — but only at a token boundary (no digit,
  //  dot, comma, percent, colon or dash before) so "2026-12-13" never
  //  yields a bogus "-12"/"-13" match while "≥0.1%" still parses.
  const m2 =
    /(?:^|[^\d.,%:-])([-−]?\d[\d,]*(?:\.\d+)?)\s*(?:°?[CFcf]|feet|ft|cm|GW|MW|Kp|articles|pages|%)/.exec(
      text,
    );
  if (m2) return norm(m2[1]);
  return null;
}

export function linearInterpolate(
  points: { t: number; v: number }[],
  targetT: number,
): number | null {
  if (points.length === 0) return null;
  const sorted = [...points].sort((a, b) => a.t - b.t);
  if (targetT <= sorted[0].t) return sorted[0].v;
  if (targetT >= sorted[sorted.length - 1].t) return sorted[sorted.length - 1].v;
  for (let i = 0; i < sorted.length - 1; i++) {
    const a = sorted[i];
    const b = sorted[i + 1];
    if (targetT >= a.t && targetT <= b.t) {
      const f = (targetT - a.t) / (b.t - a.t || 1);
      return a.v + f * (b.v - a.v);
    }
  }
  return null;
}

export function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

export function round4(n: number): number {
  return Math.round(n * 10_000) / 10_000;
}
