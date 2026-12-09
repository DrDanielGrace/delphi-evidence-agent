/**
 * Per-host HTTP guard for the aggressive engine — polite fetch pacing with
 * exponential backoff, block/captcha detection, honest-bot headers, a circuit
 * breaker so a hostile or sick host can never be hammered, AND a learned
 * per-host poll cadence persisted in SQLite (`host_pacing`) so restarts keep
 * the speeds each host has proven it tolerates. ONE shared instance guards
 * every watcher/release fetch; construct a private instance for tests.
 */
import type { DelphiDb } from "../db/sqlite.js";

/** Honest identity — official APIs rate-limit by UA; a truthful bot UA
 *  (with a contact page) gets better treatment than a browser spoof. */
export const HONEST_BOT_HEADERS: Record<string, string> = {
  "User-Agent": "CGResearchBot/1.0 (+https://hackathon.creativegrace.tech/delphi)",
  Accept: "application/json, application/xml, text/xml, text/html;q=0.9, */*;q=0.8",
  "Accept-Language": "en-US,en;q=0.9",
  "Accept-Encoding": "gzip, deflate, br",
};

export type HostBlockCause =
  | "wrong_url"
  | "rate_limited"
  | "waf_block"
  | "server_down";

type HostPacingDb = Pick<
  DelphiDb,
  "getHostPacing" | "upsertHostPacing" | "listHostPacing"
>;

export interface HostGuardOpts {
  /** Minimum spacing between request starts to the same host. */
  minSpacingMs?: number;
  /** Concurrent in-flight requests per host. */
  maxConcurrentPerHost?: number;
  /** Hard per-request timeout. */
  timeoutMs?: number;
  /** SQLite store for learned per-host speeds (survives restarts). */
  db?: HostPacingDb;
  /** Optional GitHub API token — NEVER logged or echoed. */
  githubToken?: string;
}

/** Last observed api.github.com rate-limit window (from response headers). */
export interface GithubRateLimitState {
  limit: number;
  remaining: number;
  resetMs: number;
  updatedAt: number;
}

export interface GuardFetchResult {
  ok: boolean;
  status?: number;
  text?: string;
  /** Raw response headers (ETag / Last-Modified / Retry-After consumers). */
  headers?: Headers;
  /** Suggested wait before retrying this host (backoff or Retry-After). */
  retryAfterMs?: number;
  /** Host is blocked (403/451/captcha) — caller should try alternates. */
  blocked?: boolean;
  /** Skip reason for fast-returns ("circuit_open" | "host_blocked"). */
  skipped?: string;
  reason?: string;
}

export interface RecoveredHost {
  host: string;
  intervalMs: number;
  recoveredAt: number;
}

export interface BlockedHostDetail {
  host: string;
  cause: HostBlockCause | null;
  blockedSinceMs: number;
  intervalMs: number;
}

interface HostState {
  inFlight: number;
  /** Next instant a request may START on this host (rate spacing). */
  nextAllowedAt: number;
  /** Retry-After/backoff — no new request until this instant. */
  backedOffUntil: number;
  consecutiveFailures: number;
  circuitOpenUntil: number;
  blockedUntil: number;
  /** Current block duration (15m initial, doubles to 60m on repeat). */
  blockMs: number;
  firstBlockedAt: number | null;
  waiting: Promise<void>[];
  // ---- learned pacing (persisted in host_pacing) ----
  intervalMs: number;
  cleanSinceMs: number | null;
  holdUntilMs: number;
  burstTolerant: boolean;
  lastCause: HostBlockCause | null;
  recoveredAt: number | null;
}

const BLOCK_RE =
  /cf-browser-verification|just a moment|attention required|access denied|enable javascript and cookies|captcha|recaptcha|hcaptcha|bot detection/i;
/** Definite interstitial-challenge signatures — safe to flag on ANY size
 *  page (a real page never renders these). */
const INTERSTITIAL_RE =
  /cf-browser-verification|<title>[^<]{0,80}(?:just\s+a\s+moment|attention\s+required|access\s+denied|captcha|robot)|enable javascript and cookies|checking your browser/i;
/** A 200-OK page is a block page ONLY on a definite interstitial signature,
 *  or when it is short (<15KB) AND matches the broad block regex — normal
 *  40KB+ government pages that merely embed a contact-form `recaptcha`
 *  script must never be treated as blocks. */
function isBlockPage200(text: string): boolean {
  const head = text.slice(0, 50_000);
  return (
    INTERSTITIAL_RE.test(head) ||
    (text.length < 15_000 && BLOCK_RE.test(head))
  );
}
const BLOCK_STATUSES = new Set([403, 451]);
const CIRCUIT_THRESHOLD = 5;
const CIRCUIT_OPEN_MS = 15 * 60_000;
const BACKOFF_BASE_MS = 30_000;
const BACKOFF_MAX_MS = 1_800_000; // 30m cap
const BLOCK_INITIAL_MS = 15 * 60_000;
const BLOCK_MAX_MS = 60 * 60_000;

// ---- adaptive per-host pacing ----
export const INITIAL_HOST_INTERVAL_MS = 60_000; // every host starts at 60s
const HTML_MIN_INTERVAL_MS = 30_000; // HTML pages: up to 30s when clean
const API_MIN_INTERVAL_MS = 15_000; // APIs/feeds may speed up to 15s
const CLEAN_PROMOTE_MS = 5 * 60_000; // 5m clean before stepping faster
const SLOWDOWN_HOLD_MS = 5 * 60_000; // 5m hold after trouble before promoting
const MAX_HOST_INTERVAL_MS = 300_000; // 5 min max (never stuck at 15m/30m)
const SLOW_RESPONSE_MS = 10_000; // response slower than this counts as trouble
                                 // (transatlantic gov APIs take 6-7s normally)
const BURST_TOLERANT_INTERVAL_MS = 12_000; // 12s inside a burst window
const FEED_KINDS = new Set(["api", "json", "rss", "atom"]);
/** Documented slower floors observed live (strict per-host rate limits). */
const HOST_MIN_INTERVAL_MS: Record<string, number> = {
  "api.riigikogu.ee": 60_000, // strict burst limit observed live
  "api.github.com": 60_000, // 60/hr unauthenticated
  "servicodados.ibge.gov.br": 30_000,
  "aviationweather.gov": 30_000, // documented 100/min limit
  "nodejs.org": 30_000,
  "go.dev": 30_000,
};

/** Retry-After: integer seconds OR HTTP-date. ms until retry, 0 if absent. */
export function parseRetryAfterMs(
  value: string | null,
  nowMs = Date.now(),
): number {
  if (!value) return 0;
  const secs = Number(value);
  if (Number.isFinite(secs)) return Math.max(0, secs * 1000);
  const dateMs = Date.parse(value);
  if (Number.isFinite(dateMs)) return Math.max(0, dateMs - nowMs);
  return 0;
}

/** Exponential backoff: 30s -> 60s -> 2m -> 4m -> 8m -> 16m -> 30m cap, ±20% jitter. */
export function backoffMs(consecutiveFailures: number): number {
  const base = Math.min(
    BACKOFF_BASE_MS * 2 ** Math.max(0, consecutiveFailures - 1),
    BACKOFF_MAX_MS,
  );
  return Math.round(base * (0.8 + Math.random() * 0.4));
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function hostKey(url: string): string {
  try {
    return new URL(url).host.toLowerCase();
  } catch {
    return url;
  }
}

export class HostGuard {
  private hosts = new Map<string, HostState>();
  private minSpacing: number;
  private maxConcurrent: number;
  private timeoutMs: number;
  private fetchFn: typeof fetch;
  private nowFn: () => number;
  private db?: HostPacingDb;
  private recoveredHosts: RecoveredHost[] = [];
  private githubToken?: string;
  private githubRateLimit: GithubRateLimitState | null = null;
  private activeGithubEndpoints = 1;

  constructor(
    opts: HostGuardOpts = {},
    // Resolve globalThis.fetch lazily — a vi.stubGlobal("fetch") in tests
    // must reach even a module-import-time defaultHostGuard.
    fetchFn: typeof fetch = (...args) => globalThis.fetch(...args),
    nowFn: () => number = () => Date.now(),
  ) {
    this.minSpacing = opts.minSpacingMs ?? 1000;
    this.maxConcurrent = opts.maxConcurrentPerHost ?? 2;
    this.timeoutMs = opts.timeoutMs ?? 12_000;
    this.fetchFn = fetchFn;
    this.nowFn = nowFn;
    this.db = opts.db;
    this.githubToken = opts.githubToken;
  }

  /** Attach the pacing store after construction (scheduler boot). */
  attachDb(db: HostPacingDb): void {
    this.db = db;
  }

  /** GitHub token (release-race auth). Never logged. */
  setGithubToken(token?: string): void {
    this.githubToken = token && token.length > 0 ? token : undefined;
  }

  /** Effective GitHub token — explicit setting wins, env is the fallback. */
  private ghToken(): string | undefined {
    const t = this.githubToken ?? process.env.GITHUB_TOKEN;
    return t && t.length > 0 ? t : undefined;
  }

  /** Last api.github.com rate-limit window observed from response headers. */
  getGithubRateLimit(): GithubRateLimitState | null {
    return this.githubRateLimit;
  }

  /** Count of currently-watched api.github.com sources — scales the
   *  80% budget floor so many repos share the hourly window safely. */
  setActiveGithubEndpointCount(n: number): void {
    this.activeGithubEndpoints = Math.max(1, Math.floor(n) || 1);
  }

  private state(host: string): HostState {
    let st = this.hosts.get(host);
    if (!st) {
      const row = this.db?.getHostPacing(host);
      st = {
        inFlight: 0,
        nextAllowedAt: 0,
        backedOffUntil: 0,
        consecutiveFailures: 0,
        circuitOpenUntil: 0,
        blockedUntil: 0,
        blockMs: BLOCK_INITIAL_MS,
        firstBlockedAt: row?.first_blocked_at ?? null,
        waiting: [],
        intervalMs: row?.interval_ms ?? INITIAL_HOST_INTERVAL_MS,
        cleanSinceMs: row?.clean_since_ms ?? null,
        holdUntilMs: row?.hold_until_ms ?? 0,
        burstTolerant: row?.burst_tolerant === 1,
        lastCause: (row?.last_cause as HostBlockCause | null) ?? null,
        recoveredAt: row?.recovered_at ?? null,
      };
      this.hosts.set(host, st);
    }
    return st;
  }

  private persistPacing(host: string, st: HostState): void {
    try {
      this.db?.upsertHostPacing({
        host,
        intervalMs: st.intervalMs,
        cleanSinceMs: st.cleanSinceMs,
        holdUntilMs: st.holdUntilMs,
        burstTolerant: st.burstTolerant,
        lastCause: st.lastCause,
        firstBlockedAt: st.firstBlockedAt,
        recoveredAt: st.recoveredAt,
      });
    } catch {
      /* pacing persistence is best-effort — never break a fetch */
    }
  }

  /** Trouble → instantly double the learned interval, hold 30m, no bursting. */
  private applySlowdown(
    host: string,
    st: HostState,
    cause: HostBlockCause,
    now: number,
  ): void {
    st.intervalMs = Math.min(st.intervalMs * 2, MAX_HOST_INTERVAL_MS);
    st.holdUntilMs = now + SLOWDOWN_HOLD_MS;
    st.cleanSinceMs = null;
    st.burstTolerant = false;
    st.lastCause = cause;
    this.persistPacing(host, st);
  }

  /** Clean 200/304 → recover blocked hosts, then step faster every 30m. */
  private applyClean(
    host: string,
    st: HostState,
    kind: string,
    now: number,
  ): void {
    if (st.firstBlockedAt !== null) {
      // True recovery: step the interval back DOWN toward safe speed —
      // a host stuck at 960s/1800s after one 403 must never stay there.
      // <=4min resets straight to the 2min initial; anything slower halves.
      st.intervalMs =
        st.intervalMs <= 240_000
          ? INITIAL_HOST_INTERVAL_MS
          : Math.max(INITIAL_HOST_INTERVAL_MS, Math.round(st.intervalMs / 2));
      st.holdUntilMs = 0;
      st.cleanSinceMs = now; // 30m clean from here continues stepping down
      this.recoveredHosts.push({
        host,
        intervalMs: st.intervalMs,
        recoveredAt: now,
      });
      st.firstBlockedAt = null;
      st.blockedUntil = 0;
      st.lastCause = null;
      st.recoveredAt = now;
    }
    if (st.cleanSinceMs === null) st.cleanSinceMs = now;
    const floor = Math.max(
      FEED_KINDS.has(kind) ? API_MIN_INTERVAL_MS : HTML_MIN_INTERVAL_MS,
      HOST_MIN_INTERVAL_MS[host] ?? 0,
    );
    if (
      now >= st.holdUntilMs &&
      now - st.cleanSinceMs >= CLEAN_PROMOTE_MS &&
      st.intervalMs > floor
    ) {
      st.intervalMs = Math.max(floor, st.intervalMs / 2);
      st.cleanSinceMs = now; // next step-up needs another clean 30m
      if (st.intervalMs <= HTML_MIN_INTERVAL_MS) st.burstTolerant = true;
    }
    this.persistPacing(host, st);
  }

  /** Wait for a rate-spacing + concurrency slot on this host. */
  private async acquireSlot(st: HostState): Promise<void> {
    while (st.inFlight >= this.maxConcurrent) {
      await sleep(10);
    }
    st.inFlight++;
  }

  async fetch(
    url: string,
    init: RequestInit = {},
    opts: { kind?: string } = {},
  ): Promise<GuardFetchResult> {
    const host = hostKey(url);
    const st = this.state(host);
    const now = this.nowFn();
    const kind = opts.kind ?? "page";

    // Fast-returns — never touch the network when the host is known-bad.
    if (st.circuitOpenUntil > now) {
      return {
        ok: false,
        skipped: "circuit_open",
        retryAfterMs: st.circuitOpenUntil - now,
      };
    }
    if (st.blockedUntil > now) {
      return {
        ok: false,
        blocked: true,
        skipped: "host_blocked",
        retryAfterMs: st.blockedUntil - now,
      };
    }
    if (st.backedOffUntil > now) {
      return {
        ok: false,
        skipped: "backed_off",
        retryAfterMs: st.backedOffUntil - now,
      };
    }

    const isGh = host === "api.github.com";

    // 80% GitHub rate budget — never issue a call that would push usage past
    // 80% of the hourly window. Waits out the reset instead of burning quota.
    const rl = this.githubRateLimit;
    if (
      isGh &&
      rl &&
      now < rl.resetMs &&
      rl.remaining <= Math.ceil(rl.limit * 0.2)
    ) {
      return {
        ok: false,
        skipped: "rate_budget_80pct",
        retryAfterMs: rl.resetMs - now,
      };
    }

    // Rate spacing — wait out the min-gap, then take a concurrency slot.
    const gap = st.nextAllowedAt - now;
    if (gap > 0) await sleep(gap);
    await this.acquireSlot(st);
    st.nextAllowedAt = this.nowFn() + this.minSpacing;

    try {
      const t0 = this.nowFn();
      const callerHeaders = (init.headers ?? {}) as Record<string, string>;
      const ghHeaders: Record<string, string> = isGh
        ? {
            ...(!("Accept" in callerHeaders || "accept" in callerHeaders)
              ? { Accept: "application/vnd.github+json" }
              : {}),
            "X-GitHub-Api-Version": "2022-11-28",
            ...(this.ghToken()
              ? { Authorization: `Bearer ${this.ghToken()}` }
              : {}),
          }
        : {};
      const res = await this.fetchFn(url, {
        ...init,
        headers: {
          ...HONEST_BOT_HEADERS,
          ...ghHeaders,
          ...callerHeaders,
        },
        signal: init.signal ?? AbortSignal.timeout(this.timeoutMs),
      });
      const status = res.status;
      const elapsed = this.nowFn() - t0;

      // Track GitHub's rate-limit window on EVERY api.github.com response
      // (200/304/403/429) — the 80% budget + cadence math read it.
      if (isGh) {
        const lim = Number(res.headers.get("x-ratelimit-limit"));
        const rem = Number(res.headers.get("x-ratelimit-remaining"));
        const rst = Number(res.headers.get("x-ratelimit-reset"));
        if (
          Number.isFinite(lim) &&
          lim > 0 &&
          Number.isFinite(rem) &&
          Number.isFinite(rst) &&
          rst > 0
        ) {
          this.githubRateLimit = {
            limit: lim,
            remaining: rem,
            resetMs: rst * 1000,
            updatedAt: now,
          };
        }
      }

      // GitHub secondary/primary rate limit on 403 or 429 — NOT a WAF block.
      // retry-after wins; remaining:0 waits for reset; else exp backoff.
      if (isGh && (status === 403 || status === 429)) {
        const raMs = parseRetryAfterMs(res.headers.get("retry-after"), now);
        const remHdr = res.headers.get("x-ratelimit-remaining");
        let secondary = status === 429 || raMs > 0 || remHdr === "0";
        let ghBody = "";
        if (!secondary) {
          ghBody = await res.text().catch(() => "");
          secondary =
            /secondary rate limit|abuse detection|api rate limit exceeded/i.test(
              ghBody,
            );
        }
        if (secondary) {
          st.consecutiveFailures++;
          const wait =
            raMs > 0
              ? raMs
              : remHdr === "0" &&
                  this.githubRateLimit &&
                  this.githubRateLimit.resetMs > now
                ? this.githubRateLimit.resetMs - now
                : backoffMs(st.consecutiveFailures);
          st.backedOffUntil = now + wait;
          this.tripCircuitIfNeeded(st);
          this.applySlowdown(host, st, "rate_limited", now);
          return {
            ok: false,
            status,
            retryAfterMs: wait,
            reason: "rate_limited",
            headers: res.headers,
            text: ghBody || undefined,
          };
        }
        // A real 403 without rate-limit markers falls through to the
        // generic WAF classification below.
      }

      // Cloudflare challenge page — WAF block even on a big 200 HTML body.
      if (res.headers.get("cf-mitigated") === "challenge") {
        const text = await res.text().catch(() => "");
        this.markBlocked(st, "waf_block");
        this.applySlowdown(host, st, "waf_block", this.nowFn());
        return {
          ok: false,
          blocked: true,
          status,
          retryAfterMs: st.blockedUntil - this.nowFn(),
          reason: "waf_challenge",
          text,
          headers: res.headers,
        };
      }

      // Dead URL — NOT a host problem; no slowdown, caller auto-rediscovers.
      if (status === 404 || status === 410) {
        const text = await res.text().catch(() => "");
        return { ok: false, status, text, headers: res.headers, reason: "wrong_url" };
      }

      // 304 — conditional request hit: cheap success, no body needed.
      if (status === 304) {
        st.consecutiveFailures = 0;
        st.blockMs = BLOCK_INITIAL_MS;
        this.applyClean(host, st, kind, this.nowFn());
        return { ok: true, status, headers: res.headers };
      }

      if (status === 429 || status === 503) {
        const ra = parseRetryAfterMs(
          res.headers.get("retry-after"),
          this.nowFn(),
        );
        st.consecutiveFailures++;
        const wait = ra > 0 ? ra : backoffMs(st.consecutiveFailures);
        st.backedOffUntil = this.nowFn() + wait;
        this.tripCircuitIfNeeded(st);
        this.applySlowdown(host, st, "rate_limited", this.nowFn());
        return {
          ok: false,
          status,
          retryAfterMs: wait,
          reason: "rate_limited",
          headers: res.headers,
        };
      }

      if (BLOCK_STATUSES.has(status)) {
        this.markBlocked(st, "waf_block");
        this.applySlowdown(host, st, "waf_block", this.nowFn());
        return {
          ok: false,
          blocked: true,
          status,
          retryAfterMs: st.blockedUntil - this.nowFn(),
          reason: "waf_block",
          headers: res.headers,
        };
      }

      const text = await res.text().catch(() => "");
      if (res.ok && isBlockPage200(text)) {
        this.markBlocked(st, "waf_block");
        this.applySlowdown(host, st, "waf_block", this.nowFn());
        return {
          ok: false,
          blocked: true,
          status,
          retryAfterMs: st.blockedUntil - this.nowFn(),
          reason: "block_page",
          text,
          headers: res.headers,
        };
      }

      if (status >= 500) {
        st.consecutiveFailures++;
        st.backedOffUntil = this.nowFn() + backoffMs(st.consecutiveFailures);
        this.tripCircuitIfNeeded(st);
        this.applySlowdown(host, st, "server_down", this.nowFn());
        return {
          ok: false,
          status,
          text,
          reason: "server_down",
          headers: res.headers,
        };
      }

      // Success (or ordinary 4xx — not a failure for breaker purposes).
      st.consecutiveFailures = 0;
      st.blockMs = BLOCK_INITIAL_MS;
      if (res.ok) {
        if (elapsed > SLOW_RESPONSE_MS) {
          // Slow host — same treatment as trouble but the response is usable.
          this.applySlowdown(host, st, "server_down", this.nowFn());
        } else {
          this.applyClean(host, st, kind, this.nowFn());
        }
      }
      return { ok: res.ok, status, text, headers: res.headers };
    } catch (e) {
      st.consecutiveFailures++;
      st.backedOffUntil = this.nowFn() + backoffMs(st.consecutiveFailures);
      this.tripCircuitIfNeeded(st);
      this.applySlowdown(host, st, "server_down", this.nowFn());
      return {
        ok: false,
        reason: e instanceof Error ? e.message : String(e),
        retryAfterMs: st.backedOffUntil - this.nowFn(),
      };
    } finally {
      st.inFlight = Math.max(0, st.inFlight - 1);
    }
  }

  private markBlocked(st: HostState, cause: HostBlockCause): void {
    const now = this.nowFn();
    if (st.firstBlockedAt === null) st.firstBlockedAt = now;
    st.blockedUntil = now + st.blockMs;
    st.blockMs = Math.min(st.blockMs * 2, BLOCK_MAX_MS);
    st.lastCause = cause;
  }

  private tripCircuitIfNeeded(st: HostState): void {
    if (st.consecutiveFailures >= CIRCUIT_THRESHOLD) {
      st.circuitOpenUntil = this.nowFn() + CIRCUIT_OPEN_MS;
      st.consecutiveFailures = 0;
      if (st.firstBlockedAt === null) st.firstBlockedAt = this.nowFn();
    }
  }

  /** Learned poll cadence for this host: 120s → 60s → 30s (API/feed only),
   *  and 12s inside a burst window ONLY once the host proved it tolerates it. */
  effectivePollIntervalMs(
    urlOrHost: string,
    kind: string,
    inBurst: boolean,
    nowMs?: number,
  ): number {
    const now = nowMs ?? this.nowFn();
    const st = this.state(hostKey(urlOrHost));

    // api.github.com release-race cadence: 5s burst / 30s steady while
    // authenticated, 60s floor unauthenticated — always under the 80%
    // rate-limit budget shared across every watched GH endpoint.
    if (hostKey(urlOrHost) === "api.github.com") {
      if (!this.ghToken()) {
        return Math.max(60_000, st.intervalMs);
      }
      if (st.lastCause === "rate_limited" && now < st.holdUntilMs) {
        return st.intervalMs;
      }
      const desired = inBurst ? 5_000 : 30_000;
      const rl = this.githubRateLimit;
      const limit = rl && rl.limit > 0 ? rl.limit : 5000;
      const remaining = rl ? rl.remaining : 5000;
      const resetMs = rl ? rl.resetMs : now + 3_600_000;
      const usableRemaining = Math.max(1, remaining - Math.ceil(limit * 0.2));
      const windowMs = Math.max(60_000, resetMs - now);
      const budgetFloorMs = Math.ceil(
        (Math.max(1, this.activeGithubEndpoints) * windowMs) / usableRemaining,
      );
      return Math.max(desired, Math.min(MAX_HOST_INTERVAL_MS, budgetFloorMs));
    }

    if (inBurst) {
      return st.burstTolerant
        ? BURST_TOLERANT_INTERVAL_MS
        : Math.max(st.intervalMs, API_MIN_INTERVAL_MS);
    }
    return st.intervalMs;
  }

  /** Blocked / circuit-open / backed-off — the host cannot serve right now. */
  isHostCooling(urlOrHost: string, nowMs?: number): boolean {
    const st = this.hosts.get(hostKey(urlOrHost));
    if (!st) return false;
    const now = nowMs ?? this.nowFn();
    return (
      st.blockedUntil > now ||
      st.circuitOpenUntil > now ||
      st.backedOffUntil > now
    );
  }

  /** Hosts that came back to life since the last drain (for alerts). */
  drainRecoveredHosts(): RecoveredHost[] {
    const out = this.recoveredHosts;
    this.recoveredHosts = [];
    return out;
  }

  /** Currently-blocked (or circuit-open) hosts with cause + learned speed —
   *  feeds the >1h alert, the 3h summary, and the admin panel. */
  getBlockedDetails(nowMs?: number): BlockedHostDetail[] {
    const now = nowMs ?? this.nowFn();
    const out: BlockedHostDetail[] = [];
    for (const [host, st] of this.hosts) {
      if (st.blockedUntil > now || st.circuitOpenUntil > now) {
        out.push({
          host,
          cause: st.lastCause,
          blockedSinceMs: st.firstBlockedAt ?? now,
          intervalMs: st.intervalMs,
        });
      }
    }
    return out;
  }

  /** Hosts continuously blocked for longer than `ms` (default 1h). */
  hostsBlockedOver(ms = 3_600_000, nowMs?: number): string[] {
    const now = nowMs ?? this.nowFn();
    const out: string[] = [];
    for (const [host, st] of this.hosts) {
      if (
        st.firstBlockedAt !== null &&
        now - st.firstBlockedAt > ms &&
        st.blockedUntil > now
      ) {
        out.push(host);
      }
    }
    return out;
  }

  getStats(nowMs?: number): {
    blockedHosts: string[];
    circuitOpenHosts: string[];
    backedOffHosts: string[];
  } {
    const now = nowMs ?? this.nowFn();
    const blockedHosts: string[] = [];
    const circuitOpenHosts: string[] = [];
    const backedOffHosts: string[] = [];
    for (const [host, st] of this.hosts) {
      if (st.blockedUntil > now) blockedHosts.push(host);
      if (st.circuitOpenUntil > now) circuitOpenHosts.push(host);
      if (st.backedOffUntil > now) backedOffHosts.push(host);
    }
    return { blockedHosts, circuitOpenHosts, backedOffHosts };
  }
}

/** Shared process-wide guard — every watcher/release fetch flows through it. */
export const defaultHostGuard = new HostGuard();

/**
 * Adapt a HostGuard into a `typeof fetch` callable so legacy call sites
 * (releaseCalendar, fetchPageContent, judgeReadability) can flow through the
 * guard without signature surgery. Blocked/circuit-open hosts return a 503
 * Response — never a network call.
 */
export function guardedFetch(guard: HostGuard): typeof fetch {
  return (async (
    url: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    const r = await guard.fetch(
      typeof url === "string" ? url : url instanceof URL ? url.toString() : url.url,
      init,
    );
    if (!r.ok && (r.blocked || r.skipped)) {
      return new Response(r.text ?? "", { status: r.status ?? 503 });
    }
    return new Response(r.text ?? "", {
      status: r.status ?? 200,
      headers: r.headers,
    });
  }) as typeof fetch;
}
