/**
 * Source Watcher — polls official pages/feeds for the markets we care about
 * with conditional GETs + normalized-content hashing so real content changes
 * trigger priority research in seconds while nav/footer/timestamp churn is
 * invisible. Burst mode tightens the cadence around scheduled releases.
 */
import { createHash } from "node:crypto";
import type { Config } from "../config/env.js";
import type { DelphiDb, WatchedSourceRow } from "../db/sqlite.js";
import type { CompetitionMarket } from "../types.js";
import {
  CUTOFF_MARGIN_MS,
  hasActualElectionResults,
  officialUrlFor,
} from "./releaseCalendar.js";
import { matchLocalPrimary } from "../sources/recipes/localPrimary.js";
import { namedReleaseUrls } from "../sources/recipes/softwareReleases.js";
import { sanitizeScrapedText } from "../utils/sanitize.js";
import {
  defaultHostGuard,
  type GuardFetchResult,
  type HostGuard,
} from "../sources/hostGuard.js";

export const WATCH_NORMAL_INTERVAL_MS = 60_000;
export const WATCH_BURST_INTERVAL_MS = 12_000;
export const BURST_LEAD_MS = 10 * 60_000;
export const BURST_TAIL_MS = 30 * 60_000;
export const MAX_WATCHED_SOURCES_PER_MARKET = 4;

export interface WatchTrigger {
  marketAddress: string;
  url: string;
  text: string;
  detectedAtMs: number;
  inBurst: boolean;
}

export interface ReleaseWindowInfo {
  scheduledUtc: string;
  snipeMode: string;
  resultsOnly: boolean;
  cutoffUtc: string | null;
}

/** Coarse source-type classification — drives normalization + precedence. */
export function classifySourceKind(url: string, contentType = ""): string {
  const s = `${url} ${contentType}`.toLowerCase();
  if (s.includes("application/rss") || s.includes("+xml") || /rss|atom|feed\.xml|\.rss/.test(s)) {
    return s.includes("atom") ? "atom" : "rss";
  }
  if (s.includes("json") || /\.json(\?|$)/.test(s)) return "json";
  if (s.includes("/api/") || s.includes("/v1/")) return "api";
  return "page";
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** Same registrable domain check — alt feeds on sibling hosts are rejected. */
function sameDomain(a: string, b: string): boolean {
  const labels = (h: string) => h.split(".").slice(-2).join(".");
  try {
    return labels(new URL(a).host) === labels(new URL(b).host);
  } catch {
    return false;
  }
}

/** Rotating news/wiki/social portals — never worth polling every 60s. */
const NON_OFFICIAL_WATCH_RE =
  /(?:^|\.)(?:bbc\.(?:com|co\.uk)|lemonde\.fr|nzz\.ch|reuters\.com|apnews\.com|bloomberg\.com|cnn\.com|nytimes\.com|wsj\.com|ft\.com|theguardian\.com|wikipedia\.org|wikimedia\.org|globalnews\.ca|cbc\.ca|timesofisrael\.com|japantimes\.co\.jp|swissinfo\.ch|news\.cn|xinhuanet\.com|nippon\.com|koreajoongangdaily\.joins\.com|reddit\.com|x\.com|twitter\.com|youtube\.com)$/i;

export function isNoisyMediaHost(url: string): boolean {
  try {
    return NON_OFFICIAL_WATCH_RE.test(new URL(url).hostname.replace(/^www\./, ""));
  } catch {
    return false;
  }
}

/**
 * Register the official URLs worth polling for a market: dataSources,
 * officialUrlFor (recipe homes), named release feeds. First URL is primary;
 * the rest go into every row's alternate_urls_json so a blocked host fails
 * over in the same pass. At most MAX_WATCHED_SOURCES_PER_MARKET are kept.
 */
export function discoverWatchedSourcesForMarket(
  market: CompetitionMarket,
  db: DelphiDb,
): string[] {
  const urls: string[] = [];
  const push = (u: string | null | undefined) => {
    if (u && /^https?:\/\//i.test(u) && !isNoisyMediaHost(u) && !urls.includes(u)) {
      urls.push(u);
    }
  };
  for (const u of market.dataSources ?? []) push(u);
  push(officialUrlFor(market));
  for (const u of namedReleaseUrls(market)) push(u);
  const lp = matchLocalPrimary(market);
  if (lp) push(officialUrlFor(market));

  const kept = urls.slice(0, MAX_WATCHED_SOURCES_PER_MARKET);
  for (const url of kept) {
    db.upsertWatchedSource({
      marketAddress: market.address,
      url,
      kind: classifySourceKind(url),
      alternateUrls: kept.filter((u) => u !== url),
    });
  }
  return kept;
}

// ---------------------------------------------------------------------------
// Content normalization — the change detector's noise floor
// ---------------------------------------------------------------------------

const HTML_NOISE_RE =
  /<(script|style|noscript|nav|header|footer|aside|form)\b[\s\S]*?<\/\1>/gi;
const HIDDEN_INPUT_RE = /<input\b[^>]*type=["']?hidden["']?[^>]*>/gi;
const VOLATILE_ATTR_RE =
  /(__VIEWSTATE|__RequestVerificationToken|csrf|nonce)[^>]{0,200}/gi;
const ISO_TS_RE = /\b20\d{2}-\d{2}-\d{2}[T ][0-9:.]+Z?\b/g;
const CLOCK_RE = /\b\d{1,2}:\d{2}(?::\d{2})?(?:\s*(?:am|pm|utc|cet|cest|gmt))?\b/gi;
const RELATIVE_RE =
  /\b(?:updated|posted|modified|published)?\s*\d+\s*(?:seconds?|minutes?|hours?|days?|weeks?|[smhd])\s+ago\b/gi;
const COUNTER_RE = /\b\d[\d,]*\s*(?:views?|visitors?|hits|reads)\b/gi;
const COOKIE_RE =
  /\b(?:we use cookies|cookie (?:settings|consent|preferences)|manage cookies|accept (?:all )?cookies|do not share my personal)\b[^.\n]*/gi;

const VOLATILE_JSON_KEYS = new Set([
  "timestamp",
  "generated_at",
  "generatedat",
  "requestid",
  "request_id",
  "etag",
  "servertime",
  "now",
  "nonce",
  "csrf",
]);

function stripVolatileJsonKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(stripVolatileJsonKeys);
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v)) {
      if (!VOLATILE_JSON_KEYS.has(k.toLowerCase())) {
        out[k] = stripVolatileJsonKeys(val);
      }
    }
    return out;
  }
  return v;
}

function stableStringify(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(",")}]`;
  if (v && typeof v === "object") {
    return `{${Object.keys(v as object)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableStringify((v as Record<string, unknown>)[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(v);
}

/**
 * Strip every class of high-churn page noise so only REAL content changes
 * flip the hash. JSON gets volatile-key pruning + stable stringify; HTML
 * loses script/style/nav/footer/aside + hidden inputs + timestamps +
 * relative times + counters + cookie boilerplate.
 */
export function normalizeForChangeHash(
  raw: string,
  contentType = "",
): string {
  if (
    contentType.includes("json") ||
    /^[\[{]/.test(raw.trim())
  ) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      return stableStringify(stripVolatileJsonKeys(parsed));
    } catch {
      /* fall through to text normalization */
    }
  }
  return raw
    .replace(HTML_NOISE_RE, " ")
    .replace(HIDDEN_INPUT_RE, " ")
    .replace(VOLATILE_ATTR_RE, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(ISO_TS_RE, " ")
    .replace(CLOCK_RE, " ")
    .replace(RELATIVE_RE, " ")
    .replace(COUNTER_RE, " ")
    .replace(COOKIE_RE, " ")
    .replace(/\s+/g, " ")
    .trim();
}

// ---------------------------------------------------------------------------
// Burst timing — the -10m..+30m window around a scheduled release
// ---------------------------------------------------------------------------

/**
 * True ONLY when a release is scheduled strictly BEFORE (cutoff - margin)
 * and we are inside [-10m, +30m] of it, clamped to the cutoff margin. Burst
 * NEVER fires after cutoff or inside the 15-minute margin.
 */
export function isInBurstWindow(
  entry: Pick<ReleaseWindowInfo, "scheduledUtc">,
  cutoffMs: number,
  nowMs: number,
): boolean {
  const scheduledMs = Date.parse(entry.scheduledUtc);
  if (!Number.isFinite(scheduledMs) || !Number.isFinite(cutoffMs)) return false;
  if (!(scheduledMs < cutoffMs - CUTOFF_MARGIN_MS)) return false;
  const burstEnd = Math.min(
    scheduledMs + BURST_TAIL_MS,
    cutoffMs - CUTOFF_MARGIN_MS,
  );
  return nowMs >= scheduledMs - BURST_LEAD_MS && nowMs <= burstEnd;
}

// ---------------------------------------------------------------------------
// Feed auto-discovery — <link rel="alternate"> on first HTML fetch
// ---------------------------------------------------------------------------

const LINK_TAG_RE = /<link\b[^>]*>/gi;
const FEED_TYPE_RE =
  /type=["'](application\/rss\+xml|application\/atom\+xml|application\/json)["']/i;
const REL_ALT_RE = /rel=["'][^"']*alternate[^"']*["']/i;
const HREF_RE = /href=["']([^"']+)["']/i;

/** Extract `<link rel="alternate">` feed URLs on the same domain (max 2). */
export function discoverAlternateFeeds(html: string, baseUrl: string): string[] {
  const out: string[] = [];
  for (const tag of html.slice(0, 100_000).matchAll(LINK_TAG_RE)) {
    if (!REL_ALT_RE.test(tag[0])) continue;
    const href = HREF_RE.exec(tag[0])?.[1];
    if (!href) continue;
    const isFeed =
      FEED_TYPE_RE.test(tag[0]) ||
      /\.(rss|atom|xml|json)(\?|$)/i.test(href);
    if (!isFeed) continue;
    try {
      const abs = new URL(href, baseUrl).toString();
      if (sameDomain(abs, baseUrl) && abs !== baseUrl && !out.includes(abs)) {
        out.push(abs);
      }
    } catch {
      /* unparseable href */
    }
    if (out.length >= 2) break;
  }
  return out;
}

// ---------------------------------------------------------------------------
// The watcher poll pass
// ---------------------------------------------------------------------------

export interface WatcherPollOpts {
  cfg: Config;
  guard?: HostGuard;
  nowMs?: number;
  /** Default db.nextReleaseForMarket — injectable for tests. */
  releaseEntryFor?: (marketAddress: string) => ReleaseWindowInfo | null;
  /** submissionsPerMarket limit for multi-note watching (default 3). */
  submissionsPerMarket?: number;
}

/** A market keeps being watched while slots remain, direction is unlocked,
 *  the pot is alive, and the cutoff hasn't passed (multi-note policy). */
export function watcherActiveForMarket(
  db: DelphiDb,
  market: CompetitionMarket,
  cfg: Config,
  nowMs = Date.now(),
  submissionsPerMarket = 3,
): boolean {
  const limit = cfg.multiNoteEnabled === false ? 1 : submissionsPerMarket;
  const subs = db.totalSubmissionsOnMarket(market.address);
  if (subs >= limit) return false;
  if (db.isDirectionFlipped(market.address)) return false;
  if (Number(market.potsRemaining.judgement) / 1e6 < 1) return false;
  const cutoffMs = Date.parse(market.evidenceCutoffAt);
  return Number.isFinite(cutoffMs) && nowMs < cutoffMs - CUTOFF_MARGIN_MS;
}

interface GuardLike {
  fetch(url: string, init?: RequestInit): Promise<GuardFetchResult>;
}

/** Un-guarded fallback when cfg.hostLimiterEnabled is off — direct fetch. */
const naiveGuard: GuardLike = {
  async fetch(url, init): Promise<GuardFetchResult> {
    try {
      const res = await fetch(url, {
        ...init,
        signal: init?.signal ?? AbortSignal.timeout(15_000),
      });
      const text =
        res.status === 304 ? undefined : await res.text().catch(() => "");
      return {
        ok: res.ok || res.status === 304,
        status: res.status,
        text,
        headers: res.headers,
      };
    } catch (e) {
      return { ok: false, reason: e instanceof Error ? e.message : String(e) };
    }
  },
};

interface DueSource {
  market: CompetitionMarket;
  src: WatchedSourceRow;
  entry: ReleaseWindowInfo | null;
  inBurst: boolean;
  headers: Record<string, string>;
}

/** Poll one due source; alternates are tried in the SAME pass when the
 *  primary host is blocked. Returns any triggers it fired. */
async function pollOneSource(
  db: DelphiDb,
  item: DueSource,
  sources: WatchedSourceRow[],
  guard: GuardLike,
  marketsByAddr: Map<string, CompetitionMarket>,
  nowMs: number,
): Promise<WatchTrigger[]> {
  const { market, src, entry, inBurst, headers } = item;
  const out: WatchTrigger[] = [];
  const res = await guard.fetch(src.url, { headers });
  if (res.status === 304) {
    db.updateWatchedSourceCheck(src.id, {});
    return out;
  }
  if (res.blocked || res.skipped === "host_blocked") {
    // Host blocked — try the market's alternates in this same pass.
    db.updateWatchedSourceCheck(src.id, {});
    const alternates = sources.filter((s) => s.id !== src.id);
    for (const alt of alternates) {
      const altRes = await guard.fetch(alt.url, {
        headers: { "User-Agent": "cg-research-miner/1.0", Accept: "*/*" },
      });
      if (!altRes.ok || altRes.status === 304 || !altRes.text) {
        db.updateWatchedSourceCheck(alt.id, {
          etag: altRes.headers?.get("etag"),
          lastModified: altRes.headers?.get("last-modified"),
        });
        continue;
      }
      const fired = processFetched(
        db,
        market,
        alt,
        altRes,
        marketsByAddr,
        entry,
        inBurst,
        nowMs,
      );
      if (fired) out.push(fired);
    }
    return out; // alternates consumed this pass — next cycle re-checks.
  }
  if (!res.ok || res.text === undefined) {
    db.updateWatchedSourceCheck(src.id, {});
    return out;
  }
  const ct = res.headers?.get("content-type") ?? "";
  const fired = processFetched(
    db,
    market,
    src,
    res,
    marketsByAddr,
    entry,
    inBurst,
    nowMs,
    ct,
  );
  if (fired) out.push(fired);
  return out;
}

const WATCH_PARALLEL_WORKERS = 8;

/**
 * One watcher pass: collect every due source across active markets, run
 * BURST items first through a bounded pool (8 workers — HostGuard enforces
 * per-host spacing/concurrency), skip on 304, hash-normalize on 200 (first
 * poll seeds only), and return triggers on real changes. Blocked hosts fail
 * over to alternates in the SAME pass. resultsOnly election rows fire only
 * on actual results.
 */
export async function pollWatchedSources(
  db: DelphiDb,
  markets: CompetitionMarket[],
  opts: WatcherPollOpts,
): Promise<WatchTrigger[]> {
  const triggers: WatchTrigger[] = [];
  if (opts.cfg.sourceWatcherEnabled === false) return triggers;
  const nowMs = opts.nowMs ?? Date.now();
  const guard: GuardLike =
    opts.guard ?? (opts.cfg.hostLimiterEnabled !== false ? defaultHostGuard : naiveGuard);
  const releaseEntryFor =
    opts.releaseEntryFor ?? ((a: string) => db.nextReleaseForMarket(a));
  const perMarket = opts.submissionsPerMarket ?? 3;
  const marketsByAddr = new Map(markets.map((m) => [m.address, m]));

  const due: DueSource[] = [];
  for (const market of markets) {
    if (!watcherActiveForMarket(db, market, opts.cfg, nowMs, perMarket)) {
      continue;
    }
    const entry = releaseEntryFor(market.address);
    const cutoffMs = Date.parse(market.evidenceCutoffAt);
    const inBurst =
      opts.cfg.burstModeEnabled !== false &&
      !!entry &&
      isInBurstWindow(entry, cutoffMs, nowMs);
    const interval = inBurst
      ? WATCH_BURST_INTERVAL_MS
      : WATCH_NORMAL_INTERVAL_MS;

    for (const src of db.listWatchedSourcesForMarket(market.address)) {
      const lastChecked = src.last_checked_at
        ? Date.parse(src.last_checked_at)
        : 0;
      if (nowMs - lastChecked < interval) continue;
      const headers: Record<string, string> = {
        "User-Agent": "cg-research-miner/1.0",
        Accept: "*/*",
      };
      if (src.etag) headers["If-None-Match"] = src.etag;
      if (src.last_modified) headers["If-Modified-Since"] = src.last_modified;
      due.push({ market, src, entry, inBurst, headers });
    }
  }
  // Burst-window items first — a 12s cadence can never starve behind slow
  // normal-cadence fetches.
  due.sort((a, b) => Number(b.inBurst) - Number(a.inBurst));

  const queue = [...due];
  const workers = Array.from(
    { length: Math.min(WATCH_PARALLEL_WORKERS, queue.length) },
    async () => {
      let item: DueSource | undefined;
      while ((item = queue.shift()) !== undefined) {
        const sources = db.listWatchedSourcesForMarket(item.market.address);
        try {
          const ts = await pollOneSource(
            db,
            item,
            sources,
            guard,
            marketsByAddr,
            nowMs,
          );
          triggers.push(...ts);
        } catch {
          db.updateWatchedSourceCheck(item.src.id, {});
        }
      }
    },
  );
  await Promise.all(workers);
  return triggers;
}

function processFetched(
  db: DelphiDb,
  market: CompetitionMarket,
  src: WatchedSourceRow,
  res: GuardFetchResult,
  marketsByAddr: Map<string, CompetitionMarket>,
  entry: ReleaseWindowInfo | null,
  inBurst: boolean,
  nowMs: number,
  contentType = "",
): WatchTrigger | null {
  const raw = res.text ?? "";
  const etag = res.headers?.get("etag") ?? null;
  const lastModified = res.headers?.get("last-modified") ?? null;

  // First fetch of an HTML page: auto-register <link rel="alternate"> feeds.
  if (src.last_hash === null && classifySourceKind(src.url, contentType) === "page") {
    const feeds = discoverAlternateFeeds(raw, src.url);
    const existing = db.listWatchedSourcesForMarket(market.address).length;
    feeds.slice(0, Math.max(0, MAX_WATCHED_SOURCES_PER_MARKET - existing)).forEach((f) =>
      db.upsertWatchedSource({
        marketAddress: market.address,
        url: f,
        kind: classifySourceKind(f),
        alternateUrls: [src.url],
      }),
    );
  }

  const hash = sha256(normalizeForChangeHash(raw, contentType));
  if (src.last_hash === null) {
    // Seed pass — never fire on the first observation.
    db.updateWatchedSourceCheck(src.id, {
      etag,
      lastModified,
      hash,
    });
    return null;
  }
  db.updateWatchedSourceCheck(src.id, { etag, lastModified });
  if (hash === src.last_hash) return null;

  // Election markets stay resultsOnly-safe: pre-vote churn never fires.
  const text =
    classifySourceKind(src.url, contentType) === "page"
      ? sanitizeScrapedText(raw)
      : raw.slice(0, 400_000);
  if (entry?.resultsOnly && !hasActualElectionResults(text)) {
    db.updateWatchedSourceCheck(src.id, { hash });
    return null;
  }

  // Outside burst mode, throttle per-source triggers to once per 5 min so
  // official pages with rotating banners cannot storm workers every 60s.
  const NON_BURST_TRIGGER_COOLDOWN_MS = 5 * 60_000;
  if (
    !inBurst &&
    src.last_changed_at &&
    nowMs - Date.parse(src.last_changed_at) < NON_BURST_TRIGGER_COOLDOWN_MS
  ) {
    db.updateWatchedSourceCheck(src.id, { hash });
    return null;
  }

  db.updateWatchedSourceCheck(src.id, { hash, changed: true });
  // Fresh content goes into url_cache so extract/SubQ never refetches.
  db.putUrlCache(src.url, text);
  return {
    marketAddress: market.address,
    url: src.url,
    text,
    detectedAtMs: nowMs,
    inBurst,
  };
}
