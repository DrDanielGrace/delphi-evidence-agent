import { createHash } from "node:crypto";
import type { CompetitionMarket } from "../types.js";
import type { DelphiDb } from "../db/sqlite.js";
import type { Config } from "../config/env.js";
import { fetchAndStoreMarkets } from "../delphi/markets.js";
import { sanitizeScrapedText } from "../utils/sanitize.js";
import { matchLocalPrimary } from "../sources/recipes/localPrimary.js";
import { isRiverGaugeMarket } from "../config/scoring.js";

// ---------------------------------------------------------------------------
// Release Sniper Calendar — every open market's scheduled official release,
// decision, hearing, or vote is parsed into `release_calendar`. When `now`
// enters the [-30min, +2h] window around `scheduled_utc` (or 0.5–4h before
// evidenceCutoffAt), the scheduler polls `official_url` every 5 minutes and
// fires an express research pass the instant the page's content hash moves.
// ---------------------------------------------------------------------------

const UA = "cg-research-miner/1.0";

const MONTHS: Record<string, number> = {
  // English
  jan: 0, january: 0, feb: 1, february: 1, mar: 2, march: 2, apr: 3, april: 3,
  may: 4, jun: 5, june: 5, jul: 6, july: 6, aug: 7, august: 7, sep: 8, sept: 8,
  september: 8, oct: 9, october: 9, nov: 10, november: 10, dec: 11, december: 11,
  // German
  januar: 0, februar: 1, märz: 2, maerz: 2, mai: 4, juni: 5, juli: 6,
  okt: 9, oktober: 9, dez: 11, dezember: 11,
  // French
  janv: 0, janvier: 0, févr: 1, fevr: 1, février: 1, fevrier: 1, mars: 2,
  avr: 3, avril: 3, juin: 5, juil: 6, juillet: 6, août: 7, aout: 7,
  septembre: 8, octobre: 9, déc: 11, décembre: 11, decembre: 11,
  // Spanish
  ene: 0, enero: 0, febrero: 1, marzo: 2, abr: 3, abril: 3, mayo: 4, junio: 5,
  julio: 6, ago: 7, agosto: 7, septiembre: 8, setiembre: 8, octubre: 9,
  noviembre: 10, dic: 11, diciembre: 11,
  // Portuguese
  janeiro: 0, fev: 1, fevereiro: 1, março: 2, marco: 2, maio: 4, junho: 5,
  julho: 6, set: 8, setembro: 8, out: 9, outubro: 9, novembro: 10,
  dezembro: 11,
};

/** Longest-first alternation of every known month name (multilingual). */
const MONTH_ALT = Object.keys(MONTHS)
  .sort((a, b) => b.length - a.length)
  .map((k) => k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
  .join("|");

/**
 * Find the first date in `text` NOT acting as a window-start bound — dates
 * preceded by "strictly after" / "published after" / "after" / "since" /
 * "listed" describe when the market opened, not when the event happens.
 * Returns the extracted Date's UTC ISO or null.
 */
export function extractScheduledUtc(text: string): string | null {
  const BLOCK_PREFIX_RE =
    /(strictly\s+after|published\s+after|on\s+or\s+after|after|since|listed|from|between)\s*$/i;
  const DATE_TOKEN_RE =
    /(20\d{2})-(\d{2})-(\d{2})(?:[T ](\d{1,2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?\s*(AM|PM)?\s*(Z|UTC|GMT|JST|EST|ET|CET|EET|BST|BRST|BRT|KST|IST|PST|PT|HST|Pacific|Kyiv|[+-]\d{2}:?\d{2})?)?/gi;
  let m: RegExpExecArray | null;
  while ((m = DATE_TOKEN_RE.exec(text)) !== null) {
    const before = text.slice(Math.max(0, m.index - 40), m.index).trimEnd();
    if (BLOCK_PREFIX_RE.test(before)) continue;
    const ampm = (m[7] ?? "").toUpperCase();
    const tzRaw = (m[8] ?? "").toUpperCase();
    let hour = m[4] ? Number(m[4]) : 12;
    if (ampm === "PM" && hour < 12) hour += 12;
    if (ampm === "AM" && hour === 12) hour = 0;
    const h = String(hour).padStart(2, "0");
    const mi = m[5] ?? "00";
    const sec = m[6] ?? "00";
    const naive = `${m[1]}-${m[2]}-${m[3]}T${h}:${mi}:${sec}Z`;
    if (Number.isFinite(Date.parse(naive))) {
      const converted = applyNamedTz(naive, tzRaw);
      if (converted) return converted;
    }
  }
  // Named-month fallback: "December 10, 2026" / "10 Dec 2026" /
  // "10 de diciembre de 2026" (multilingual — de/du connectors allowed).
  const named = new RegExp(
    `(?:\\b(${MONTH_ALT})\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?,?\\s+(?:de\\s+)?(20\\d{2})` +
      `|(\\d{1,2})(?:st|nd|rd|th)?\\.?\\s+(?:de\\s+|du\\s+|des\\s+|del\\s+)?(${MONTH_ALT})\\.?,?\\s+(?:de\\s+)?(20\\d{2}))`,
    "gi",
  );
  const namedTime =
    /(\d{1,2}):(\d{2})\s*(AM|PM)?\s*(UTC|GMT|JST|EST|ET|CET|EET|BST|BRST|BRT|KST|IST|PST|PT|HST|Pacific|Kyiv)?/i.exec(text);
  while ((m = named.exec(text)) !== null) {
    const before = text.slice(Math.max(0, m.index - 40), m.index).trimEnd();
    if (BLOCK_PREFIX_RE.test(before)) continue;
    const y = Number(m[3] ?? m[6]);
    const mo = MONTHS[(m[1] ?? m[5]).toLowerCase().replace(".", "")];
    const d = Number(m[2] ?? m[4]);
    if (mo === undefined) continue;
    let hour = namedTime ? Number(namedTime[1]) : 12;
    const ampm = (namedTime?.[3] ?? "").toUpperCase();
    if (ampm === "PM" && hour < 12) hour += 12;
    if (ampm === "AM" && hour === 12) hour = 0;
    const tz = namedTime?.[4];
    const out = toUtc(
      y,
      mo,
      d,
      hour,
      namedTime ? Number(namedTime[2]) : 0,
      tz,
    );
    return out;
  }
  return null;
}

const TZ_OFFSET_H: Record<string, number> = {
  utc: 0, gmt: 0, jst: 9, est: -5, et: -5, cet: 1, eet: 2, kyiv: 2,
  bst: 1, brst: -3, brt: -3, kst: 9, ist: 5.5, pst: -8, pt: -8,
  pacific: -8, hst: -10, mst: -7, mt: -7, cst: -6, ct: -6,
};

function toUtc(
  y: number,
  mo: number,
  d: number,
  h: number,
  mi: number,
  tz?: string,
): string {
  const off = TZ_OFFSET_H[(tz ?? "utc").toLowerCase()] ?? 0;
  return new Date(Date.UTC(y, mo, d, h, mi) - off * 3600e3).toISOString();
}

/** Apply a named-TZ offset to an ISO string the parser already produced. */
function applyNamedTz(iso: string, tzRaw: string): string | null {
  if (tzRaw === "" || tzRaw === "Z" || tzRaw === "UTC" || tzRaw === "GMT") {
    return iso.endsWith("Z") ? new Date(iso).toISOString() : iso;
  }
  if (/^[+-]\d{2}:?\d{2}$/.test(tzRaw)) {
    return new Date(`${iso.slice(0, 19)}${tzRaw}`).toISOString();
  }
  const off = TZ_OFFSET_H[tzRaw.toLowerCase()];
  if (off === undefined) return null;
  const naive = Date.parse(`${iso.slice(0, 19)}Z`);
  return new Date(naive - off * 3600e3).toISOString();
}

/** Coarse event classification for the calendar row. */
export function classifyEvent(m: CompetitionMarket): string {
  const t = `${m.question}\n${m.resolutionCriteria ?? ""}`.toLowerCase();
  if (/fomc|federal reserve|bank of canada|ecb|boj|central bank|policy rate/.test(t))
    return "central_bank";
  if (/court|verfassungsgericht|curia|hearing|judgment|tribunal|docket/.test(t))
    return "court_hearing";
  if (/vote|election|bill|senate|parliament|diet|council|assembly|knesset|rada|riigikogu|bundestag/.test(t))
    return "vote";
  if (/gdp|cpi|ipca|inpc|ppi|inflation|release|statistics|ons|ibge|inegi|esri|fipe|nbs/.test(t))
    return "stats_release";
  if (/meeting|decision|cabinet|referendum/.test(t)) return "decision";
  return "official_release";
}

const RECIPE_OFFICIAL_URL: Record<string, string> = {
  swiss_parlament: "https://www.parlament.ch/en",
  german_gov_court: "https://www.bundestag.de/",
  eu_curia: "https://eur-lex.europa.eu/",
  brazil_fipe_pt: "https://www.fipe.org.br/",
  pegelonline_de: "https://www.elwis.de/",
  central_bank_speeches: "https://www.federalreserve.gov/newsevents/speeches.htm",
  national_stats_and_parliaments: "https://www.esri.cao.go.jp/en/",
};

/** Best pollable official URL: first http dataSource, else the recipe's home. */
export function officialUrlFor(m: CompetitionMarket): string | null {
  const ds = (m.dataSources ?? []).find((u) => /^https?:\/\//.test(u));
  if (ds) return ds;
  const lp = matchLocalPrimary(m);
  if (lp && RECIPE_OFFICIAL_URL[lp.sourceType]) {
    return RECIPE_OFFICIAL_URL[lp.sourceType];
  }
  return null;
}

export interface ReleaseEntrySpec {
  marketAddress: string;
  eventType: string;
  scheduledUtc: string;
  officialUrl: string | null;
  description: string;
  windowBeforeMin?: number;
  windowAfterMin?: number;
  resultsOnly?: boolean;
  /** Explicit poll window + market cutoff + mode (strict enforcement). */
  windowStartUtc?: string;
  windowEndUtc?: string;
  cutoffUtc?: string;
  snipeMode?: "release" | "pre_event";
}

// ---------------------------------------------------------------------------
// General dynamic schedule — 100% parsed from market text / closesAt /
// official pages. NO hardcoded market names, dates, or release times.
// ---------------------------------------------------------------------------

/** Hard margin: a snipe window may NEVER reach into the last 15min pre-cutoff. */
export const CUTOFF_MARGIN_MS = 15 * 60 * 1000;
export const RELEASE_WINDOW_BEFORE_MS = 15 * 60 * 1000;
export const RELEASE_WINDOW_AFTER_MS = 120 * 60 * 1000;
/** Pre-event snipe window = last 6h before (cutoff - margin). */
export const PRE_EVENT_WINDOW_MS = 6 * 60 * 60 * 1000;
/** url_cache TTL for official-page schedule verification fetches. */
const OFFICIAL_PAGE_TTL_MS = 6 * 60 * 60 * 1000;

/**
 * Hard invariant: a snipe window must start BEFORE `cutoff - margin` and
 * gets clamped to end at `cutoff - margin`. Returns null when the window
 * starts inside the margin (nothing may be polled that close to cutoff).
 */
export function validateSnipeWindow(
  windowStartMs: number,
  windowEndMs: number,
  cutoffMs: number,
): { windowStartMs: number; windowEndMs: number } | null {
  const maxEndMs = cutoffMs - CUTOFF_MARGIN_MS;
  if (windowStartMs >= maxEndMs) return null;
  return {
    windowStartMs,
    windowEndMs: Math.min(windowEndMs, maxEndMs),
  };
}

export type CalendarDropReason =
  | "closed"
  | "pot_empty"
  | "river_gauge"
  | "already_submitted"
  | "past_cutoff"
  | "window_elapsed"
  | "event_after_cutoff";

export interface BuildEntryOpts {
  db?: Pick<DelphiDb, "totalSubmissionsOnMarket">;
  /** Extra addresses known to have submissions (e.g. server-side list). */
  submittedAddresses?: ReadonlySet<string>;
  /** Live calendar builds allow post-cutoff events -> pre_event windows. */
  allowPreEvent?: boolean;
  nowMs?: number;
  /** Refined event instant from official-page verification, when known. */
  eventUtcOverride?: string;
  /** Multi-note: already-submitted drops only once this many submissions
   *  exist (default 3; callers pass 1 when multi-note is disabled). */
  maxSubmissionsPerMarket?: number;
}

export interface ReleasePlanResult {
  entry: ReleaseEntrySpec | null;
  dropReason: CalendarDropReason | null;
}

/**
 * First parseable event instant for a market — the upcoming date in the
 * question ("between X and Dec 11" yields Dec 11), then an "at or before"
 * ISO in the criteria, then closesAt. Stale dates (>2h ago) are skipped.
 */
export function parseEventMs(
  m: CompetitionMarket,
  nowMs = Date.now(),
): number | null {
  const stale = nowMs - 2 * 3600e3;
  const candidates = [
    extractScheduledUtc(m.question),
    (() => {
      const at = /at or before\s+(20\d{2}-\d{2}-\d{2}(?:[T ][0-9:.]+Z?)?)/i.exec(
        m.resolutionCriteria ?? "",
      );
      return at ? extractScheduledUtc(at[1]!) : null;
    })(),
    Number.isFinite(Date.parse(m.closesAt))
      ? new Date(m.closesAt).toISOString()
      : null,
  ];
  for (const iso of candidates) {
    if (!iso) continue;
    const ms = Date.parse(iso);
    if (Number.isFinite(ms) && ms > stale) return ms;
  }
  return null;
}

/**
 * Parse a market into a snipe-calendar entry, or report WHY it was dropped.
 * Rules (in order): closed/evidence-closed -> pot_empty -> river_gauge ->
 * already_submitted -> past_cutoff -> release window before cutoff-15m ->
 * pre_event window for post-cutoff events (when allowed).
 */
export function planReleaseEntry(
  m: CompetitionMarket,
  opts: BuildEntryOpts = {},
): ReleasePlanResult {
  const nowMs = opts.nowMs ?? Date.now();
  const drop = (reason: CalendarDropReason): ReleasePlanResult => ({
    entry: null,
    dropReason: reason,
  });

  if (m.status !== "open" || !m.evidenceOpen) return drop("closed");
  if (Number(m.potsRemaining.judgement) <= 0) return drop("pot_empty");
  if (isRiverGaugeMarket(m)) return drop("river_gauge");
  const maxSubs = opts.maxSubmissionsPerMarket ?? 3;
  if (
    (opts.db && opts.db.totalSubmissionsOnMarket(m.address) >= maxSubs) ||
    (maxSubs <= 1 && opts.submittedAddresses?.has(m.address.toLowerCase()))
  ) {
    return drop("already_submitted");
  }

  const cutoffMs = Date.parse(m.evidenceCutoffAt);
  const maxEndMs = Number.isFinite(cutoffMs)
    ? cutoffMs - CUTOFF_MARGIN_MS
    : NaN;
  if (!Number.isFinite(cutoffMs) || nowMs >= maxEndMs) {
    return drop("past_cutoff");
  }

  // Event instant: official-page-verified override, else parsed from market
  // text / closesAt; final fallback = cutoff - 3h (a market always has the
  // pre-cutoff window even when no date parses).
  const overrideMs = opts.eventUtcOverride
    ? Date.parse(opts.eventUtcOverride)
    : NaN;
  const eventMs = Number.isFinite(overrideMs)
    ? overrideMs
    : (parseEventMs(m, nowMs) ?? cutoffMs - 3 * 3600e3);

  if (eventMs - RELEASE_WINDOW_BEFORE_MS < maxEndMs) {
    const w = validateSnipeWindow(
      eventMs - RELEASE_WINDOW_BEFORE_MS,
      eventMs + RELEASE_WINDOW_AFTER_MS,
      cutoffMs,
    );
    if (!w || w.windowEndMs <= nowMs) return drop("window_elapsed");
    return {
      entry: {
        marketAddress: m.address,
        eventType: classifyEvent(m),
        scheduledUtc: new Date(eventMs).toISOString(),
        officialUrl: officialUrlFor(m),
        description: m.question.slice(0, 180),
        windowBeforeMin: 15,
        windowAfterMin: Math.round((w.windowEndMs - eventMs) / 60_000),
        resultsOnly: false,
        windowStartUtc: new Date(w.windowStartMs).toISOString(),
        windowEndUtc: new Date(w.windowEndMs).toISOString(),
        cutoffUtc: m.evidenceCutoffAt,
        snipeMode: "release",
      },
      dropReason: null,
    };
  }

  // Key event lands inside/after the cutoff margin — the release window is
  // dropped; a pre_event window mines official pre-event data instead.
  // allowPreEvent defaults TRUE (live calendar semantics) — pass false for a
  // strict drop on post-cutoff events.
  if (opts.allowPreEvent === false) return drop("event_after_cutoff");
  const w = validateSnipeWindow(maxEndMs - PRE_EVENT_WINDOW_MS, maxEndMs, cutoffMs);
  if (!w || w.windowEndMs <= nowMs) return drop("window_elapsed");
  return {
    entry: {
      marketAddress: m.address,
      eventType: classifyEvent(m),
      scheduledUtc: new Date(w.windowStartMs).toISOString(),
      officialUrl: officialUrlFor(m),
      description: m.question.slice(0, 180),
      windowBeforeMin: 15,
      windowAfterMin: Math.round((w.windowEndMs - w.windowStartMs) / 60_000),
      resultsOnly: false,
      windowStartUtc: new Date(w.windowStartMs).toISOString(),
      windowEndUtc: new Date(w.windowEndMs).toISOString(),
      cutoffUtc: m.evidenceCutoffAt,
      snipeMode: "pre_event",
    },
    dropReason: null,
  };
}

/** Calendar entry for a market (or null when dropped — see planReleaseEntry). */
export function buildReleaseEntry(
  m: CompetitionMarket,
  opts: BuildEntryOpts = {},
): ReleaseEntrySpec | null {
  return planReleaseEntry(m, opts).entry;
}

// Extra named tz / language tokens for official-page schedule scans.
const OFFICIAL_TZ_OFFSET_H: Record<string, number> = {
  ...TZ_OFFSET_H,
  cest: 2, mez: 1, uhr: 1, beijing: 8, hkt: 8, sgt: 8, msk: 3, nzdt: 13,
};

const OFFICIAL_TIME_RE =
  /(\d{1,2})[:.](\d{2})\s*(a\.?m\.?|p\.?m\.?)?\s*(UTC|GMT|CET|CEST|MEZ|Uhr|EST|EDT|ET|PST|PDT|PT|Pacific|BRT|HST|EET|Kyiv|Beijing|CST|CDT|MST|JST|KST|MSK|BST|IST|ART)?/gi;

/**
 * Official-page schedule verification: fetch the market's first official
 * dataSource page (url_cache, 6h TTL) and look for an explicit clock time
 * printed next to the same calendar date as the parsed event — e.g.
 * "08.12.2026 10:30 Uhr", "Dec 9, 2026 at 9:30 p.m. EST", "09:30 Beijing".
 * Returns the refined UTC ISO, or null (never throws / never blocks a build).
 */
export async function verifyOfficialScheduleUtc(
  m: CompetitionMarket,
  eventMs: number,
  opts: { db?: DelphiDb; fetchFn?: typeof fetch } = {},
): Promise<string | null> {
  try {
    const url = (m.dataSources ?? []).find((u) => /^https?:\/\//.test(u));
    if (!url || !Number.isFinite(eventMs)) return null;
    let text = opts.db?.getUrlCache(url, OFFICIAL_PAGE_TTL_MS) ?? null;
    if (text === null) {
      const snap = await fetchPageSnapshot(url, opts.fetchFn ?? fetch);
      if (!snap) return null;
      text = snap.text;
      opts.db?.putUrlCache(url, text);
    }
    const d = new Date(eventMs);
    const day = d.getUTCDate();
    const mon = d.getUTCMonth();
    const year = d.getUTCFullYear();
    // Multilingual month alternation for the expected month (EN/DE/FR/ES/PT),
    // longest first so e.g. "dezembro" wins over "dez".
    const monAlt = Object.keys(MONTHS)
      .filter((k) => MONTHS[k] === mon)
      .sort((a, b) => b.length - a.length)
      .map((k) => k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
      .join("|");
    const pad = (n: number) => String(n).padStart(2, "0");
    // NOTE: every regex here MUST be global — the while-exec loop below
    // advances via re.lastIndex, and a non-global regex would loop forever
    // on its first match.
    const dateRes: RegExp[] = [
      new RegExp(`${year}-${pad(mon + 1)}-${pad(day)}`, "g"),
      new RegExp(`\\b${pad(day)}\\.${pad(mon + 1)}\\.${year}`, "g"),
      new RegExp(`\\b${day}\\.${mon + 1}\\.${year}`, "g"),
      new RegExp(
        `\\b(?:${monAlt})\\.?\\s+${day}(?:st|nd|rd|th)?,?\\s+(?:de\\s+)?${year}`,
        "gi",
      ),
      new RegExp(
        `\\b${day}(?:st|nd|rd|th)?\\.?\\s+(?:de\\s+|du\\s+|des\\s+|del\\s+)?(?:${monAlt})\\.?,?\\s+(?:de\\s+)?${year}`,
        "gi",
      ),
    ];
    for (const re of dateRes) {
      let dm: RegExpExecArray | null;
      while ((dm = re.exec(text)) !== null) {
        const ctx = text.slice(
          Math.max(0, dm.index - 60),
          dm.index + dm[0].length + 90,
        );
        OFFICIAL_TIME_RE.lastIndex = 0;
        let tm: RegExpExecArray | null;
        while ((tm = OFFICIAL_TIME_RE.exec(ctx)) !== null) {
          let h = Number(tm[1]);
          const mi = Number(tm[2]);
          const ampm = (tm[3] ?? "").toLowerCase().replace(/\./g, "");
          if (ampm === "pm" && h < 12) h += 12;
          if (ampm === "am" && h === 12) h = 0;
          if (h > 23 || mi > 59) continue;
          const off = OFFICIAL_TZ_OFFSET_H[(tm[4] ?? "utc").toLowerCase()];
          if (off === undefined) continue;
          const utc = Date.UTC(year, mon, day, h, mi) - off * 3600e3;
          if (Number.isFinite(utc)) return new Date(utc).toISOString();
        }
      }
    }
    return null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Self-updating rebuild — diffs old rows vs freshly built ones and records
// the rebuild summary + drop reasons in bot_state for the admin dashboard.
// ---------------------------------------------------------------------------

export interface CalendarRebuildResult {
  active: number;
  added: number;
  updated: number;
  removed: number;
  dropped: { marketAddress: string; question: string; reason: string }[];
}

/**
 * Rebuild the snipe calendar from the live open-market set. Pass `markets`
 * (tests / pollMarkets) or let it fetch via fetchAndStoreMarkets. Optionally
 * verifies event times on official pages (verifyOfficialPage) and folds in
 * server-side submissions so `already_submitted` is always complete.
 */
export async function rebuildSnipeCalendar(
  deps: {
    db: DelphiDb;
    cfg: Config;
    delphi?: { listSubmissions(q?: { limit?: number }): Promise<{ data: { items: unknown[] } }> };
    fetchFn?: typeof fetch;
  },
  opts: {
    markets?: CompetitionMarket[];
    verifyOfficialPage?: boolean;
    allowPreEvent?: boolean;
    nowMs?: number;
  } = {},
): Promise<CalendarRebuildResult> {
  const nowMs = opts.nowMs ?? Date.now();
  const markets =
    opts.markets ??
    (await fetchAndStoreMarkets(deps.db, deps.cfg)).markets;

  // already_submitted: local submissions ∪ server-side submissions.
  const submitted = new Set(
    deps.db.submittedMarketAddresses().map((a) => a.toLowerCase()),
  );
  if (deps.delphi) {
    const remote = await deps.delphi.listSubmissions({ limit: 50 }).catch(() => null);
    for (const s of remote?.data.items ?? []) {
      const addr = (s as { market?: string; marketAddress?: string }).market ??
        (s as { marketAddress?: string }).marketAddress;
      if (addr) submitted.add(addr.toLowerCase());
      // Delphi Submission schema also nests marketAddress under markets[].
      (s as { markets?: { marketAddress?: string }[] }).markets?.forEach(
        (mm) => mm.marketAddress && submitted.add(mm.marketAddress.toLowerCase()),
      );
    }
  }

  const oldRows = new Map(
    deps.db
      .releaseCalendarRows(10_000)
      .map((r) => [r.marketAddress, r] as const),
  );
  const open = markets.filter((m) => m.status === "open" && m.evidenceOpen);
  const openAddrs = new Set(open.map((m) => m.address));

  const result: CalendarRebuildResult = {
    active: 0,
    added: 0,
    updated: 0,
    removed: 0,
    dropped: [],
  };

  for (const m of open) {
    let eventUtcOverride: string | undefined;
    if (opts.verifyOfficialPage) {
      const parsed = parseEventMs(m, nowMs);
      const refined = parsed
        ? await verifyOfficialScheduleUtc(m, parsed, {
            db: deps.db,
            fetchFn: optsDbFetchFn(deps),
          })
        : null;
      if (refined) eventUtcOverride = refined;
    }
    const { entry, dropReason } = planReleaseEntry(m, {
      db: deps.db,
      submittedAddresses: submitted,
      allowPreEvent: opts.allowPreEvent ?? true,
      nowMs,
      eventUtcOverride,
      maxSubmissionsPerMarket: deps.cfg.multiNoteEnabled === false ? 1 : 3,
    });
    if (!entry) {
      deps.db.deleteReleaseEntry(m.address);
      result.dropped.push({
        marketAddress: m.address,
        question: m.question.slice(0, 120),
        reason: dropReason ?? "closed",
      });
      continue;
    }
    const old = oldRows.get(m.address);
    if (!old) result.added++;
    else if (
      old.scheduledUtc !== entry.scheduledUtc ||
      old.windowStartUtc !== (entry.windowStartUtc ?? null) ||
      old.snipeMode !== (entry.snipeMode ?? "release")
    ) {
      result.updated++;
    }
    deps.db.upsertReleaseEntry(entry);
    result.active++;
  }

  // Rows for markets no longer open (closed/settled) are removed.
  for (const addr of oldRows.keys()) {
    if (!openAddrs.has(addr)) {
      deps.db.deleteReleaseEntry(addr);
      result.removed++;
    }
  }
  deps.db.pruneReleaseEntries([...openAddrs]);

  deps.db.setState("last_calendar_rebuild_at", new Date(nowMs).toISOString());
  deps.db.setState("last_calendar_rebuild_json", JSON.stringify(result));
  console.log(
    `[calendar] rebuilt: active=${result.active} added=${result.added} ` +
      `updated=${result.updated} removed=${result.removed} dropped=${result.dropped.length}` +
      (result.dropped.length
        ? ` (${result.dropped.slice(0, 8).map((d) => d.reason).join(", ")})`
        : ""),
  );
  return result;
}

function optsDbFetchFn(deps: { fetchFn?: typeof fetch }): typeof fetch {
  return deps.fetchFn ?? fetch;
}

/** Rebuild/refresh the calendar from the current open-market set. */
export function refreshReleaseCalendar(
  db: DelphiDb,
  markets: CompetitionMarket[],
): number {
  const open = markets.filter((m) => m.status === "open" && m.evidenceOpen);
  let upserted = 0;
  for (const m of open) {
    const e = buildReleaseEntry(m, { db });
    if (!e) {
      // Open market with no schedulable release (e.g. river/gauge) — drop
      // any stale row so it can never poll or re-arm a research cooldown.
      db.deleteReleaseEntry(m.address);
      continue;
    }
    db.upsertReleaseEntry(e);
    upserted++;
  }
  db.pruneReleaseEntries(open.map((m) => m.address));
  return upserted;
}

function sha256(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}

/**
 * Plain-text page fetch for content-hash diffing (no Playwright needed).
 * Strips ASP.NET hidden form fields (__VIEWSTATE/__EVENTVALIDATION/
 * __VIEWSTATEGENERATOR), other hidden inputs, scripts, styles and ISO
 * timestamps BEFORE hashing — pre-vote page churn must not look like new
 * content. Returns the hash AND the cleaned text (results guard needs it).
 */
export async function fetchPageSnapshot(
  url: string,
  fetchFn: typeof fetch = fetch,
): Promise<{ hash: string; text: string } | null> {
  try {
    const res = await fetchFn(url, {
      headers: { "User-Agent": UA },
      signal: AbortSignal.timeout(12_000),
      redirect: "follow",
    });
    if (!res.ok) return null;
    const html = await res.text();
    const text = sanitizeScrapedText(
      html
        .replace(/<script[\s\S]*?<\/script>/gi, " ")
        .replace(/<style[\s\S]*?<\/style>/gi, " ")
        .replace(
          /<input[^>]*(?:__VIEWSTATE|__EVENTVALIDATION|__VIEWSTATEGENERATOR)[^>]*>/gi,
          " ",
        )
        .replace(/<input[^>]*type=["']?hidden["']?[^>]*>/gi, " ")
        .replace(/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?/g, " ")
        .replace(/<[^>]+>/g, " ")
        .replace(/\s+/g, " ")
        .trim(),
    ).slice(0, 60_000);
    return text.length < 40 ? null : { hash: sha256(text), text };
  } catch {
    return null;
  }
}

/** Hash-only wrapper kept for callers that don't need page text. */
export async function fetchPageHash(
  url: string,
  fetchFn: typeof fetch = fetch,
): Promise<string | null> {
  const snap = await fetchPageSnapshot(url, fetchFn);
  return snap?.hash ?? null;
}

/**
 * Results-only guard for election_results entries: TRUE only when the page
 * actually shows reported results — nonzero "N of M polls reporting" /
 * "polls reporting: N" OR real vote counts alongside percentages or a
 * declared-elected marker. Pre-vote pages ("0 of 210 polls reporting",
 * __VIEWSTATE churn, schedule announcements) NEVER pass.
 */
export function hasActualElectionResults(text: string): boolean {
  const NONZERO_POLLS = /\b([1-9]\d*)\s*(?:of|\/|sur)\s*\d+\s*polls?\b/i;
  const POLLS_REPORTING = /\bpolls?\s*reporting\s*:?\s*[1-9]\d*/i;
  const VOTES = /\b\d{1,3}(?:,\d{3})*\s*votes?\b/i;
  const PCT = /\b\d{1,2}(?:\.\d+)?\s*%/;
  const ELECTED = /\bdeclared\s+elected\b/i;
  return (
    NONZERO_POLLS.test(text) ||
    POLLS_REPORTING.test(text) ||
    (VOTES.test(text) && (PCT.test(text) || ELECTED.test(text)))
  );
}

/**
 * Poll every due calendar row. A row "fires" the first time its page hash
 * differs from the stored hash — returns the market addresses that just
 * triggered an express research pass. First poll only seeds the hash.
 * resultsOnly rows (elections) fire ONLY on actual reported results.
 */
export async function pollReleaseCalendar(
  db: DelphiDb,
  opts: { nowMs?: number; fetchFn?: typeof fetch } = {},
): Promise<{ marketAddress: string; eventType: string; description: string }[]> {
  const due = db.dueReleaseEntries(opts.nowMs ?? Date.now());
  const triggered: { marketAddress: string; eventType: string; description: string }[] = [];
  for (const e of due) {
    if (!e.officialUrl) continue;
    const snap = await fetchPageSnapshot(e.officialUrl, opts.fetchFn ?? fetch);
    if (!snap) continue;
    if (e.resultsOnly) {
      // Results-only: pre-vote changes NEVER trigger — update the poll
      // timestamp/hash only, fire once actual reported results appear.
      if (
        hasActualElectionResults(snap.text) &&
        (!e.lastContentHash || e.lastContentHash !== snap.hash)
      ) {
        db.updateReleasePoll(e.marketAddress, snap.hash);
        db.markReleaseTriggered(e.marketAddress);
        triggered.push({
          marketAddress: e.marketAddress,
          eventType: e.eventType,
          description: e.description,
        });
      } else {
        db.updateReleasePoll(e.marketAddress, snap.hash);
      }
      continue;
    }
    if (e.lastContentHash && e.lastContentHash !== snap.hash) {
      db.updateReleasePoll(e.marketAddress, snap.hash);
      db.markReleaseTriggered(e.marketAddress);
      triggered.push({
        marketAddress: e.marketAddress,
        eventType: e.eventType,
        description: e.description,
      });
    } else {
      db.updateReleasePoll(e.marketAddress, snap.hash);
    }
  }
  return triggered;
}
