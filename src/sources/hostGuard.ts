/**
 * Per-host HTTP guard for the aggressive engine — polite fetch pacing with
 * exponential backoff, block/captcha detection, and a circuit breaker so a
 * hostile or sick host can never be hammered. ONE shared instance guards
 * every watcher/release fetch; construct a private instance for tests.
 */

export interface HostGuardOpts {
  /** Minimum spacing between request starts to the same host. */
  minSpacingMs?: number;
  /** Concurrent in-flight requests per host. */
  maxConcurrentPerHost?: number;
  /** Hard per-request timeout. */
  timeoutMs?: number;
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

  constructor(
    opts: HostGuardOpts = {},
    fetchFn: typeof fetch = fetch,
    nowFn: () => number = () => Date.now(),
  ) {
    this.minSpacing = opts.minSpacingMs ?? 1000;
    this.maxConcurrent = opts.maxConcurrentPerHost ?? 2;
    this.timeoutMs = opts.timeoutMs ?? 12_000;
    this.fetchFn = fetchFn;
    this.nowFn = nowFn;
  }

  private state(host: string): HostState {
    let st = this.hosts.get(host);
    if (!st) {
      st = {
        inFlight: 0,
        nextAllowedAt: 0,
        backedOffUntil: 0,
        consecutiveFailures: 0,
        circuitOpenUntil: 0,
        blockedUntil: 0,
        blockMs: BLOCK_INITIAL_MS,
        firstBlockedAt: null,
        waiting: [],
      };
      this.hosts.set(host, st);
    }
    return st;
  }

  /** Wait for a rate-spacing + concurrency slot on this host. */
  private async acquireSlot(st: HostState): Promise<void> {
    while (st.inFlight >= this.maxConcurrent) {
      await sleep(10);
    }
    st.inFlight++;
  }

  async fetch(url: string, init: RequestInit = {}): Promise<GuardFetchResult> {
    const host = hostKey(url);
    const st = this.state(host);
    const now = this.nowFn();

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

    // Rate spacing — wait out the min-gap, then take a concurrency slot.
    const gap = st.nextAllowedAt - now;
    if (gap > 0) await sleep(gap);
    await this.acquireSlot(st);
    st.nextAllowedAt = this.nowFn() + this.minSpacing;

    try {
      const res = await this.fetchFn(url, {
        ...init,
        signal: init.signal ?? AbortSignal.timeout(this.timeoutMs),
      });
      const status = res.status;

      // 304 — conditional request hit: cheap success, no body needed.
      if (status === 304) {
        st.consecutiveFailures = 0;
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
        return {
          ok: false,
          status,
          retryAfterMs: wait,
          headers: res.headers,
        };
      }

      if (BLOCK_STATUSES.has(status)) {
        this.markBlocked(st);
        return {
          ok: false,
          blocked: true,
          status,
          retryAfterMs: st.blockedUntil - this.nowFn(),
          reason: `http_${status}`,
          headers: res.headers,
        };
      }

      const text = await res.text().catch(() => "");
      if (res.ok && isBlockPage200(text)) {
        this.markBlocked(st);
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
        return { ok: false, status, text, headers: res.headers };
      }

      // Success (or ordinary 4xx — not a failure for breaker purposes).
      st.consecutiveFailures = 0;
      st.blockMs = BLOCK_INITIAL_MS;
      if (res.ok) st.firstBlockedAt = null;
      return { ok: res.ok, status, text, headers: res.headers };
    } catch (e) {
      st.consecutiveFailures++;
      st.backedOffUntil = this.nowFn() + backoffMs(st.consecutiveFailures);
      this.tripCircuitIfNeeded(st);
      return {
        ok: false,
        reason: e instanceof Error ? e.message : String(e),
        retryAfterMs: st.backedOffUntil - this.nowFn(),
      };
    } finally {
      st.inFlight = Math.max(0, st.inFlight - 1);
    }
  }

  private markBlocked(st: HostState): void {
    const now = this.nowFn();
    if (st.firstBlockedAt === null) st.firstBlockedAt = now;
    st.blockedUntil = now + st.blockMs;
    st.blockMs = Math.min(st.blockMs * 2, BLOCK_MAX_MS);
  }

  private tripCircuitIfNeeded(st: HostState): void {
    if (st.consecutiveFailures >= CIRCUIT_THRESHOLD) {
      st.circuitOpenUntil = this.nowFn() + CIRCUIT_OPEN_MS;
      st.consecutiveFailures = 0;
    }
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
