import type { Config } from "../config/env.js";
import type { DelphiDb } from "../db/sqlite.js";
import type { CompetitionMarket } from "../types.js";
import type { ProviderRouter, QuotaMode } from "../llm/providerRouter.js";
import { fetchPageContent } from "./playwrightFetch.js";
import { matchSoftwareRelease } from "./recipes/softwareReleases.js";
import {
  isErrorOrBlockPageText,
  sanitizeScrapedText,
} from "../utils/sanitize.js";

const UA = "cg-research-miner/1.0";
/** Search-result cache: 20 min — markets move hourly; 6h results are stale. */
export const SEARCH_CACHE_TTL_MS = 20 * 60 * 1000;
/** Fetched page bodies: 60 min (watcher changes force a refetch anyway). */
const URL_CACHE_TTL_MS = 60 * 60 * 1000;
/** A market listed this recently gets a "past day" freshness window. */

export interface SearchResult {
  title: string;
  url: string;
  snippet?: string;
  publishedDate?: string;
  source:
    | "gemini_grounding"
    | "serper"
    | "serper_news"
    | "tavily"
    | "searxng"
    | "subq_search"
    | "google_news"
    | "duckduckgo";
}

export interface SearchDeps {
  router?: ProviderRouter;
}

// ---------------------------------------------------------------------------
// Result-URL hygiene: unwrap Google/DDG redirect wrappers and DROP
// un-unwrappable redirect URLs (they resolve to junk for fetch + precheck).
// ---------------------------------------------------------------------------

export function cleanResultUrl(url: string): string | null {
  try {
    const u = new URL(url);
    const host = u.hostname.replace(/^www\./, "");
    if (host === "google.com" || host.endsWith(".google.com")) {
      const q = u.searchParams.get("q") ?? u.searchParams.get("url");
      if (q && /^https?:\/\//.test(q)) return q;
      // google.com/goto, google.com/url without a clean target,
      // news.google.com/rss/articles — all un-unwrappable junk.
      return null;
    }
    if (host === "duckduckgo.com" && u.pathname.startsWith("/l/")) {
      const uddg = u.searchParams.get("uddg");
      if (uddg) return decodeURIComponent(uddg);
      return null;
    }
    if (host === "news.google.com" && u.pathname.startsWith("/rss/articles")) {
      return null;
    }
    return url;
  } catch {
    return null;
  }
}

/** Official primary domains (gov/court/parliament/central-bank/stats/council). */
const OFFICIAL_DOMAIN_RE =
  /(?:^|\.)(?:gov|gov\.uk|europa\.eu|admin\.ch|parlament\.ch|bundestag\.de|nrw\.de|senat\.fr|assemblee-nationale\.fr|go\.jp|gov\.br|gob\.mx|gov\.cn|riigikogu\.ee|rada\.gov\.ua|knesset\.gov\.il|assembly\.go\.kr|bankofcanada\.ca|federalreserve\.gov|ons\.gov\.uk|fipe\.org\.br|ibge\.gov\.br|bcb\.gov\.br|inegi\.org\.mx|statcan\.gc\.ca|rlp\.de|zuerich\.ch|toronto\.ca|calgary\.ca|newyorkfed\.org|chicagofed\.org|stlouisfed\.org|dallasfed\.org|atlantafed\.org|clevelandfed\.org|kansascityfed\.org|sanfranciscofed\.org|gouv\.fr|gob\.es|congreso\.es|senado\.es|gov\.au|aph\.gov\.au|gov\.ca|gc\.ca|canada\.ca|elections\.ca|parl\.ca|parliament\.uk|parliament\.nz|gov\.nz|gov\.ie|gov\.sg|gov\.in|nic\.in|gov\.pl|sejm\.gov\.pl|gov\.cz|gov\.za|gov\.il|gov\.it|governo\.it|go\.kr|bundesverfassungsgericht\.de|legifrance\.gouv\.fr|riksdagen\.se|tweedekamer\.nl|eerstekamer\.nl|parlamento\.it|senato\.it|camera\.it|diputados\.gob\.mx|senado\.gob\.mx|shugiin\.go\.jp|sangiin\.go\.jp|diet\.go\.jp|kantei\.go\.jp|cao\.go\.jp|un\.org|imf\.org|worldbank\.org|bis\.org|ecb\.europa\.eu|oecd\.org|wto\.org|who\.int|elexon\.co\.uk|bmreports\.com|ree\.es|caiso\.com|eia\.gov|usda\.gov|entsoe\.eu|rte-france\.com|netztransparenz\.de|aemo\.com\.au|ercot\.com|pjm\.com|nyiso\.com|iso-ne\.com|misoenergy\.org|fingrid\.fi|svk\.se|energinet\.dk|nodejs\.org|go\.dev|kubernetes\.io|bun\.sh|fide\.com|bolsadecereales\.com|bcr\.com\.ar)$/i;

/**
 * Junk-source ban — domains that can NEVER carry our evidence: social media,
 * personal blogs/forums, wikis, prediction markets, scraper aggregators,
 * and the banned river/weather-forecast sites. EVERYTHING else — official
 * domains, event organizers, credible news/press — is allowed through the
 * source gate (the HARD source_supports_fact checker still enforces truth).
 */
const JUNK_SOURCE_DOMAIN_RE =
  /(?:^|\.)(?:x\.com|twitter\.com|reddit\.com|facebook\.com|instagram\.com|tiktok\.com|youtube\.com|blogspot\.com|wordpress\.com|medium\.com|substack\.com|quora\.com|wikipedia\.org|wikimedia\.org|polymarket\.com|kalshi\.com|metaculus\.com|manifold\.markets|predictit\.org|mutualart\.com|artnet\.com|artnet\.news|liquipedia\.net|news\.google\.com|msn\.com|yahoo\.com|water\.noaa\.gov|wsv\.de|elwis\.de|bafg\.de|open-meteo\.com)$/i;

/** Hostname-level junk-source check (shared by both source gates). */
function isBannedSourceHost(host: string): boolean {
  return host.includes("pegelonline") || JUNK_SOURCE_DOMAIN_RE.test(host);
}

/** Is this URL's domain a banned junk source? */
export function isBannedSourceDomain(url: string | null | undefined): boolean {
  if (!url) return false;
  let host: string;
  try {
    host = new URL(url).hostname;
  } catch {
    host = url;
  }
  return isBannedSourceHost(host.replace(/^www\./, "").toLowerCase());
}

/**
 * Evidence source gate (replaces the strict trusted-news allowlist): any
 * valid http(s), non-homepage, non-junk URL may carry a submission —
 * official domains, event organizers, AND credible news outlets alike.
 */
export function isAllowedEvidenceDomain(
  url: string | null | undefined,
  market?: MarketRef,
): boolean {
  if (!url) return false;
  let p: URL;
  try {
    p = new URL(url);
  } catch {
    return false;
  }
  if (p.protocol !== "http:" && p.protocol !== "https:") return false;
  if (p.pathname.replace(/\/+$/, "").length === 0) return false; // homepage
  const host = p.hostname.replace(/^www\./, "").toLowerCase();
  // A market's own resolution host overrides the generic junk ban — a
  // Wikipedia-siteinfo market cites en.wikipedia.org itself.
  for (const h of marketResolutionHosts(market)) {
    if (host === h || host.endsWith(`.${h}`)) return true;
  }
  return !isBannedSourceHost(host);
}

const GITHUB_HOSTS = new Set([
  "github.com",
  "api.github.com",
  "raw.githubusercontent.com",
]);

type MarketRef = Pick<
  CompetitionMarket,
  "question" | "resolutionCriteria" | "dataSources"
>;

/** Real-TLD suffix filter for bare domain mentions — version strings like
 *  "v1.38.0" / "go1.27.5" never match (numeric or unlisted tail segment). */
const RESOLUTION_HOST_TLD_RE =
  /^(?:org|gov|edu|com|net|io|int|eu|uk|de|fr|es|ca|jp|kr|cn|br|ee|au|ch|il|vn|pl|mx|info|fyi|dev|app|ai)$/i;

/**
 * Hosts the market itself names as resolution ground truth — every
 * http(s) hostname plus explicit bare-domain mentions inside
 * `dataSources` and `resolutionCriteria`. A market's own resolution host
 * is ALWAYS an allowed evidence domain, even when it sits on the generic
 * junk ban (en.wikipedia.org on a Wikipedia siteinfo market).
 */
export function marketResolutionHosts(market?: MarketRef): Set<string> {
  const out = new Set<string>();
  if (!market) return out;
  const text = `${market.resolutionCriteria ?? ""}\n${(market.dataSources ?? []).join("\n")}`;
  for (const m of text.matchAll(/https?:\/\/[^\s"'<>)\]]+/gi)) {
    try {
      const h = new URL(m[0]).hostname
        .replace(/^www\./, "")
        .toLowerCase();
      if (h) out.add(h);
    } catch {
      /* unparseable URL fragment */
    }
  }
  for (const m of text.matchAll(
    /\b((?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,})\b/gi,
  )) {
    const host = m[1].replace(/^www\./, "").toLowerCase();
    const tld = host.split(".").pop() ?? "";
    if (RESOLUTION_HOST_TLD_RE.test(tld)) out.add(host);
  }
  return out;
}

function githubOwnerRepo(url: string, host: string): { owner: string; repo?: string } | null {
  try {
    const seg = new URL(url).pathname.split("/").filter(Boolean);
    if (host === "api.github.com") {
      if (seg[0] === "repos" && seg.length >= 3) return { owner: seg[1], repo: seg[2] };
      if ((seg[0] === "orgs" || seg[0] === "users") && seg.length >= 2) return { owner: seg[1] };
      return null;
    }
    if (seg.length >= 2) return { owner: seg[0], repo: seg[1] };
    if (seg.length === 1) return { owner: seg[0] };
    return null;
  } catch {
    return null;
  }
}

/** owner/repo pairs the market itself names on GitHub. */
function marketGithubRepos(market: MarketRef): { owner: string; repo: string }[] {
  const text = `${market.question}\n${market.resolutionCriteria}\n${(market.dataSources ?? []).join("\n")}`;
  const out: { owner: string; repo: string }[] = [];
  for (const m of text.matchAll(/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)/gi)) {
    out.push({ owner: m[1].toLowerCase(), repo: m[2].toLowerCase() });
  }
  const sr = matchSoftwareRelease(market as CompetitionMarket);
  if (sr) out.push({ owner: sr.owner.toLowerCase(), repo: sr.repo.toLowerCase() });
  return out;
}

/** GitHub is official ONLY for the repo the market actually names. */
function githubAllowedForMarket(url: string, host: string, market: MarketRef): boolean {
  const cand = githubOwnerRepo(url, host);
  if (!cand) return false;
  const owner = cand.owner.toLowerCase();
  const repo = cand.repo?.toLowerCase();
  const allowed = marketGithubRepos(market);
  if (!repo) return allowed.some((a) => a.owner === owner);
  return allowed.some((a) => a.owner === owner && a.repo === repo);
}

// File-extension lookalikes (markets.json, faq.md) are not real domains.
const FAKE_TLD = /^(?:json|csv|md|txt|pdf|xml|html?|js|ts|css|png|jpe?g|gif|svg|zip|yaml|yml|toml)$/i;
const DOMAIN_LITERAL_RE = /(?:https?:\/\/)?(?:www\.)?((?:[a-z0-9-]+\.)+[a-z]{2,})\b/gi;

/** Domains the market itself lists as its official sources. */
function marketListedDomains(market: MarketRef): Set<string> {
  const text = `${market.question}\n${market.resolutionCriteria}\n${(market.dataSources ?? []).join("\n")}`;
  const out = new Set<string>();
  for (const m of text.matchAll(DOMAIN_LITERAL_RE)) {
    const host = m[1].replace(/^www\./, "").toLowerCase();
    const tld = host.split(".").pop() ?? "";
    if (FAKE_TLD.test(tld) || GITHUB_HOSTS.has(host)) continue;
    out.add(host);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Verified site: domains — ONLY registrable domains the market itself
// declares (dataSources URLs + the release-calendar official URL). No
// domain is ever invented from question words.
// ---------------------------------------------------------------------------

/** Second-level public-suffix labels ("acme.co.uk" -> "acme", "x.gov.in" -> "x"). */
const COMPOUND_TLD_2 = new Set([
  "co", "com", "org", "net", "gov", "gob", "ac", "edu", "nic", "or", "go", "gen",
]);

/** Full registrable domain ("news.err.ee" -> "err.ee", "x.acme.co.uk" -> "acme.co.uk"). */
function registrableDomain(host: string): string {
  const parts = host.replace(/^www\./, "").toLowerCase().split(".");
  if (parts.length <= 2) return parts.join(".");
  const last = parts[parts.length - 1]!;
  const prev = parts[parts.length - 2]!;
  if (last.length === 2 && COMPOUND_TLD_2.has(prev) && parts.length >= 3) {
    return parts.slice(-3).join(".");
  }
  return parts.slice(-2).join(".");
}

/**
 * Registrable domains a `site:` operator may legitimately target: the hosts
 * explicitly listed in `market.dataSources` (junk/wiki/aggregator banned
 * hosts excluded) plus the release-calendar official URL when provided.
 */
export function verifiedSiteDomainsForMarket(
  market: Pick<CompetitionMarket, "dataSources">,
  officialUrl?: string | null,
): Set<string> {
  const out = new Set<string>();
  const add = (u: string | null | undefined) => {
    if (!u) return;
    let host: string;
    try {
      host = new URL(/^https?:\/\//i.test(u) ? u : `https://${u}`).hostname;
    } catch {
      return;
    }
    host = host.replace(/^www\./, "").toLowerCase();
    if (
      !host ||
      !host.includes(".") ||
      isBannedSourceHost(host) ||
      GITHUB_HOSTS.has(host)
    )
      return;
    out.add(registrableDomain(host));
  };
  for (const u of market.dataSources ?? []) add(u);
  add(officialUrl);
  return out;
}

/**
 * Official primary source check: banned domains first (river/gauge,
 * forecast-only weather, social, prediction markets), then GitHub (only the
 * market's own repo), then any domain the market itself lists, then the
 * built-in official-domain allowlist.
 */
export function isOfficialPrimaryDomain(
  url: string | null | undefined,
  market?: MarketRef,
): boolean {
  if (!url) return false;
  let host: string;
  try {
    host = new URL(url).hostname;
  } catch {
    host = url;
  }
  host = host.replace(/^www\./, "").toLowerCase();
  if (isBannedSourceHost(host)) return false;
  if (GITHUB_HOSTS.has(host)) {
    return market ? githubAllowedForMarket(url, host, market) : false;
  }
  if (market) {
    const listed = marketListedDomains(market);
    for (const d of listed) {
      if (host === d || host.endsWith(`.${d}`)) return true;
    }
    // Registrable-domain equivalence: a market listing `news.err.ee` also
    // trusts `www.err.ee` — same operator, different host label.
    const hostReg = registrableDomain(host);
    for (const d of listed) {
      if (hostReg && registrableDomain(d) === hostReg) return true;
    }
  }
  return OFFICIAL_DOMAIN_RE.test(host);
}


function decodeEntities(s: string): string {
  return s
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/<[^>]+>/g, "")
    .trim();
}

export function parseRssItems(xml: string): { title: string; url: string; publishedDate?: string }[] {
  const items: { title: string; url: string; publishedDate?: string }[] = [];
  const re = /<item>([\s\S]*?)<\/item>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml)) !== null) {
    const item = m[1];
    const title = /<title>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/title>/.exec(item)?.[1];
    const link = /<link>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/link>/.exec(item)?.[1];
    const pub = /<pubDate>([\s\S]*?)<\/pubDate>/.exec(item)?.[1];
    if (title && link) {
      items.push({
        title: decodeEntities(title),
        url: decodeEntities(link),
        publishedDate: pub?.trim(),
      });
    }
  }
  return items;
}

// ---------------------------------------------------------------------------
// 1. Gemini Grounding (Google Search) — delegated to ProviderRouter for
//    cooldown/cap handling. Returns URLs for us to fetch & verify ourselves.
// ---------------------------------------------------------------------------

async function groundingSearch(
  query: string,
  router: ProviderRouter,
  mode: QuotaMode = "background",
): Promise<SearchResult[]> {
  const r = await router.groundingSearch(query, { mode });
  return r.chunks.slice(0, 6).map((c) => ({
    title: c.title || c.uri,
    url: c.uri,
    source: "gemini_grounding" as const,
  }));
}

// ---------------------------------------------------------------------------
// 2. Serper — google.serper.dev, optional hl/gl for local-language results.
// ---------------------------------------------------------------------------

async function serperSearch(
  query: string,
  apiKey: string,
  opts: { hl?: string; gl?: string; tbs?: string } = {},
): Promise<SearchResult[]> {
  const res = await fetch("https://google.serper.dev/search", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-API-KEY": apiKey, "User-Agent": UA },
    body: JSON.stringify({
      q: query,
      num: 6,
      hl: opts.hl,
      gl: opts.gl,
      ...(opts.tbs ? { tbs: opts.tbs } : {}),
    }),
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`Serper HTTP ${res.status}`);
  const json = (await res.json()) as {
    organic?: { title?: string; link?: string; snippet?: string; date?: string }[];
  };
  return (json.organic ?? [])
    .filter((r) => r.link)
    .map((r) => ({
      title: r.title ?? r.link!,
      url: r.link!,
      snippet: r.snippet,
      publishedDate: r.date,
      source: "serper" as const,
    }));
}

/**
 * Serper /news — the breaking-speed endpoint. Separate from /search: returns
 * `json.news` items with `date`/`source` fields, tuned for minutes-old
 * headlines on blitz/pot-shock/urgent-cutoff triggers.
 */
export async function serperNewsSearch(
  query: string,
  apiKey: string,
  opts: {
    hl?: string;
    gl?: string;
    tbs?: string;
    fetchFn?: typeof fetch;
  } = {},
): Promise<SearchResult[]> {
  const res = await (opts.fetchFn ?? fetch)("https://google.serper.dev/news", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-API-KEY": apiKey,
      "User-Agent": UA,
    },
    body: JSON.stringify({
      q: query,
      num: 6,
      hl: opts.hl,
      gl: opts.gl,
      tbs: opts.tbs ?? "qdr:d",
    }),
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`Serper /news HTTP ${res.status}`);
  const json = (await res.json()) as {
    news?: {
      title?: string;
      link?: string;
      snippet?: string;
      date?: string;
      source?: string;
    }[];
  };
  return (json.news ?? [])
    .filter((r) => r.link)
    .map((r) => ({
      title: r.title ?? r.link!,
      url: r.link!,
      snippet: r.snippet,
      publishedDate: r.date,
      source: "serper_news" as const,
    }));
}

/** Categories where a paid /news call earns its credit — official-doc-heavy. */
export const SERPER_NEWS_CATEGORIES = new Set([
  "votes_government",
  "cities_local",
  "local_language",
  "niche_communities",
]);

const SERPER_NEWS_CACHE_TTL_MS = 5 * 60_000;

/**
 * Quota-guarded Serper /news wrapper: 5-min search_cache hit first, atomic
 * serper-quota reserve, redirect-unwrap via cleanResultUrl, non-empty results
 * cached so repeat triggers never double-spend.
 */
export async function searchBreakingNews(
  query: string,
  db: DelphiDb,
  cfg: Config,
  opts: {
    hl?: string;
    gl?: string;
    tbs?: "qdr:h" | "qdr:d";
    mode?: QuotaMode;
    fetchFn?: typeof fetch;
    /** Tavily failover freshness window (clamped to 1..3 days). */
    tavilyDays?: number;
  } = {},
): Promise<SearchResult[]> {
  if (!cfg.serperApiKey && !cfg.tavilyApiKey) return [];
  // /news doesn't understand the site: operator — validate, then de-scope.
  let q = validateSearchQuery(query);
  if (q === null) {
    q = validateSearchQuery(
      query.replace(/site:\S+\s*/g, "").replace(/\s{2,}/g, " ").trim(),
    );
  }
  if (q === null) return [];
  const cleanUrls = (rs: SearchResult[]): SearchResult[] =>
    rs
      .map((r) => {
        const clean = cleanResultUrl(r.url);
        return clean ? { ...r, url: clean } : null;
      })
      .filter((r): r is SearchResult => r !== null);
  let results: SearchResult[] = [];
  if (cfg.serperApiKey) {
    const cached = db.getSearchCache(
      query,
      "serper_news",
      SERPER_NEWS_CACHE_TTL_MS,
    );
    if (cached) return cached as SearchResult[];
    const res = db.tryReserveQuota("serper", {
      mode: opts.mode,
      meta: `news:${q.slice(0, 100)}`,
    });
    if (res.allowed) {
      try {
        results = await serperNewsSearch(q, cfg.serperApiKey, {
          hl: opts.hl,
          gl: opts.gl,
          tbs: opts.tbs ?? "qdr:d",
          fetchFn: opts.fetchFn,
        });
      } catch {
        results = [];
      }
      results = cleanUrls(results);
      if (results.length > 0) {
        db.putSearchCache(query, "serper_news", results);
        return results;
      }
    }
  }
  // Auto-failover: Serper unconfigured, quota-exhausted, errored, or empty
  // -> Tavily topic:"news" (STILL search_depth:"basic", never advanced).
  if (cfg.tavilyApiKey) {
    const tcached = db.getSearchCache(
      query,
      "tavily_news",
      SERPER_NEWS_CACHE_TTL_MS,
    );
    if (tcached) return tcached as SearchResult[];
    const res = db.tryReserveQuota("tavily", {
      mode: opts.mode,
      meta: `news:${q.slice(0, 100)}`,
    });
    if (!res.allowed) return [];
    try {
      results = await tavilySearch(q, cfg.tavilyApiKey, {
        topic: "news",
        days: Math.min(
          3,
          Math.max(1, opts.tavilyDays ?? (opts.tbs === "qdr:h" ? 1 : 2)),
        ),
        fetchFn: opts.fetchFn,
      });
    } catch {
      results = [];
    }
    results = cleanUrls(results);
    if (results.length > 0) db.putSearchCache(query, "tavily_news", results);
  }
  return results;
}

// ---------------------------------------------------------------------------
// 3. Tavily — STRICTLY search_depth:"basic". Never "advanced", never extract.
// ---------------------------------------------------------------------------

async function tavilySearch(
  query: string,
  apiKey: string,
  opts: {
    days?: number;
    topic?: "general" | "news";
    fetchFn?: typeof fetch;
  } = {},
): Promise<SearchResult[]> {
  const res = await (opts.fetchFn ?? fetch)("https://api.tavily.com/search", {
    method: "POST",
    headers: { "Content-Type": "application/json", "User-Agent": UA },
    body: JSON.stringify({
      api_key: apiKey,
      query,
      max_results: 5,
      search_depth: "basic",
      days: opts.days ?? 1,
      ...(opts.topic === "news" ? { topic: "news" } : {}),
    }),
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`Tavily HTTP ${res.status}`);
  const json = (await res.json()) as {
    results?: { title?: string; url?: string; content?: string; published_date?: string }[];
  };
  return (json.results ?? [])
    .filter((r) => r.url)
    .map((r) => ({
      title: r.title ?? r.url!,
      url: r.url!,
      snippet: r.content,
      publishedDate: r.published_date,
      source: "tavily" as const,
    }));
}

// ---------------------------------------------------------------------------
// 4a. Self-hosted SearXNG  4b. Google News RSS (free).
// ---------------------------------------------------------------------------

async function searxngSearch(
  query: string,
  baseUrl: string,
  opts: { timeRange?: "day" | "week" | "month" | "year" } = {},
): Promise<SearchResult[]> {
  const url =
    `${baseUrl.replace(/\/$/, "")}/search?q=${encodeURIComponent(query)}` +
    `&format=json${opts.timeRange ? `&time_range=${opts.timeRange}` : ""}`;
  const res = await fetch(url, {
    headers: { "User-Agent": UA },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`SearXNG HTTP ${res.status}`);
  const json = (await res.json()) as {
    results?: { title?: string; url?: string; content?: string }[];
  };
  return (json.results ?? [])
    .filter((r) => r.url)
    .slice(0, 6)
    .map((r) => ({
      title: r.title ?? r.url!,
      url: r.url!,
      snippet: r.content,
      source: "searxng" as const,
    }));
}

async function googleNewsSearch(query: string): Promise<SearchResult[]> {
  const url =
    `https://news.google.com/rss/search?q=${encodeURIComponent(query)}` +
    `&hl=en-US&gl=US&ceid=US:en`;
  const res = await fetch(url, {
    headers: { "User-Agent": UA },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`Google News RSS HTTP ${res.status}`);
  const xml = await res.text();
  return parseRssItems(xml)
    .slice(0, 5)
    .map((i) => ({ ...i, source: "google_news" as const }));
}

export function parseDuckDuckGoHtml(html: string): { title: string; url: string }[] {
  const out: { title: string; url: string }[] = [];
  const re =
    /<a[^>]+class="result__a"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    let url = decodeEntities(m[1]);
    const uddg = /[?&]uddg=([^&]+)/.exec(url);
    if (uddg) url = decodeURIComponent(uddg[1]);
    out.push({ title: decodeEntities(m[2]), url });
  }
  return out;
}

async function duckDuckGoSearch(query: string): Promise<SearchResult[]> {
  const res = await fetch(`https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`, {
    headers: { "User-Agent": UA },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`DuckDuckGo HTTP ${res.status}`);
  const html = await res.text();
  return parseDuckDuckGoHtml(html)
    .slice(0, 5)
    .map((r) => ({ ...r, source: "duckduckgo" as const }));
}

// ---------------------------------------------------------------------------
// Chained web search — FREE sources first (self-hosted SearXNG), paid serper /
// tavily only on SearXNG error-or-empty and always via an atomic quota
// reservation BEFORE the HTTP request. Then Gemini Grounding, GNews RSS, DDG.
// Order: SearXNG -> Serper -> Tavily(basic) -> Grounding -> GNews -> DDG.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Hard query validator — every query that reaches a search provider must be a
// clean 2–8 word human query. Raw question chunks ("Will ...", "publish by",
// "showing under 15.7% of Illi"), ISO/clock timestamps, threshold phrases,
// chopped fragments, and invented site: domains are all rejected.
// ---------------------------------------------------------------------------

const QUESTION_LEAD_RE =
  /^(?:will|does|did|is|are|has|have|can|would|should|could|shall|may|might|was|were|do)\b/i;
const QUESTION_JUNK_RE =
  /\bpublish\s+by\b|\bshowing\s+(?:under|over|above|below)\b|\bbe\s+listed\s+with\b|\bper\s+the\s+nws\b|\bin\s+its\s+dec\b|\?/i;
const ISO_DATE_RE = /\b20\d{2}-\d{2}-\d{2}\b/;
const CLOCK_RE = /\b\d{1,2}:\d{2}\b/;
const TZ_RE = /\b(?:utc|gmt|hst|cet|cest)\b/i;
const THRESHOLD_RE =
  /\b(?:at\s+least|or\s+(?:higher|more|later|lower|below)|above\s+\d+(?:\.\d+)?|under\s+\d+(?:\.\d+)?|below\s+\d+(?:\.\d+)?|over\s+\d+(?:\.\d+)?|no\s+more\s+than)\b|≥|>=|<=/i;

/**
 * Returns the normalized query when it is a clean human search string,
 * `null` when it carries raw-question garbage or unverified site: scopes.
 * `allowedSiteDomains` holds verified registrable domains (see
 * verifiedSiteDomainsForMarket); any `site:` host must equal or be a
 * subdomain of an allowed domain — with no allowed set, ANY site: is
 * rejected.
 */
export function validateSearchQuery(
  raw: string,
  allowedSiteDomains?: Set<string>,
): string | null {
  let q = (raw ?? "").replace(/\s+/g, " ").trim();
  q = q.replace(/^["'“”‘’]+|["'“”‘’]+$/g, "").replace(/\?+$/, "").trim();
  if (!q) return null;
  const tokens = q.split(" ");
  const nonSite = tokens.filter((t) => !/^-?site:/i.test(t));
  if (nonSite.length < 2) return null;
  if (tokens.length > 8) return null;
  if (QUESTION_LEAD_RE.test(q)) return null;
  if (QUESTION_JUNK_RE.test(q)) return null;
  if (ISO_DATE_RE.test(q)) return null;
  if (CLOCK_RE.test(q)) return null;
  if (TZ_RE.test(q)) return null;
  if (THRESHOLD_RE.test(q)) return null;
  // Chopped mid-word fragments: trailing ellipsis/dash/quote or unbalanced
  // double quotes.
  if (/[…—–-]\s*$/.test(q)) return null;
  if (/\.{2,}\s*$/.test(q)) return null;
  if ((q.match(/"/g) ?? []).length % 2 === 1) return null;
  const siteHosts = [...q.matchAll(/(?<![\w-])site:([^\s"]+)/gi)].map((m) =>
    m[1]!.toLowerCase().replace(/^www\./, "").replace(/\/.*$/, ""),
  );
  if (siteHosts.length) {
    if (!allowedSiteDomains || allowedSiteDomains.size === 0) return null;
    for (const h of siteHosts) {
      const ok = [...allowedSiteDomains].some((d) => {
        const dd = d.toLowerCase().replace(/^www\./, "");
        return (
          h === dd ||
          h.endsWith(`.${dd}`) ||
          registrableDomain(h) === registrableDomain(dd)
        );
      });
      if (!ok) return null;
    }
  }
  return q;
}

// Capitalized tokens that are never entity keywords.
const KEYWORD_STOP = new Set([
  "Will", "Does", "Did", "Is", "Are", "Has", "Have", "Can", "Could",
  "Would", "Should", "Shall", "May", "Might", "Was", "Were", "Do", "The",
  "This", "That", "These", "Those", "What", "When", "Which", "Where",
  "Who", "Whom", "Whose", "Why", "How", "Before", "After", "During",
  "Over", "Under", "Above", "Below", "Between", "Yes", "No", "True",
  "False", "UTC", "GMT", "METAR",
]);

/**
 * Clean entity keywords (proper nouns, acronyms, bill/docket/version IDs,
 * year/month) in order of appearance — NEVER question framing, thresholds,
 * ISO dates, UTC strings, or chopped fragments.
 */
function cleanEntityKeywords(question: string): string[] {
  const hits: { idx: number; tok: string }[] = [];
  const push = (m: RegExpExecArray) => {
    hits.push({ idx: m.index, tok: m[0].trim() });
  };
  // Bill/docket/version/case IDs first — the most discriminating tokens.
  const idRe =
    /\b(?:[A-Z]{1,3}-)?\d{1,3}\/\d{3,5}\b|\b[CTFS]-\d+\/\d+\b|\bv?\d+\.\d+\.\d+(?:-[A-Za-z0-9.]+)?\b|\b[A-Z]{2,}\s?\d{3,}\b/g;
  let m: RegExpExecArray | null;
  while ((m = idRe.exec(question)) !== null) push(m);
  // Proper nouns & acronyms (capitalized, not stopwords).
  const capRe = /\b[A-ZÀ-ÖØ-Þ][a-zà-öø-ÿ'&.-]{2,}\b|\b[A-Z]{2,}\b/g;
  while ((m = capRe.exec(question)) !== null) {
    const w = m[0];
    if (!KEYWORD_STOP.has(w) && !/^(Will|Does|The|This|That)$/i.test(w)) {
      hits.push({ idx: m.index, tok: w });
    }
  }
  // Year/month tokens anchor the window.
  const yrRe = /\b20\d{2}\b/g;
  while ((m = yrRe.exec(question)) !== null) push(m);
  const moRe =
    /\b(?:January|February|March|April|May|June|July|August|September|October|November|December)\b/g;
  while ((m = moRe.exec(question)) !== null) push(m);
  hits.sort((a, b) => a.idx - b.idx);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const h of hits) {
    const k = h.tok.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(h.tok);
    if (out.length >= 6) break;
  }
  return out;
}

/** site: hosts a recipe already emits — recipe code is pre-verified. */
function recipeSiteHosts(queries: string[] | undefined): Set<string> {
  const out = new Set<string>();
  for (const q of queries ?? []) {
    for (const m of q.matchAll(/(?<![\w-])site:([^\s"]+)/gi)) {
      out.add(m[1]!.toLowerCase().replace(/^www\./, "").replace(/\/.*$/, ""));
    }
  }
  return out;
}

/**
 * Clean keyword-only fallback plan — 0ms, 0 LLM calls. Builds short entity
 * queries from the market's proper nouns/acronyms/IDs/year plus verified
 * site: scopes (dataSources + official URL only). Used as the planner's
 * fallback and to fill any slots the LLM leaves invalid.
 */
export function buildCleanFallbackQueryPlan(
  market: CompetitionMarket,
  lp?: { queries: string[]; sourceLanguage?: string } | null,
  native?: { hl: string; gl: string; lang?: string } | null,
  officialUrl?: string | null,
): {
  keyEntity: string;
  localLanguage: string;
  localQueries: string[];
  englishQueries: string[];
} {
  const allowed = verifiedSiteDomainsForMarket(market, officialUrl);
  const recipeAllowed = new Set([...allowed, ...recipeSiteHosts(lp?.queries)]);
  const keywords = cleanEntityKeywords(
    `${market.question} ${market.resolutionCriteria ?? ""}`,
  );
  const keyEntity = keywords.slice(0, 4).join(" ");
  const englishQueries: string[] = [];
  const pushEn = (q: string) => {
    const v = validateSearchQuery(q, allowed);
    if (v && !englishQueries.includes(v)) englishQueries.push(v);
  };
  pushEn(keywords.join(" "));
  for (const d of [...allowed].slice(0, 2)) {
    pushEn(`site:${d} ${keywords.slice(0, 4).join(" ")}`);
  }
  const localQueries = (lp?.queries ?? [])
    .map((q) => validateSearchQuery(q, recipeAllowed))
    .filter((q): q is string => q !== null)
    .slice(0, 3);
  return {
    keyEntity,
    localLanguage: lp?.sourceLanguage ?? native?.lang ?? "en",
    localQueries,
    englishQueries: englishQueries.slice(0, 3),
  };
}

/**
 * Search-window fallback anchored to the market's own listing date. Past-24h
 * is always the default; when that comes back empty on a market older than
 * 24h, the wider window starts exactly at `listedAt` (`after:YYYY-MM-DD` for
 * SearXNG, `cdr:1,cd_min:MM/DD/YYYY` for Serper, `days:N` for Tavily) — it
 * NEVER opens a flat week/month window that could surface pre-listing
 * content.
 */
export function computeListedAtFallbackWindow(
  listedAt?: string,
  nowMs = Date.now(),
): {
  afterDate?: string;
  days: number;
  serperTbs: string;
  hasWiderWindow: boolean;
} {
  const listedMs = Date.parse(listedAt ?? "");
  if (!Number.isFinite(listedMs) || listedMs >= nowMs) {
    return {
      afterDate: undefined,
      days: 1,
      serperTbs: "qdr:d",
      hasWiderWindow: false,
    };
  }
  const d = new Date(listedMs);
  const afterDate = d.toISOString().slice(0, 10);
  const days = Math.max(1, Math.ceil((nowMs - listedMs) / 86_400_000));
  const mm = String(d.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(d.getUTCDate()).padStart(2, "0");
  const yyyy = d.getUTCFullYear();
  const serperTbs =
    days <= 1 ? "qdr:d" : `cdr:1,cd_min:${mm}/${dd}/${yyyy}`;
  return {
    afterDate,
    days,
    serperTbs,
    hasWiderWindow: nowMs - listedMs > 24 * 3600_000,
  };
}

/**
 * Retry-rewording for a failed/empty SearXNG query: strips `after:` date
 * operators, quotes, boolean operators and excess punctuation, keeping the
 * top 6–8 core terms. `site:` survives only when other words remain — a
 * bare `site:` retry is pointless.
 */
export function rewordQueryForRetry(query: string): string {
  const withoutAfter = query
    .replace(/\bafter:\S+/gi, " ")
    .replace(/\bbefore:\S+/gi, " ");
  const siteTerms = (withoutAfter.match(/site:\S+/gi) ?? []).map((s) =>
    s.toLowerCase(),
  );
  const core = withoutAfter
    .replace(/site:\S+/gi, " ")
    .replace(/["'()\[\]{}]/g, " ")
    .replace(/\b(?:AND|OR|NOT)\b/g, " ")
    .replace(/[-+|~*?]/g, " ")
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 3)
    .slice(0, 8)
    .join(" ");
  return core ? `${core}${siteTerms.length ? ` ${siteTerms.join(" ")}` : ""}`.trim() : "";
}

export async function searchWeb(
  query: string,
  db: DelphiDb,
  cfg: Config,
  opts: {
    ttlMs?: number;
    hl?: string;
    gl?: string;
    tbs?: string;
    router?: ProviderRouter;
    mode?: QuotaMode;
    /**
     * Paid-search gate (Serper/Tavily/Grounding). Default: only sniper-mode
     * callers may spend paid quota — background sweeps run FREE providers
     * (SearXNG + SubQ Responses) only.
     */
    allowPaidSearch?: boolean;
    /**
     * Market listing time — drives freshness windows: past-24h is the
     * default on every market, and SearXNG queries get an
     * `after:YYYY-MM-DD` operator anchored to `listedAt` so post-listing
     * content ranks first. When past-24h comes back empty on a market
     * older than 24h, the fallback widens strictly `since listedAt` —
     * never a flat week crossing before market open.
     */
    listedAt?: string;
    /**
     * Untouched-market blitz: skip the past-24h clamp entirely and query
     * strictly `since market.listedAt` (its own `:listed` cache namespace
     * so a stale/empty 24h cache entry can't shadow the widened pass).
     */
    forceSinceListedAt?: boolean;
  } = {},
): Promise<SearchResult[]> {
  const ttl = opts.ttlMs ?? SEARCH_CACHE_TTL_MS;
  const cacheQuery =
    opts.forceSinceListedAt === true ? `${query}:listed` : query;
  const cached = db.getSearchCache(cacheQuery, "web", ttl);
  if (cached) return cached as SearchResult[];

  const mode = opts.mode ?? "background";
  // Paid-search gate: only sniper/burst work may burn Serper/Tavily/
  // Grounding — background sweeps are free-provider only.
  const allowPaidSearch = opts.allowPaidSearch ?? mode === "sniper";

  // Freshness window: past-24h on ALL markets (listedAt fallback widens
  // `since listedAt` only when past-24h returns nothing on an older market).
  const fallback = computeListedAtFallbackWindow(opts.listedAt);
  // SearXNG "after:" operator biases results to post-listing content.
  const searchQuery =
    fallback.afterDate && !/\bafter:/i.test(query)
      ? `${query} after:${fallback.afterDate}`
      : query;
  // Reworded retries strip `after:` — re-anchor them to the listing date.
  const afterToken = /\bafter:(\S+)/i.exec(searchQuery)?.[1];
  const rewordKeepAfter = (q: string): string => {
    const rq = rewordQueryForRetry(q);
    return rq && afterToken && !/\bafter:/i.test(rq)
      ? `${rq} after:${afterToken}`
      : rq;
  };

  let results: SearchResult[] = [];

  // 1. FREE FIRST — self-hosted SearXNG. Every attempt is logged to
  //    api_usage (ok:<n> / empty / err:<reason>) so SearXNG reliability is
  //    visible in providerQuotaSnapshot instead of invisible in a catch.
  //    An empty/timed-out first pass retries ONCE with a reworded query and
  //    no time-range clamp before falling back to Serper/SubQ.
  if (cfg.searxngUrl) {
    const sxUrl = cfg.searxngUrl;
    const runSearxng = async (
      q: string,
      tr: "day" | "week" | undefined,
      tag: string,
    ): Promise<void> => {
      try {
        const raw = await searxngSearch(q, sxUrl, { timeRange: tr });
        // Clean/unwrap NOW so a page of redirect-wrapper junk counts as
        // "empty" and triggers the paid fallback.
        const cleaned = raw
          .map((r) => {
            const clean = cleanResultUrl(r.url);
            return clean ? { ...r, url: clean } : null;
          })
          .filter((r): r is SearchResult => r !== null);
        if (cleaned.length > 0) {
          db.recordApiUsage("searxng", { meta: `${tag}ok:${cleaned.length}` });
          results = cleaned;
        } else {
          db.recordApiUsage("searxng", { meta: `${tag}empty` });
        }
      } catch (e) {
        const reason = (e instanceof Error ? e.message : String(e)).slice(0, 60);
        db.recordApiUsage("searxng", { meta: `${tag}err:${reason}` });
      }
    };
    // Stage 1 — past-24h on every market; forceSinceListedAt skips the
    // clamp and queries strictly `since market.listedAt` directly.
    await runSearxng(
      searchQuery,
      opts.forceSinceListedAt ? undefined : "day",
      opts.forceSinceListedAt ? "listed_" : "",
    );
    if (results.length === 0) {
      const retryQ = rewordKeepAfter(searchQuery);
      if (retryQ && retryQ !== searchQuery) {
        await runSearxng(
          retryQ,
          opts.forceSinceListedAt ? undefined : "day",
          opts.forceSinceListedAt ? "listed_retry_" : "retry_",
        );
      }
    }
    // Past-24h returned ONLY banned/junk-source URLs on a market with a
    // wider window -> treat as empty and widen `since listedAt` now.
    if (
      results.length > 0 &&
      (fallback.hasWiderWindow || opts.forceSinceListedAt === true) &&
      results.every((r) => isBannedSourceDomain(r.url))
    ) {
      db.recordApiUsage("searxng", { meta: "junk_only" });
      results = [];
    }
    // Stage 2 — `since market.listedAt` fallback (older markets only).
    // The `after:` operator keeps it strictly post-listing; no time_range.
    if (
      results.length === 0 &&
      fallback.hasWiderWindow &&
      !opts.forceSinceListedAt
    ) {
      await runSearxng(searchQuery, undefined, "listed_");
      if (results.length === 0) {
        const retryQ = rewordKeepAfter(searchQuery);
        if (retryQ && retryQ !== searchQuery) {
          await runSearxng(retryQ, undefined, "listed_retry_");
        }
      }
    }
  }

  // 1b. SubQ web_search_preview — primary mode only, after SearXNG fails,
  //     BEFORE any paid Serper/Tavily credit is spent.
  if (results.length === 0 && opts.router?.canUseSubqSearch?.()) {
    try {
      results = await opts.router.subqWebSearch(query);
    } catch {
      results = [];
    }
  }

  // STRICT credit guard: Serper/Tavily/Grounding run ONLY when the caller
  // explicitly allows paid search (top-20 EV / <=6h cutoff / sniper) AND the
  // free providers returned nothing — a SearXNG outage no longer unlocks
  // paid credits on background sweeps.
  // Serper quota exhausted -> Tavily topic:"news" auto-failover below.
  let serperExhausted = false;
  if (results.length === 0 && cfg.serperApiKey && allowPaidSearch) {
    const res = db.tryReserveQuota("serper", {
      mode,
      meta: query.slice(0, 120),
    });
    if (res.allowed) {
      try {
        results = await serperSearch(query, cfg.serperApiKey, {
          hl: opts.hl,
          gl: opts.gl,
          tbs:
            opts.tbs ??
            (opts.forceSinceListedAt ? fallback.serperTbs : "qdr:d"),
        });
      } catch {
        results = [];
      }
      // Past-24h empty on an older market -> widen `since listedAt` once.
      if (
        results.length === 0 &&
        !opts.tbs &&
        fallback.hasWiderWindow &&
        !opts.forceSinceListedAt
      ) {
        const res2 = db.tryReserveQuota("serper", {
          mode,
          meta: `${query.slice(0, 100)} [listedAt-fallback]`,
        });
        if (res2.allowed) {
          try {
            results = await serperSearch(query, cfg.serperApiKey, {
              hl: opts.hl,
              gl: opts.gl,
              tbs: fallback.serperTbs,
            });
          } catch {
            results = [];
          }
        }
      }
    } else {
      serperExhausted = true;
    }
  }

  // 3. Tavily basic — ONLY if Serper also failed (never advanced/extract).
  //    A Serper-quota-exhausted pass auto-switches to topic:"news" with a
  //    1..3-day window so breaking coverage survives a Serper outage.
  if (results.length === 0 && cfg.tavilyApiKey && allowPaidSearch) {
    const res = db.tryReserveQuota("tavily", {
      mode,
      meta: query.slice(0, 120),
    });
    if (res.allowed) {
      try {
        results = await tavilySearch(
          query,
          cfg.tavilyApiKey,
          serperExhausted
            ? {
                topic: "news",
                days: Math.min(
                  3,
                  Math.max(1, opts.forceSinceListedAt ? fallback.days : 1),
                ),
              }
            : { days: opts.forceSinceListedAt ? fallback.days : 1 },
        );
      } catch {
        results = [];
      }
      if (
        results.length === 0 &&
        fallback.hasWiderWindow &&
        !opts.forceSinceListedAt
      ) {
        const res2 = db.tryReserveQuota("tavily", {
          mode,
          meta: `${query.slice(0, 100)} [listedAt-fallback]`,
        });
        if (res2.allowed) {
          try {
            results = await tavilySearch(
              query,
              cfg.tavilyApiKey,
              serperExhausted
                ? {
                    topic: "news",
                    days: Math.min(3, Math.max(2, fallback.days)),
                  }
                : { days: fallback.days },
            );
          } catch {
            results = [];
          }
        }
      }
    }
  }

  // 4. Gemini Grounding — a Gemini-quota call, gated with paid providers so
  //    background sweeps stay strictly SearXNG + SubQ.
  if (results.length === 0 && opts.router && allowPaidSearch) {
    try {
      results = await groundingSearch(query, opts.router, mode);
    } catch {
      results = [];
    }
  }
  if (results.length === 0) {
    try {
      results = await googleNewsSearch(query);
    } catch {
      /* fall through */
    }
  }
  if (results.length === 0) {
    try {
      results = await duckDuckGoSearch(query);
    } catch {
      results = [];
    }
  }

  // Unwrap redirect wrappers; drop un-unwrappable redirect URLs entirely.
  results = results
    .map((r) => {
      const clean = cleanResultUrl(r.url);
      return clean ? { ...r, url: clean } : null;
    })
    .filter((r): r is SearchResult => r !== null);

  // Never cache an empty result — a transient provider outage must not
  // poison the 20-min cache for this query.
  if (results.length > 0) {
    db.putSearchCache(cacheQuery, "web", results);
  }
  return results;
}

/**
 * Fetched-page cache + prompt-injection sanitization. 60-min TTL in
 * url_cache; returns sanitized plain text safe to feed into LLM prompts.
 */
export async function fetchSanitizedPage(
  url: string,
  db: DelphiDb | undefined,
  opts: {
    artifactsDir: string;
    ttlMs?: number;
    captureScreenshot?: boolean;
    fetchFn?: typeof fetch;
    /** Test-only PDF text extractor override. */
    extractPdfFn?: (buf: Buffer) => Promise<string>;
  },
): Promise<string> {
  const ttl = opts.ttlMs ?? URL_CACHE_TTL_MS;
  const cached = db?.getUrlCache(url, ttl);
  if (cached !== null && cached !== undefined) return cached;
  const page = await fetchPageContent(url, {
    artifactsDir: opts.artifactsDir,
    captureScreenshot: opts.captureScreenshot,
    fetchFn: opts.fetchFn,
    extractPdfFn: opts.extractPdfFn,
  });
  const text = sanitizeScrapedText(page.text);
  // Error/block pages (403/404/429/474/5xx, Cloudflare walls, captchas) are
  // NOT evidence — return empty and NEVER cache the error body in url_cache.
  if (
    (page.httpStatus !== undefined && page.httpStatus !== 200) ||
    isErrorOrBlockPageText(text)
  ) {
    return "";
  }
  // A page published before the market listed but UPDATED inside the
  // window is fresh evidence — the extractor/candidate carries this stamp
  // so publishedAfterMarketOpened can honor it.
  const stamped =
    page.updatedAtUtc && Number.isFinite(Date.parse(page.updatedAtUtc))
      ? `[UPDATED_UTC: ${new Date(page.updatedAtUtc).toISOString()}]\n${text}`
      : text;
  db?.putUrlCache(url, stamped);
  return stamped;
}

/** Free Google News RSS headlines for the hard novelty pre-check (no search quota). */
export async function fetchMainstreamNewsHeadlines(
  query: string,
  db?: DelphiDb,
): Promise<string[]> {
  const cacheKey = `headlines:${query}`;
  if (db) {
    const cached = db.getSearchCache(cacheKey, "gnews", SEARCH_CACHE_TTL_MS);
    if (cached) return cached as string[];
  }
  const items = await googleNewsSearch(query);
  const headlines = items.map((i) => i.title);
  // Never cache an empty list — a transient RSS outage must not poison the
  // 20-min headline cache for this market.
  if (headlines.length > 0) {
    db?.putSearchCache(cacheKey, "gnews", headlines);
  }
  return headlines;
}
