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
import {
  matchSoftwareRelease,
  namedReleaseUrls,
  parseReleaseTarget,
} from "../sources/recipes/softwareReleases.js";
import { isReleaseMarket } from "./factChecks.js";
import { sanitizeScrapedText } from "../utils/sanitize.js";
import {
  defaultHostGuard,
  guardedFetch,
  HONEST_BOT_HEADERS,
  INITIAL_HOST_INTERVAL_MS,
  type GuardFetchResult,
  type HostGuard,
} from "../sources/hostGuard.js";

export const WATCH_BURST_INTERVAL_MS = 12_000;
export const BURST_LEAD_MS = 10 * 60_000;
export const BURST_TAIL_MS = 30 * 60_000;
export const MAX_WATCHED_SOURCES_PER_MARKET = 4;
/** Release markets get 6 watched slots — the 4 GitHub race endpoints plus
 *  the named page + an alternate feed still fit side by side. */
export const MAX_WATCHED_SOURCES_PER_RELEASE_MARKET = 6;

export function maxWatchedForMarket(market: CompetitionMarket): number {
  return isReleaseMarket(market)
    ? MAX_WATCHED_SOURCES_PER_RELEASE_MARKET
    : MAX_WATCHED_SOURCES_PER_MARKET;
}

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
  /(?:^|\.)(?:bbc\.(?:com|co\.uk)|lemonde\.fr|nzz\.ch|reuters\.com|apnews\.com|bloomberg\.com|cnn\.com|nytimes\.com|wsj\.com|ft\.com|theguardian\.com|wikipedia\.org|wikimedia\.org|globalnews\.ca|cbc\.ca|timesofisrael\.com|japantimes\.co\.jp|swissinfo\.ch|news\.cn|xinhuanet\.com|nippon\.com|koreajoongangdaily\.joins\.com|reddit\.com|x\.com|twitter\.com|youtube\.com|mutualart\.com|liquipedia\.net|err\.ee)$/i;

export function isNoisyMediaHost(url: string): boolean {
  try {
    return NON_OFFICIAL_WATCH_RE.test(new URL(url).hostname.replace(/^www\./, ""));
  } catch {
    return false;
  }
}

/** Kinds that are cheap structured data — always polled before HTML pages. */
const FEED_KINDS = new Set(["api", "json", "rss", "atom"]);

/**
 * General domain→official-data-API upgrades (verified live). Given a blocked
 * HTML page or a dataSource URL, return the institution's official API/feed
 * endpoints worth polling instead — purely domain/pattern-driven, never
 * market-name-driven.
 */
export function officialFeedsForUrl(
  url: string,
  market?: CompetitionMarket,
): { url: string; kind: string }[] {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return [];
  }
  const host = u.hostname.toLowerCase();
  const q = `${market?.question ?? ""} ${market?.resolutionCriteria ?? ""}`;
  const out: { url: string; kind: string }[] = [];
  const add = (url: string, kind: string) => {
    if (!out.some((o) => o.url === url)) out.push({ url, kind });
  };

  if (/(^|\.)ibge\.gov\.br$/.test(host)) {
    add("https://servicodados.ibge.gov.br/api/v3/noticias/?qtd=10", "api");
    if (/ipca|inflation|cpi/i.test(q)) {
      add(
        "https://servicodados.ibge.gov.br/api/v3/agregados/7060/periodos/-3/variaveis/63?localidades=N1[all]",
        "api",
      );
    }
  }
  if (/(^|\.)aviationweather\.gov$/.test(host)) {
    const icao = /\b(?:K[A-Z]{3}|E[A-Z]{3}|C[A-Z]{3}|L[A-Z]{3}|R[A-Z]{3})\b/.exec(
      q,
    )?.[0];
    if (icao) {
      add(
        `https://aviationweather.gov/api/data/metar?ids=${icao}&format=json`,
        "api",
      );
    }
  }
  if (/(^|\.)usda\.gov$/.test(host)) {
    add("https://www.nass.usda.gov/rss/news.xml", "rss");
    if (/wasde|crop|wheat|corn|soy/i.test(q)) {
      add(
        "https://esmis.nal.usda.gov/publication/world-agricultural-supply-and-demand-estimates",
        "page",
      );
    }
  }
  if (/(^|\.)riigikogu\.ee$/.test(host)) {
    const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
    add(
      `https://api.riigikogu.ee/api/votings?startDate=${day(Date.now() - 7 * 86400e3)}&endDate=${day(Date.now())}`,
      "api",
    );
  }
  if (/(^|\.)toronto\.ca$/.test(host)) {
    add("https://www.toronto.ca/feed/", "rss");
    add(
      "https://ckan0.cf.opendata.inter.prod-toronto.ca/api/3/action/package_search?q=council&rows=5",
      "api",
    );
  }
  if (/(^|\.)legifrance\.gouv\.fr$/.test(host)) {
    add("https://www.senat.fr/dossiers-legislatifs.html", "page");
  }
  if (/(^|\.)securitycouncilreport\.org$/.test(host)) {
    add("https://press.un.org/en/rss.xml", "rss");
  }
  if (/(^|\.)go\.dev$/.test(host)) {
    add("https://go.dev/dl/?mode=json", "json");
  }
  if (/(^|\.)nodejs\.org$/.test(host)) {
    add("https://nodejs.org/dist/index.json", "json");
  }
  if (/(^|\.)parlament\.ch$/.test(host)) {
    add("https://ws-old.parlament.ch/affairs?format=json&pageNumber=1", "api");
  }
  // Official grid/system-operator data — real TSO demand series, not the
  // banned public forecast restatements.
  if (/(^|\.)(?:elexon\.co\.uk|bmreports\.com)$/.test(host)) {
    add(
      "https://data.elexon.co.uk/bmrs/api/v1/forecast/demand/day-ahead?format=json",
      "api",
    );
    add(
      "https://data.elexon.co.uk/bmrs/api/v1/demand/outturn?format=json",
      "api",
    );
  }
  if (/(^|\.)(?:ree\.es|esios\.ree\.es|apidatos\.ree\.es)$/.test(host)) {
    const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
    add(
      `https://apidatos.ree.es/en/datos/demanda/evolucion?start_date=${day(Date.now())}T00:00&end_date=${day(Date.now() + 2 * 86400e3)}T23:59&time_trunc=hour`,
      "api",
    );
  }
  if (/(^|\.)caiso\.com$/.test(host)) {
    add("https://www.caiso.com/outlook/current/demand.csv", "api");
    add("https://www.caiso.com/outlook/current/netdemand.csv", "api");
  }
  const gh =
    host === "github.com"
      ? /^\/([^/]+)\/([^/]+)/.exec(u.pathname)
      : host === "api.github.com"
        ? /^\/repos\/([^/]+)\/([^/]+)/.exec(u.pathname)
        : null;
  if (gh) {
    // Release-race endpoint set — tags (exact semver), published releases,
    // the atom mirror, and recently-closed PRs (leading release signals).
    const [owner, repo] = [gh[1], gh[2]];
    const target = market ? parseReleaseTarget(market) : null;
    add(
      `https://api.github.com/repos/${owner}/${repo}/git/matching-refs/tags/${target?.tagPrefix ?? "v"}`,
      "api",
    );
    add(
      `https://api.github.com/repos/${owner}/${repo}/releases?per_page=10`,
      "api",
    );
    add(`https://github.com/${owner}/${repo}/releases.atom`, "atom");
    add(
      `https://api.github.com/repos/${owner}/${repo}/pulls?state=closed&sort=updated&direction=desc&per_page=10`,
      "api",
    );
  }
  return out;
}

/**
 * Register the official URLs worth polling for a market: dataSources,
 * officialUrlFor (recipe homes), named release feeds — with each URL's
 * official API/feed upgrades promoted AHEAD of the HTML pages (structured
 * data is cheaper and less WAF-protected). HTML pages remain as secondary
 * backups. The rest go into every row's alternate_urls_json so a blocked
 * host fails over in the same pass. At most MAX_WATCHED_SOURCES_PER_MARKET
 * are kept.
 */
export function discoverWatchedSourcesForMarket(
  market: CompetitionMarket,
  db: DelphiDb,
): string[] {
  const feeds: { url: string; kind: string }[] = [];
  const pages: { url: string; kind: string }[] = [];
  const seen = new Set<string>();
  const push = (u: string | null | undefined) => {
    if (!u || !/^https?:\/\//i.test(u) || isNoisyMediaHost(u) || seen.has(u)) {
      return;
    }
    seen.add(u);
    for (const f of officialFeedsForUrl(u, market)) {
      if (!seen.has(f.url) && !isNoisyMediaHost(f.url)) {
        seen.add(f.url);
        feeds.push(f);
      }
    }
    pages.push({ url: u, kind: classifySourceKind(u) });
  };
  for (const u of market.dataSources ?? []) push(u);
  push(officialUrlFor(market));
  for (const u of namedReleaseUrls(market)) push(u);
  const lp = matchLocalPrimary(market);
  if (lp) push(officialUrlFor(market));

  // Release race — a repo named ONLY inside the question/criteria text
  // ("kubernetes/kubernetes on GitHub", no full URL in dataSources) still
  // registers its GitHub race endpoints.
  const sr = matchSoftwareRelease(market);
  if (sr) push(`https://github.com/${sr.owner}/${sr.repo}`);

  // Baseline pot snapshot — the release-race late-skip needs the pre-event
  // pot to know whether someone already drained it after the event.
  if (
    isReleaseMarket(market) &&
    !db.getState(`release_pot_baseline_${market.address}`)
  ) {
    db.setState(
      `release_pot_baseline_${market.address}`,
      String(Number(market.potsRemaining.judgement) / 1e6),
    );
  }

  const kept = [...feeds, ...pages].slice(0, maxWatchedForMarket(market));
  for (const s of kept) {
    db.upsertWatchedSource({
      marketAddress: market.address,
      url: s.url,
      kind: s.kind,
      alternateUrls: kept.map((k) => k.url).filter((u) => u !== s.url),
    });
  }
  return kept.map((k) => k.url);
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
  fetch(
    url: string,
    init?: RequestInit,
    opts?: { kind?: string },
  ): Promise<GuardFetchResult>;
  /** Learned per-host cadence — adaptive pacing when hostLimiter is on. */
  effectivePollIntervalMs?(
    urlOrHost: string,
    kind: string,
    inBurst: boolean,
    nowMs?: number,
  ): number;
  /** True when the host is blocked / circuit-open / backed-off. */
  isHostCooling?(urlOrHost: string, nowMs?: number): boolean;
  /** api.github.com endpoints being polled — scales the 80% rate budget. */
  setActiveGithubEndpointCount?(n: number): void;
}

/** Un-guarded fallback when cfg.hostLimiterEnabled is off — direct fetch. */
const naiveGuard: GuardLike = {
  async fetch(url, init): Promise<GuardFetchResult> {
    try {
      const res = await fetch(url, {
        ...init,
        headers: {
          ...HONEST_BOT_HEADERS,
          ...((init?.headers ?? {}) as Record<string, string>),
        },
        signal: init?.signal ?? AbortSignal.timeout(15_000),
      });
      const text =
        res.status === 304 ? undefined : await res.text().catch(() => "");
      return {
        ok: res.ok || res.status === 304,
        status: res.status,
        text,
        headers: res.headers,
        reason: res.status === 404 || res.status === 410 ? "wrong_url" : undefined,
      };
    } catch (e) {
      return { ok: false, reason: e instanceof Error ? e.message : String(e) };
    }
  },
  effectivePollIntervalMs(_u, _k, inBurst) {
    return inBurst ? WATCH_BURST_INTERVAL_MS : INITIAL_HOST_INTERVAL_MS;
  },
};

interface DueSource {
  market: CompetitionMarket;
  src: WatchedSourceRow;
  entry: ReleaseWindowInfo | null;
  inBurst: boolean;
  headers: Record<string, string>;
}

/** Hostname for same-host comparisons ("" when the URL won't parse). */
function hostOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return "";
  }
}

/** A `page` row that keeps tripping the WAF (403/blocked) while the SAME
 *  market has a healthy structured feed on the SAME host is pure poison —
 *  every failed HTML poll re-blocks the host the healthy API relies on.
 *  (Live: aviationweather.gov `/metar/data` 403 vs `/api/data/metar` 200.) */
function poisonedPageRow(
  src: WatchedSourceRow,
  sources: WatchedSourceRow[],
  res: GuardFetchResult,
): boolean {
  if (src.kind !== "page") return false;
  if (res.status !== 403 && res.blocked !== true) return false;
  const srcHost = hostOf(src.url);
  return sources.some(
    (s) =>
      s.id !== src.id &&
      FEED_KINDS.has(s.kind) &&
      s.last_hash !== null &&
      hostOf(s.url) === srcHost,
  );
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
  const res = await guard.fetch(src.url, { headers }, { kind: src.kind });
  if (res.status === 304) {
    db.updateWatchedSourceCheck(src.id, {});
    return out;
  }
  if (res.blocked || res.skipped === "host_blocked") {
    if (poisonedPageRow(src, sources, res)) {
      db.deleteWatchedSource(src.id); // never poison the healthy sibling API
      return out;
    }
    // Host blocked — try the market's alternates in this same pass.
    db.updateWatchedSourceCheck(src.id, {});
    const alternates = sources.filter((s) => s.id !== src.id);
    for (const alt of alternates) {
      const altRes = await guard.fetch(alt.url, {}, { kind: alt.kind });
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
  // Dead URL (404/410) — auto-rediscover an official feed and drop the row.
  if (res.status === 404 || res.status === 410 || res.reason === "wrong_url") {
    await rediscoverDeadSource(db, market, src, guard);
    db.updateWatchedSourceCheck(src.id, {});
    return out;
  }
  if (!res.ok || res.text === undefined) {
    if (poisonedPageRow(src, sources, res)) {
      db.deleteWatchedSource(src.id); // naiveGuard path: plain 403, no flag
      return out;
    }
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

/** A watched URL went 404/410 — swap in a live official feed: first try the
 *  domain's official API upgrades, then `<link rel="alternate">` feeds on the
 *  origin root. Only a live 200 replacement gets registered before the dead
 *  row is deleted. */
async function rediscoverDeadSource(
  db: DelphiDb,
  market: CompetitionMarket,
  src: WatchedSourceRow,
  guard: GuardLike,
): Promise<void> {
  const tryLive = async (url: string): Promise<boolean> => {
    const r = await guard.fetch(url, {}, { kind: classifySourceKind(url) });
    if (r.ok && r.status !== 304 && r.text !== undefined) {
      db.upsertWatchedSource({
        marketAddress: market.address,
        url,
        kind: classifySourceKind(url, r.headers?.get("content-type") ?? ""),
        alternateUrls: [src.url],
      });
      db.deleteWatchedSource(src.id);
      return true;
    }
    return false;
  };
  for (const f of officialFeedsForUrl(src.url, market)) {
    if (await tryLive(f.url)) return;
  }
  let origin: string;
  try {
    origin = new URL(src.url).origin + "/";
  } catch {
    return;
  }
  const root = await guard.fetch(origin, {}, { kind: "page" });
  if (!root.ok || !root.text) return;
  for (const f of discoverAlternateFeeds(root.text, origin)) {
    if (await tryLive(f)) return;
  }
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
  let githubEndpoints = 0;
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

    // Release race: an expected-release timestamp (milestone due_on or
    // cadence estimate) inside [-30m, +60m] of now tightens GitHub polling
    // to the 5s burst cadence — still strictly before the cutoff margin.
    const expectedMs = Date.parse(
      db.getState(`release_expected_utc_${market.address}`) ?? "",
    );
    const nearExpectedRelease =
      Number.isFinite(expectedMs) &&
      expectedMs - 30 * 60_000 <= nowMs &&
      nowMs <= expectedMs + 60 * 60_000 &&
      (!Number.isFinite(cutoffMs) || nowMs < cutoffMs - CUTOFF_MARGIN_MS);
    const raceHot = inBurst || nearExpectedRelease;

    // Feeds/APIs are checked FIRST; a market with at least one healthy
    // feed/API never wastes polls on an HTML backup — cooling or not
    // (a healthy `/api/data/metar` must stop `/metar/data` ever fetching).
    const sources = db
      .listWatchedSourcesForMarket(market.address)
      .sort(
        (a, b) => Number(FEED_KINDS.has(b.kind)) - Number(FEED_KINDS.has(a.kind)),
      );
    const hasHealthyFeed = sources.some(
      (s) =>
        FEED_KINDS.has(s.kind) &&
        s.last_hash !== null &&
        !(guard.isHostCooling?.(s.url, nowMs) ?? false),
    );

    for (const src of sources) {
      if (hasHealthyFeed && !FEED_KINDS.has(src.kind)) {
        continue; // HTML backup — the healthy feed covers this market
      }
      if (hostOf(src.url) === "api.github.com") githubEndpoints++;
      const lastChecked = src.last_checked_at
        ? Date.parse(src.last_checked_at)
        : 0;
      const interval =
        guard.effectivePollIntervalMs?.(src.url, src.kind, raceHot, nowMs) ??
        (raceHot ? WATCH_BURST_INTERVAL_MS : INITIAL_HOST_INTERVAL_MS);
      if (nowMs - lastChecked < interval) continue;
      const headers: Record<string, string> = {};
      if (src.etag) headers["If-None-Match"] = src.etag;
      if (src.last_modified) headers["If-Modified-Since"] = src.last_modified;
      due.push({ market, src, entry, inBurst, headers });
    }
  }
  // Burst-window items first — a 12s cadence can never starve behind slow
  // normal-cadence fetches.
  due.sort((a, b) => Number(b.inBurst) - Number(a.inBurst));
  guard.setActiveGithubEndpointCount?.(githubEndpoints || 1);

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
    feeds.slice(0, Math.max(0, maxWatchedForMarket(market) - existing)).forEach((f) =>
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
  // Structured release feeds on release markets are exempt — a real tag or
  // release change must fire IMMEDIATELY, never wait out a cooldown.
  const releaseFeed =
    isReleaseMarket(market) &&
    (FEED_KINDS.has(src.kind) ||
      /matching-refs|\/releases\b|releases\.atom|index\.json|mode=json/i.test(
        src.url,
      ));
  const NON_BURST_TRIGGER_COOLDOWN_MS = 5 * 60_000;
  if (
    !inBurst &&
    !releaseFeed &&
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

// ---------------------------------------------------------------------------
// OFFICIAL RSS/ATOM WATCHER — 60s poll of live-verified official feeds.
// A fresh <item>/<entry> on a parliament/statistics/court/agency feed is a
// breaking primary event: trigger a priority-150 research pass on the
// matching open market(s) in near-real time.
// ---------------------------------------------------------------------------

const RSS_UA = "cg-research-miner/1.0 (evidence miner; contact via delphi)";

export interface OfficialRssFeed {
  id: string;
  url: string;
  domains: string[];
  keywords: string[];
}

export interface FeedItem {
  title: string;
  link: string;
  pubDate?: string;
  guid?: string;
  summary?: string;
}

export interface RssWatchTrigger {
  feedId: string;
  marketAddress: string;
  title: string;
  url: string;
  pubDate?: string;
  summary?: string;
}

export const OFFICIAL_RSS_FEEDS: OfficialRssFeed[] = [
  {
    id: "bundestag_hib",
    url: "https://www.bundestag.de/static/appdata/includes/rss/hib.rss",
    domains: ["bundestag.de"],
    keywords: [
      "bundestag",
      "bt-drs",
      "drucksache",
      "pflegeneuordnungsgesetz",
      "transplantationsgesetz",
    ],
  },
  {
    id: "bundestag_aktuell",
    url: "https://www.bundestag.de/static/appdata/includes/rss/aktuellethemen.rss",
    domains: ["bundestag.de"],
    keywords: ["bundestag"],
  },
  {
    id: "riigikogu",
    url: "https://www.riigikogu.ee/feed/",
    domains: ["riigikogu.ee"],
    keywords: ["riigikogu", "estonia"],
  },
  {
    id: "uk_ons",
    url: "https://www.ons.gov.uk/releasecalendar?rss",
    domains: ["ons.gov.uk"],
    keywords: ["ons", "uk ons", "monthly gdp"],
  },
  {
    id: "uk_gov",
    url: "https://www.gov.uk/search/news-and-communications.atom",
    domains: ["gov.uk", "ons.gov.uk"],
    keywords: ["uk government"],
  },
  {
    id: "usda_nass",
    url: "https://www.nass.usda.gov/rss/news.xml",
    domains: ["usda.gov", "fas.usda.gov"],
    keywords: ["usda", "wasde", "wheat", "export sales"],
  },
  {
    id: "eia_today",
    url: "https://www.eia.gov/rss/todayinenergy.xml",
    domains: ["eia.gov"],
    keywords: ["eia", "gas storage"],
  },
  {
    id: "eia_press",
    url: "https://www.eia.gov/rss/press_rss.xml",
    domains: ["eia.gov"],
    keywords: ["eia", "natural gas"],
  },
  {
    id: "fed_monetary",
    url: "https://www.federalreserve.gov/feeds/press_monetary.xml",
    domains: ["federalreserve.gov"],
    keywords: ["fomc", "federal reserve"],
  },
  {
    id: "boc_press",
    url: "https://www.bankofcanada.ca/content_type/press-releases/feed/",
    domains: ["bankofcanada.ca"],
    keywords: ["bank of canada", "overnight rate"],
  },
  {
    id: "senat_fr",
    url: "https://www.senat.fr/rss/presse.xml",
    domains: ["senat.fr", "legifrance.gouv.fr", "assemblee-nationale.fr"],
    keywords: ["french senate", "plf 2027", "plfss", "49.3"],
  },
  {
    id: "toronto_city",
    url: "https://www.toronto.ca/feed/",
    domains: ["toronto.ca"],
    keywords: ["toronto city council", "toronto"],
  },
  {
    id: "un_press",
    url: "https://press.un.org/en/rss.xml",
    domains: ["un.org", "securitycouncilreport.org"],
    keywords: ["security council", "sudan", "1591"],
  },
  {
    id: "senado_br",
    url: "https://www12.senado.leg.br/noticias/feed/todasnoticias/RSS",
    domains: ["senado.leg.br"],
    keywords: ["brazil's federal senate", "pl 2.331", "streaming"],
  },
  {
    id: "rada_ua",
    url: "https://www.rada.gov.ua/rss/news/Novyny",
    domains: ["rada.gov.ua"],
    keywords: ["verkhovna rada", "ukraine"],
  },
];

const stripCdata = (s: string) =>
  s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1");
const decodeXmlEntities = (s: string) =>
  s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;/g, "'")
    .replace(/&#x27;/gi, "'")
    .replace(/&amp;/g, "&");
const tagText = (body: string, tag: string): string | undefined => {
  const m = new RegExp(
    `<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`,
    "i",
  ).exec(body);
  return m ? decodeXmlEntities(stripCdata(m[1]!).trim()) : undefined;
};

/**
 * Pure-regex feed parser (zero npm): RSS 2.0 `<item>`, Atom `<entry>` with
 * `<link href="..."/>`, and RDF `<item rdf:about="...">` (Bank of Canada).
 * CDATA stripped, basic entities decoded.
 */
export function parseFeedItems(xml: string): FeedItem[] {
  const out: FeedItem[] = [];
  for (const m of xml.matchAll(/<item(?:\s[^>]*)?>([\s\S]*?)<\/item>/gi)) {
    const body = m[1]!;
    const about = /rdf:about="([^"]+)"/i.exec(m[0])?.[1];
    const title = tagText(body, "title");
    const link =
      tagText(body, "link") ?? (about ? decodeXmlEntities(about) : undefined);
    if (!title && !link) continue;
    out.push({
      title: title ?? link ?? "",
      link: link ?? "",
      pubDate:
        tagText(body, "pubDate") ??
        tagText(body, "dc:date") ??
        tagText(body, "date"),
      guid: tagText(body, "guid"),
      summary: tagText(body, "description")?.slice(0, 400),
    });
  }
  for (const m of xml.matchAll(/<entry(?:\s[^>]*)?>([\s\S]*?)<\/entry>/gi)) {
    const body = m[1]!;
    const title = tagText(body, "title");
    const href = /<link[^>]+href="([^"]+)"[^>]*\/?>/i.exec(body)?.[1];
    if (!title && !href) continue;
    out.push({
      title: title ?? href ?? "",
      link: href ? decodeXmlEntities(href) : "",
      pubDate: tagText(body, "updated") ?? tagText(body, "published"),
      guid: tagText(body, "id"),
      summary: (tagText(body, "summary") ?? tagText(body, "content"))?.slice(
        0,
        400,
      ),
    });
  }
  return out;
}

/**
 * Feeds worth polling right now: any feed whose domains appear in an open
 * market's dataSources OR whose keywords appear in the question/criteria.
 */
export function activeOfficialRssFeedsForMarkets(
  markets: CompetitionMarket[],
): { feed: OfficialRssFeed; markets: CompetitionMarket[] }[] {
  const open = markets.filter(
    (m) => m.status === "open" && m.evidenceOpen === true,
  );
  const out: { feed: OfficialRssFeed; markets: CompetitionMarket[] }[] = [];
  for (const feed of OFFICIAL_RSS_FEEDS) {
    const matched = open.filter((m) => {
      const hosts = (m.dataSources ?? []).map((u) =>
        hostOf(u).replace(/^www\./, ""),
      );
      const text =
        `${m.question}\n${m.resolutionCriteria ?? ""}`.toLowerCase();
      return (
        hosts.some((h) =>
          feed.domains.some((d) => h === d || h.endsWith(`.${d}`)),
        ) || feed.keywords.some((k) => text.includes(k.toLowerCase()))
      );
    });
    if (matched.length) out.push({ feed, markets: matched });
  }
  return out;
}

/** Question entity tokens for item→market matching on multi-market feeds. */
function marketEntityTokens(m: CompetitionMarket): string[] {
  const toks =
    m.question.match(/\b[A-ZÀ-ÖØ-Þ][A-Za-zÀ-ÖØ-öø-ÿ0-9'&.-]{3,}\b/g) ?? [];
  const STOP = new Set([
    "will", "does", "did", "this", "that", "with", "from", "after", "before",
    "under", "over", "above", "below", "between", "during", "within", "have",
    "pass", "vote", "bill", "state", "final", "house", "december", "november",
    "january",
  ]);
  return [...new Set(toks.map((t) => t.toLowerCase()))].filter(
    (t) => !STOP.has(t),
  );
}

function matchRssItemToMarkets(
  feed: OfficialRssFeed,
  markets: CompetitionMarket[],
  item: FeedItem,
): CompetitionMarket[] {
  if (markets.length <= 1) return markets;
  const blob = `${item.title} ${item.summary ?? ""}`.toLowerCase();
  const matched = markets.filter((m) => {
    const q = `${m.question} ${m.resolutionCriteria ?? ""}`.toLowerCase();
    return (
      feed.keywords.some(
        (k) => blob.includes(k.toLowerCase()) && q.includes(k.toLowerCase()),
      ) || marketEntityTokens(m).some((t) => blob.includes(t))
    );
  });
  if (matched.length) return matched;
  // Very specific parliamentary feed: bill/plenum/vote items apply to every
  // open Bundestag market even without a literal keyword overlap.
  if (
    feed.id === "bundestag_hib" &&
    /\bbill|plenum|vote|drucksache|ausschuss|bundestag\b/i.test(blob)
  ) {
    return markets;
  }
  return [];
}

/**
 * Poll all active official feeds. Items dedupe via source_freshness rows
 * keyed `__rss_seen__` / `rss:<feedId>:<hash16>` — a `previous` row means
 * seen before. The first-ever poll per feed seeds silently (0 triggers).
 */
/** Per-feed conditional headers — a 15s poll cadence costs nothing when
 *  every unchanged feed returns a bare 304. */
const rssCondHeaders = new Map<
  string,
  { etag: string | null; lastModified: string | null }
>();

export async function pollOfficialRssFeeds(
  db: DelphiDb,
  markets: CompetitionMarket[],
  opts: {
    fetchFn?: typeof fetch;
    guard?: HostGuard;
    nowMs?: number;
    skipInitialSeed?: boolean;
  } = {},
): Promise<{ triggers: RssWatchTrigger[]; activeFeedCount: number }> {
  // HostGuard-wrapped fetch by default (per-host spacing + backoff);
  // an injected test fetchFn bypasses the guard entirely.
  const fetchFn =
    opts.fetchFn ?? guardedFetch(opts.guard ?? defaultHostGuard);
  const nowMs = opts.nowMs ?? Date.now();
  const active = activeOfficialRssFeedsForMarkets(markets);
  db.setState("active_rss_feeds_count", String(active.length));
  const triggers: RssWatchTrigger[] = [];

  const pollOne = async ({
    feed,
    markets: mts,
  }: (typeof active)[number]): Promise<void> => {
    let xml: string;
    try {
      const cond = rssCondHeaders.get(feed.url);
      const res = await fetchFn(feed.url, {
        headers: {
          "User-Agent": RSS_UA,
          Accept:
            "application/rss+xml,application/atom+xml,application/xml,text/xml,*/*",
          ...(cond?.etag ? { "If-None-Match": cond.etag } : {}),
          ...(cond?.lastModified
            ? { "If-Modified-Since": cond.lastModified }
            : {}),
        },
        signal: AbortSignal.timeout(10_000),
      });
      if (res.status === 304) return; // unchanged feed — zero parse work.
      if (!res.ok) return;
      rssCondHeaders.set(feed.url, {
        etag: res.headers.get("etag"),
        lastModified: res.headers.get("last-modified"),
      });
      xml = await res.text();
    } catch {
      return;
    }
    const items = parseFeedItems(xml).slice(0, 50);
    const seeded = db.getState(`rss_seeded_${feed.id}`) === "1";
    for (const item of items) {
      const hash = createHash("sha256")
        .update(item.link || item.guid || item.title)
        .digest("hex")
        .slice(0, 16);
      const pubMs = item.pubDate ? Date.parse(item.pubDate) : NaN;
      const updatedUtc = new Date(
        Number.isFinite(pubMs) ? pubMs : nowMs,
      ).toISOString();
      const f = db.touchSourceFreshness(
        "__rss_seen__",
        `rss:${feed.id}:${hash}`,
        updatedUtc,
        hash,
      );
      if (!seeded && !opts.skipInitialSeed) continue; // silent seed poll
      if (f.previous !== null) continue; // already seen
      for (const m of matchRssItemToMarkets(feed, mts, item)) {
        triggers.push({
          feedId: feed.id,
          marketAddress: m.address,
          title: item.title,
          url: item.link,
          pubDate: item.pubDate,
          summary: item.summary,
        });
      }
    }
    if (!seeded) db.setState(`rss_seeded_${feed.id}`, "1");
  };

  // Bounded ~6-way parallelism — feeds are small XML, never worth a queue.
  for (let i = 0; i < active.length; i += 6) {
    await Promise.allSettled(
      active.slice(i, i + 6).map((a) => pollOne(a)),
    );
  }
  return { triggers, activeFeedCount: active.length };
}
