import type { CompetitionMarket, OfficialApiResult } from "../../types.js";
import { getJson, round2, writeCsv } from "../apiHelpers.js";
import { defaultHostGuard, type HostGuard } from "../hostGuard.js";

// ---------------------------------------------------------------------------
// Software release recipe — open milestones, release blockers, branches,
// release cadence math, version-specific issue/PR tracking, and the
// Release Race event detector (exact tag/release → sub-second submit).
// Repos are auto-detected STRICTLY from each market's own text — no
// hardcoded repo table exists anywhere in this file.
// ---------------------------------------------------------------------------

export interface ReleaseRepoParams {
  owner: string;
  repo: string;
  version: string | null;
}

// ---------------------------------------------------------------------------
// SemVer 2.0.0 — exact + prerelease-aware parsing and comparison.
// ---------------------------------------------------------------------------

export interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: (number | string)[];
  /** The version WITHOUT any leading tag prefix (e.g. "1.38.0-rc.1"). */
  raw: string;
}

/**
 * Parse a full version token (optional single leading prefix like "v",
 * "go", "bun-v") into a SemVer. Prerelease identifiers are kept verbatim —
 * "rc.1" → ["rc", 1], "rc1" → ["rc1"], so rc.1 ≠ rc.10 ≠ rc.1x.
 */
export function parseSemver(token: string): ParsedSemver | null {
  // Letters-only prefix run — never digits, so "v26.14.0" strips just "v"
  // (a digits-allowed run would backtrack and eat "v2" → wrong major).
  const stripped = token
    .trim()
    .replace(/^[a-z]+(?:-[a-z]+)*-?v?(?=\d)/i, "");
  const m =
    /^(\d+)\.(\d+)(?:\.(\d+))?(?:-([0-9A-Za-z]+(?:\.[0-9A-Za-z]+)*))?$/.exec(
      stripped,
    );
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: m[3] !== undefined ? Number(m[3]) : 0,
    prerelease: m[4]
      ? m[4].split(".").map((s) => (/^\d+$/.test(s) ? Number(s) : s))
      : [],
    raw: stripped,
  };
}

/** SemVer precedence: a final release outranks ANY prerelease of the same
 *  x.y.z (1.38.0-rc.1 < 1.38.0); numeric identifiers < alphanumeric;
 *  shorter prerelease list < longer when prefix-equal. */
export function compareSemver(a: ParsedSemver, b: ParsedSemver): number {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  if (a.patch !== b.patch) return a.patch - b.patch;
  if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0;
  if (a.prerelease.length === 0) return 1;
  if (b.prerelease.length === 0) return -1;
  const n = Math.min(a.prerelease.length, b.prerelease.length);
  for (let i = 0; i < n; i++) {
    const x = a.prerelease[i];
    const y = b.prerelease[i];
    if (x === y) continue;
    const xN = typeof x === "number";
    const yN = typeof y === "number";
    if (xN && yN) return x - y;
    if (xN) return -1;
    if (yN) return 1;
    return String(x) < String(y) ? -1 : 1;
  }
  return a.prerelease.length - b.prerelease.length;
}

/**
 * Exact target match (`orLater` false → compareSemver === 0) or
 * semver-or-later (`orLater` true → compareSemver >= 0). Unparseable
 * tokens never match.
 */
export function versionMatchesTarget(
  candidateToken: string,
  targetVersion: string,
  orLater: boolean,
): boolean {
  const c = parseSemver(candidateToken);
  const t = parseSemver(targetVersion);
  if (!c || !t) return false;
  const cmp = compareSemver(c, t);
  return orLater ? cmp >= 0 : cmp === 0;
}

/**
 * Full version token incl. optional tag prefix and prerelease suffix —
 * "v1.38.0-rc.1", "bun-v1.4.6", "go1.27.5", "v26.14.0". The negative
 * lookahead means "v1.38.0-rc.10" is never truncated to "...-rc.1".
 */
export const FULL_VERSION_TOKEN_RE =
  /\b(?:[a-z]{1,8}-?v?\d+\.\d+(?:\.\d+)?(?:-[0-9A-Za-z]+(?:\.[0-9A-Za-z]+)*)?|v?\d+\.\d+(?:\.\d+)?(?:-[0-9A-Za-z]+(?:\.[0-9A-Za-z]+)*)?)(?![A-Za-z0-9.-])/gi;

const OR_LATER_RE = /\bor\s+(?:later|higher|newer)|>=|≥|at\s+least/i;

// ---------------------------------------------------------------------------
// Release target + repo auto-detection — strictly from market text.
// ---------------------------------------------------------------------------

export interface ReleaseTarget {
  /** Bare semver incl. prerelease, e.g. "1.38.0-rc.1" / "1.4.6" / "1.37.4". */
  version: string;
  /** Token verbatim from the question, e.g. "v1.38.0-rc.1" / "bun-v1.4.6". */
  rawToken: string;
  orLater: boolean;
  /** Tag-family prefix for git/matching-refs, e.g. "v1.38.0-rc" / "v1.37". */
  tagPrefix: string;
  /** The market explicitly asks about a GitHub release. */
  wantsGithubRelease: boolean;
}

export function parseReleaseTarget(m: CompetitionMarket): ReleaseTarget | null {
  const text = `${m.question}\n${m.resolutionCriteria}`;
  let rawToken: string | null = null;
  let parsed: ParsedSemver | null = null;
  for (const hit of text.matchAll(FULL_VERSION_TOKEN_RE)) {
    const p = parseSemver(hit[0]);
    if (p) {
      rawToken = hit[0];
      parsed = p;
      break;
    }
  }
  if (!rawToken || !parsed) return null;
  // Tag-family prefix = token minus its trailing ".<digits>" segment:
  // "v1.38.0-rc.1" → "v1.38.0-rc", "v1.37.4" → "v1.37", "bun-v1.4.6" → "bun-v1.4".
  const tagPrefix = rawToken.replace(/\.\d+$/, "") || rawToken;
  return {
    version: parsed.raw,
    rawToken,
    orLater: OR_LATER_RE.test(text),
    tagPrefix,
    wantsGithubRelease: /github/i.test(text),
  };
}

/** GitHub path segments that are never `<owner>/<repo>` pairs. */
const RESERVED_GH_OWNERS = new Set([
  "orgs",
  "topics",
  "settings",
  "marketplace",
  "features",
  "pricing",
  "login",
  "signup",
  "about",
  "explore",
  "issues",
  "pulls",
  "collections",
  "sponsors",
  "search",
  "notifications",
  "repos",
]);

/**
 * Auto-detect `{ owner, repo }` ONLY from github.com/<owner>/<repo>,
 * api.github.com/repos/<owner>/<repo>, or an explicit "<owner>/<repo>"
 * written alongside "github" in the market text. NO repo table.
 */
export function matchSoftwareRelease(m: CompetitionMarket): ReleaseRepoParams | null {
  const text = `${m.question}\n${m.resolutionCriteria}\n${(m.dataSources ?? []).join("\n")}`;
  let owner: string | null = null;
  let repo: string | null = null;
  const gh =
    /api\.github\.com\/repos\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)/.exec(text) ??
    /github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)/.exec(text);
  if (gh && !RESERVED_GH_OWNERS.has(gh[1].toLowerCase())) {
    owner = gh[1];
    repo = gh[2];
  } else if (/github/i.test(text)) {
    // Standalone "<owner>/<repo>" tokens ONLY — skip anything glued into a
    // URL/path (github.com/orgs/x, docs.github.com/en/a/b, ...).
    for (const ex of text.matchAll(
      /\b([A-Za-z0-9][A-Za-z0-9-]*)\/([A-Za-z0-9][A-Za-z0-9_.-]*)\b/g,
    )) {
      const prev = ex.index > 0 ? text[ex.index - 1] : "";
      if (prev === "/" || prev === "." || prev === ":") continue;
      if (RESERVED_GH_OWNERS.has(ex[1].toLowerCase())) continue;
      owner = ex[1];
      repo = ex[2];
      break;
    }
  }
  if (!owner || !repo) return null;
  const version =
    parseReleaseTarget(m)?.version ??
    /\bv?(\d+\.\d+(?:\.\d+)?)\b/.exec(m.question)?.[1] ??
    null;
  return { owner, repo, version };
}

function median(nums: number[]): number | null {
  if (!nums.length) return null;
  const s = [...nums].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

// ---------------------------------------------------------------------------
// Named official release pages — when a market's question or dataSources
// names a specific release URL/index, verify the target version on THAT
// page directly. A milestone/issue/tag elsewhere never substitutes.
// ---------------------------------------------------------------------------

/** HTTP(S) URLs named in the market's question/criteria/dataSources. */
export function namedReleaseUrls(m: CompetitionMarket): string[] {
  const text = `${m.question}\n${m.resolutionCriteria}\n${(m.dataSources ?? []).join("\n")}`;
  const out: string[] = [];
  const push = (url: string) => {
    try {
      new URL(url);
      if (!out.includes(url)) out.push(url);
    } catch {
      /* ignore unparseable */
    }
  };
  for (const hit of text.matchAll(/https?:\/\/[^\s)"'<>|]+/g)) {
    push(hit[0].replace(/[.,;]+$/, ""));
  }
  // Bare host/path tokens (live questions often drop the scheme); the
  // `\.[a-z]{2,}` TLD requirement excludes decimal versions like "1.27.5/x".
  for (const hit of text.matchAll(
    /\b((?:[a-z0-9-]+\.)+[a-z]{2,}\/[\w.~:/?#[\]@!$&'()*+,;=%-]*)/gi,
  )) {
    push(`https://${hit[1].replace(/[.,;:)\]?]+$/, "")}`);
  }
  return out;
}

const PAGE_DATE_RE =
  /\b20\d{2}-\d{2}-\d{2}(?:T[\d:.]+Z?)?\b|\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+\d{1,2},?\s+20\d{2}\b|\b\d{1,2}\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?,?\s+20\d{2}\b/gi;

/**
 * Scan fetched page text/JSON for the target version (or a qualifying
 * higher one) together with a release date in the same entry/context.
 * Returns the matching version, its date, and the verbatim context line.
 */
export function findVersionOnReleasePage(
  text: string,
  targetVersion: string,
  orLater: boolean,
): { version: string; dateIso: string; entry: string } | null {
  const versionOk = (tok: string): boolean =>
    versionMatchesTarget(tok, targetVersion, orLater);
  // JSON release indexes: object rows carrying version + date fields.
  try {
    const data = JSON.parse(text) as unknown;
    const rows: unknown[] = Array.isArray(data)
      ? data
      : (Object.values(data as Record<string, unknown>).find(Array.isArray) as
          | unknown[]
          | undefined) ?? [];
    for (const row of rows) {
      if (!row || typeof row !== "object") continue;
      const blob = JSON.stringify(row);
      const vTok = [...blob.matchAll(FULL_VERSION_TOKEN_RE)][0]?.[0];
      PAGE_DATE_RE.lastIndex = 0;
      const d = PAGE_DATE_RE.exec(blob)?.[0];
      if (vTok && d && versionOk(vTok) && Number.isFinite(Date.parse(d))) {
        return {
          version: vTok,
          dateIso: new Date(Date.parse(d)).toISOString().slice(0, 10),
          entry: blob.slice(0, 400),
        };
      }
    }
    if (rows.length) return null; // JSON parsed, no qualifying row
  } catch {
    /* not JSON — fall through to text scan */
  }
  // Text/HTML scan: a version token with a date in the surrounding window.
  for (const m of text.matchAll(FULL_VERSION_TOKEN_RE)) {
    if (!versionOk(m[0])) continue;
    const idx = m.index ?? 0;
    const ctx = text.slice(
      Math.max(0, idx - 160),
      Math.min(text.length, idx + m[0].length + 160),
    );
    PAGE_DATE_RE.lastIndex = 0;
    const d = PAGE_DATE_RE.exec(ctx)?.[0];
    if (d && Number.isFinite(Date.parse(d))) {
      return {
        version: m[0],
        dateIso: new Date(Date.parse(d)).toISOString().slice(0, 10),
        entry: ctx.replace(/\s+/g, " ").trim().slice(0, 400),
      };
    }
  }
  return null;
}

/** Fetch a named official release page and check it for the target version. */
async function checkOfficialReleasePage(
  url: string,
  targetVersion: string,
  orLater: boolean,
): Promise<{ version: string; dateIso: string; entry: string } | null> {
  const res = await fetch(url, {
    signal: AbortSignal.timeout(20_000),
    headers: { "user-agent": "delphi-evidence-agent/1.0" },
  }).catch(() => null);
  if (!res?.ok) return null;
  const body = await res.text().catch(() => "");
  if (!body) return null;
  return findVersionOnReleasePage(body.slice(0, 1_500_000), targetVersion, orLater);
}

// ---------------------------------------------------------------------------
// GitHub fetch plumbing — production traffic rides defaultHostGuard
// (auth headers, ETag/304, 80% budget, secondary-limit backoff); when a
// test stubs globalThis.fetch directly the helper bypasses the guard so
// stub timing isn't slowed by real pacing sleeps.
// ---------------------------------------------------------------------------

const REAL_FETCH: typeof fetch | undefined =
  typeof globalThis.fetch === "function" ? globalThis.fetch : undefined;

function fetchIsStubbed(): boolean {
  return (
    typeof globalThis.fetch === "function" && globalThis.fetch !== REAL_FETCH
  );
}

async function githubJson<T>(url: string, guard?: HostGuard): Promise<T> {
  const g = guard ?? (fetchIsStubbed() ? undefined : defaultHostGuard);
  if (g) {
    const r = await g.fetch(url, {}, { kind: "api" });
    if (!r.ok || r.text === undefined) {
      throw new Error(`HTTP ${r.status ?? "?"} for ${url}`);
    }
    return JSON.parse(r.text) as T;
  }
  const tok = process.env.GITHUB_TOKEN;
  return getJson<T>(url, {
    headers: tok ? { Authorization: `Bearer ${tok}` } : {},
  });
}

/** Non-throwing GitHub call through the guard — returns status + parsed
 *  body so 404/draft handling stays explicit in the race detector. */
async function githubFetch(
  url: string,
  guard: HostGuard,
): Promise<{ status: number; json: unknown }> {
  const r = await guard.fetch(url, {}, { kind: "api" });
  let json: unknown = null;
  if (r.text) {
    try {
      json = JSON.parse(r.text);
    } catch {
      json = null;
    }
  }
  return { status: r.status ?? 0, json };
}

// ---------------------------------------------------------------------------
// Release Race — deterministic event detection from watched-source payloads.
// ---------------------------------------------------------------------------

export interface ReleaseRaceEvent {
  kind: "tag_only" | "release_published" | "non_github_release";
  version: string;
  tagName: string;
  /** STRICTLY from the API (tagger/commit date, published_at, feed date) —
   *  NEVER the fetch time. Empty when no trustworthy timestamp exists. */
  eventTimestampUtc: string;
  sourceUrl: string;
  verbatimQuote: string;
  repo?: { owner: string; repo: string };
  withinDeadline: boolean;
  afterListed: boolean;
}

/** UTC window check: event strictly after listing, at/before market close,
 *  evaluated before the evidence cutoff. */
export function evaluateReleaseTimestamp(
  eventTsUtc: string,
  market: CompetitionMarket,
  nowMs: number = Date.now(),
): {
  valid: boolean;
  afterListed: boolean;
  withinDeadline: boolean;
  beforeCutoff: boolean;
} {
  const ts = Date.parse(eventTsUtc);
  const listedMs = Date.parse(market.listedAt);
  const closesMs = Date.parse(market.closesAt);
  const cutoffMs = Date.parse(market.evidenceCutoffAt);
  const afterListed =
    Number.isFinite(ts) && (!Number.isFinite(listedMs) || ts > listedMs);
  const withinDeadline =
    Number.isFinite(ts) && (!Number.isFinite(closesMs) || ts <= closesMs);
  const beforeCutoff = !Number.isFinite(cutoffMs) || nowMs < cutoffMs;
  return {
    valid:
      Number.isFinite(ts) && afterListed && withinDeadline && beforeCutoff,
    afterListed,
    withinDeadline,
    beforeCutoff,
  };
}

/**
 * Resolve the real UTC timestamp of a git ref — annotated tags carry
 * tagger.date (fall back to the tagged commit's committer/author date),
 * lightweight tags point straight at a commit. Returns null when no
 * trustworthy API timestamp exists — NEVER falls back to fetch time.
 */
export async function resolveGithubTagTimestamp(
  ref: { ref: string; object: { sha: string; type: string; url: string } },
  owner: string,
  repo: string,
  guard: HostGuard,
): Promise<string | null> {
  const iso = (d?: string | null): string | null => {
    const ms = Date.parse(d ?? "");
    return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
  };
  try {
    if (ref.object?.type === "tag") {
      const t = await githubFetch(ref.object.url, guard);
      const tagObj = t.json as
        | { tagger?: { date?: string }; object?: { sha?: string } }
        | null;
      const tagged = iso(tagObj?.tagger?.date);
      if (tagged) return tagged;
      const objSha = tagObj?.object?.sha;
      if (objSha) {
        const c = await githubFetch(
          `https://api.github.com/repos/${owner}/${repo}/commits/${objSha}`,
          guard,
        );
        const commit = c.json as
          | { commit?: { committer?: { date?: string }; author?: { date?: string } } }
          | null;
        return (
          iso(commit?.commit?.committer?.date) ??
          iso(commit?.commit?.author?.date)
        );
      }
      return null;
    }
    if (ref.object?.type === "commit" && ref.object.sha) {
      const c = await githubFetch(
        `https://api.github.com/repos/${owner}/${repo}/commits/${ref.object.sha}`,
        guard,
      );
      const commit = c.json as
        | { commit?: { committer?: { date?: string }; author?: { date?: string } } }
        | null;
      return (
        iso(commit?.commit?.committer?.date) ??
        iso(commit?.commit?.author?.date)
      );
    }
  } catch {
    return null;
  }
  return null;
}

interface GhRef {
  ref: string;
  object: { sha: string; type: string; url: string };
}

interface GhRelease {
  tag_name?: string;
  draft?: boolean;
  published_at?: string | null;
  html_url?: string;
  name?: string;
}

function isoUtc(d?: string | null): string | null {
  const ms = Date.parse(d ?? "");
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/**
 * Detect a deterministic release event inside a watched-source payload:
 *  1. api.github.com .../git/matching-refs/tags/* JSON — tag pushed
 *     (tag_only unless a published non-draft release already exists).
 *  2. api.github.com .../releases JSON — non-draft release published.
 *  3. github.com .../releases.atom XML — release published.
 *  4. non-GitHub release indexes/pages (nodejs.org, go.dev, ...).
 * Every event timestamp comes from the API/feed — never fetch time.
 */
export async function detectReleaseEventFromPayload(opts: {
  market: CompetitionMarket;
  url: string;
  rawText: string;
  guard: HostGuard;
  knownPublishedReleaseTags?: Set<string>;
  nowMs?: number;
}): Promise<ReleaseRaceEvent | null> {
  const { market, url, rawText, guard } = opts;
  const nowMs = opts.nowMs ?? Date.now();
  const target = parseReleaseTarget(market);
  if (!target) return null;
  const sr = matchSoftwareRelease(market);
  const stamp = (
    ev: Omit<ReleaseRaceEvent, "withinDeadline" | "afterListed">,
  ): ReleaseRaceEvent => {
    const e = evaluateReleaseTimestamp(ev.eventTimestampUtc, market, nowMs);
    return {
      ...ev,
      withinDeadline: e.withinDeadline && e.beforeCutoff,
      afterListed: e.afterListed,
    };
  };

  let parsed: unknown = null;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    /* not JSON */
  }

  // --- 1. git/matching-refs tag list --------------------------------------
  if (
    /\/git\/matching-refs\//.test(url) ||
    (Array.isArray(parsed) &&
      parsed.some(
        (r) =>
          r &&
          typeof r === "object" &&
          typeof (r as { ref?: unknown }).ref === "string" &&
          String((r as { ref: string }).ref).startsWith("refs/tags/"),
      ))
  ) {
    if (!Array.isArray(parsed) || !sr) return null;
    const refs = (parsed as GhRef[]).filter(
      (r) => typeof r?.ref === "string" && r.ref.startsWith("refs/tags/"),
    );
    // Best (highest-version) matching tag wins.
    const match = refs
      .map((r) => ({ r, tag: r.ref.split("/").pop()! }))
      .filter(({ tag }) =>
        versionMatchesTarget(tag, target.version, target.orLater),
      )
      .sort((a, b) => {
        const pa = parseSemver(a.tag);
        const pb = parseSemver(b.tag);
        return pa && pb ? compareSemver(pb, pa) : 0;
      })[0];
    if (!match) return null;
    const tagName = match.tag;
    const version = parseSemver(tagName)?.raw ?? target.version;

    // Published non-draft GitHub release for this exact tag?
    let release: GhRelease | null = null;
    const known = opts.knownPublishedReleaseTags;
    if (!known || known.has(tagName)) {
      const probe = await githubFetch(
        `https://api.github.com/repos/${sr.owner}/${sr.repo}/releases/tags/${encodeURIComponent(tagName)}`,
        guard,
      ).catch(() => ({ status: 0, json: null as unknown }));
      if (probe.status === 200 && probe.json) release = probe.json as GhRelease;
    }
    if (release && release.draft !== true) {
      const published = isoUtc(release.published_at);
      if (published) {
        return stamp({
          kind: "release_published",
          version,
          tagName,
          eventTimestampUtc: published,
          sourceUrl:
            release.html_url ??
            `https://github.com/${sr.owner}/${sr.repo}/releases/tag/${tagName}`,
          verbatimQuote: `GitHub release ${tagName} published_at=${published}`,
          repo: { owner: sr.owner, repo: sr.repo },
        });
      }
    }
    // Tag exists; GitHub release not yet published (404 or draft:true).
    const tsUtc = await resolveGithubTagTimestamp(match.r, sr.owner, sr.repo, guard);
    if (!tsUtc) return null; // no trustworthy API timestamp — never fabricate
    return stamp({
      kind: "tag_only",
      version,
      tagName,
      eventTimestampUtc: tsUtc,
      sourceUrl: `https://github.com/${sr.owner}/${sr.repo}/releases/tag/${tagName}`,
      verbatimQuote: `git tag ${tagName} pushed at ${tsUtc}`,
      repo: { owner: sr.owner, repo: sr.repo },
    });
  }

  // --- 2. api.github.com .../releases JSON array ---------------------------
  if (Array.isArray(parsed) && /\/releases\b/.test(url)) {
    const releases = (parsed as GhRelease[]).filter(
      (r) =>
        r &&
        r.draft !== true &&
        typeof r.tag_name === "string" &&
        versionMatchesTarget(r.tag_name, target.version, target.orLater),
    );
    for (const r of releases) {
      const published = isoUtc(r.published_at);
      if (!published) continue;
      return stamp({
        kind: "release_published",
        version: parseSemver(r.tag_name!)?.raw ?? target.version,
        tagName: r.tag_name!,
        eventTimestampUtc: published,
        sourceUrl:
          r.html_url ??
          (sr
            ? `https://github.com/${sr.owner}/${sr.repo}/releases/tag/${r.tag_name}`
            : url),
        verbatimQuote: `GitHub release ${r.tag_name} published_at=${published}`,
        repo: sr ? { owner: sr.owner, repo: sr.repo } : undefined,
      });
    }
    return null;
  }

  // --- 3. releases.atom -----------------------------------------------------
  if (/\.atom\b/i.test(url) || /<feed[\s>]|<entry[\s>]/.test(rawText.slice(0, 4000))) {
    for (const block of rawText.matchAll(/<entry>([\s\S]*?)<\/entry>/g)) {
      const b = block[1];
      const title = /<title>([^<]+)<\/title>/.exec(b)?.[1]?.trim() ?? "";
      const link =
        /<link[^>]+href="([^"]*\/releases\/tag\/[^"]+)"/.exec(b)?.[1] ?? "";
      const tag =
        /\/releases\/tag\/([^/"<>\s]+)/.exec(link)?.[1] ?? title;
      if (!versionMatchesTarget(tag, target.version, target.orLater)) continue;
      const updated = isoUtc(
        /<updated>([^<]+)<\/updated>/.exec(b)?.[1]?.trim(),
      );
      if (!updated) continue;
      return stamp({
        kind: "release_published",
        version: parseSemver(tag)?.raw ?? target.version,
        tagName: tag,
        eventTimestampUtc: updated,
        sourceUrl: link || url,
        verbatimQuote: `releases.atom entry "${title || tag}" updated ${updated}`,
        repo: sr ? { owner: sr.owner, repo: sr.repo } : undefined,
      });
    }
    return null;
  }

  // --- 4. non-GitHub release feeds/pages ------------------------------------
  const hit = findVersionOnReleasePage(rawText, target.version, target.orLater);
  if (!hit) return null;
  const dateMs = Date.parse(hit.dateIso);
  if (!Number.isFinite(dateMs)) return null;
  return stamp({
    kind: "non_github_release",
    version: parseSemver(hit.version)?.raw ?? target.version,
    tagName: hit.version,
    eventTimestampUtc: new Date(dateMs).toISOString(),
    sourceUrl: url,
    verbatimQuote: hit.entry,
  });
}

/**
 * Leading signals — merged release/changelog PRs mentioning the target
 * version or a release/changelog cut. These are context (they fire the
 * normal enqueue path), not deterministic release events.
 */
export function extractLeadingReleaseSignals(
  pullsJson: string,
  targetVersion: string,
): { number: number; title: string; mergedAt: string; htmlUrl: string }[] {
  let pulls: unknown;
  try {
    pulls = JSON.parse(pullsJson);
  } catch {
    return [];
  }
  if (!Array.isArray(pulls)) return [];
  return (pulls as {
    number?: number;
    title?: string;
    merged_at?: string | null;
    html_url?: string;
  }[])
    .filter(
      (p) =>
        p &&
        p.merged_at &&
        typeof p.title === "string" &&
        (p.title.includes(targetVersion) ||
          /release|changelog|tag|cut|bump/i.test(p.title)),
    )
    .map((p) => ({
      number: Number(p.number ?? 0),
      title: p.title!,
      mergedAt: String(p.merged_at),
      htmlUrl: String(p.html_url ?? ""),
    }));
}

/**
 * Step 6 — late-event skip: when the judgment pot already dropped after
 * the event timestamp, someone else beat us — skip unless this event is a
 * genuinely distinct new fact (release_published after an earlier tag_only).
 */
export function shouldSkipLateReleaseEvent(opts: {
  potTotalUsd: number;
  potRemainingUsd: number;
  potBeforeEventUsd?: number | null;
  hasDistinctNewFact: boolean;
}): boolean {
  if (opts.hasDistinctNewFact) return false;
  if (
    opts.potBeforeEventUsd != null &&
    opts.potBeforeEventUsd - opts.potRemainingUsd >= 0.5
  ) {
    return true;
  }
  if (
    opts.potBeforeEventUsd == null &&
    opts.potTotalUsd > 0 &&
    opts.potTotalUsd - opts.potRemainingUsd >= 2.0
  ) {
    return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Official-API fetcher (release pipeline context — unchanged contract).
// ---------------------------------------------------------------------------

export async function fetchSoftwareRelease(
  m: CompetitionMarket,
  p: ReleaseRepoParams,
  dir: string,
): Promise<OfficialApiResult[]> {
  const base = `https://api.github.com/repos/${p.owner}/${p.repo}`;
  const [milestones, releases, blockers, branches, versionIssues] = await Promise.all([
    githubJson<{ title: string; due_on: string | null; open_issues: number; closed_issues: number; number: number }[]>(
      `${base}/milestones?state=open&per_page=10`,
    ).catch(() => []),
    githubJson<{ tag_name: string; published_at: string; name: string; draft?: boolean }[]>(
      `${base}/releases?per_page=15`,
    ).catch(() => []),
    githubJson<{ number: number; title: string; created_at: string; updated_at?: string }[]>(
      `${base}/issues?state=open&labels=release-blocker&per_page=30`,
    ).catch(() => []),
    githubJson<{ name: string }[]>(`${base}/branches?per_page=100`)
      .then((bs) => bs.filter((b) => /release|rel-|rel_/i.test(b.name)).map((b) => b.name))
      .catch(() => [] as string[]),
    p.version
      ? githubJson<{ items?: { number: number; title: string; state: string; pull_request?: unknown; updated_at?: string; created_at?: string }[] }>(
          `https://api.github.com/search/issues?q=repo:${p.owner}/${p.repo}+${encodeURIComponent(p.version)}+is:open&per_page=10`,
        )
          .then((r) => (r.items ?? []).sort(
            (a, b) =>
              Date.parse(b.updated_at ?? b.created_at ?? "") -
              Date.parse(a.updated_at ?? a.created_at ?? ""),
          ))
          .catch(() => [] as { number: number; title: string; state: string; pull_request?: unknown; updated_at?: string; created_at?: string }[])
      : Promise.resolve([] as { number: number; title: string; state: string; pull_request?: unknown; updated_at?: string; created_at?: string }[]),
  ]);

  // --- release cadence -------------------------------------------------------
  // Some repos publish only git tags, never GitHub Releases. Fall back to
  // the target version family via git/matching-refs + commit dates (bounded
  // to 12 lookups) — /tags paginates oldest-first and is useless here.
  // Tag prefixes are derived from the market's own rawToken plus common
  // conventions (v<ver>, <ver>, <repo>-v<ver>, <repo><ver>) — never a
  // hardcoded repo→prefix table.
  let tagDates: { tag: string; at: number }[] = [];
  let targetTagExists: boolean | null = null;
  let targetTagAt: number | null = null;
  let targetTagName: string | null = null;
  const relTarget = parseReleaseTarget(m);
  if (releases.length && p.version) {
    // Repos with GitHub Releases: exact-semver check on the release list
    // ("v1.37.4", "bun-v1.4.6", "v1.38.0-rc.1" — never rc.10/rc.1x).
    const hit = releases.find(
      (r) =>
        r.draft !== true &&
        versionMatchesTarget(r.tag_name, p.version!, false),
    );
    targetTagExists = hit !== undefined;
    targetTagAt = hit ? Date.parse(hit.published_at) : null;
    targetTagName = hit?.tag_name ?? null;
  }
  if (!releases.length && p.version) {
    const mm = /^(\d+)\.(\d+)/.exec(p.version);
    if (mm) {
      const prefixes = [
        ...new Set(
          [
            relTarget?.tagPrefix,
            `v${mm[1]}.${mm[2]}`,
            `${mm[1]}.${mm[2]}`,
            `${p.repo}-v${mm[1]}.${mm[2]}`,
            `${p.repo}${mm[1]}.${mm[2]}`,
          ].filter((x): x is string => !!x),
        ),
      ];
      let refs: { ref: string; object: { sha: string; type?: string; url?: string } }[] = [];
      for (const px of prefixes) {
        refs = await githubJson<
          { ref: string; object: { sha: string; type?: string; url?: string } }[]
        >(`${base}/git/matching-refs/tags/${px}`).catch(
          () => [] as { ref: string; object: { sha: string; type?: string; url?: string } }[],
        );
        if (refs.length) break;
      }
      const names = refs.map((r) => r.ref.split("/").pop()!);
      targetTagName =
        names.find(
          (n) =>
            versionMatchesTarget(n, p.version!, false) ||
            n === relTarget?.rawToken,
        ) ?? null;
      targetTagExists = targetTagName !== null;
      const stable = refs.filter((r) =>
        /\d+\.\d+\.\d+$/.test(r.ref.split("/").pop() ?? ""),
      );
      tagDates = (
        await Promise.all(
          stable.slice(0, 12).map((r) =>
            githubJson<{ commit: { committer: { date: string } } }>(
              `${base}/commits/${r.object.sha}`,
            )
              .then((c) => ({
                tag: r.ref.split("/").pop()!,
                at: Date.parse(c.commit.committer.date),
              }))
              .catch(() => null),
          ),
        )
      ).filter((d): d is { tag: string; at: number } => d !== null && Number.isFinite(d.at));
      targetTagAt =
        tagDates.find((d) => d.tag === targetTagName)?.at ?? null;
    }
  }
  const dates = (
    releases.length
      ? releases.map((r) => ({ tag: r.tag_name, at: Date.parse(r.published_at) }))
      : tagDates
  )
    .filter((r) => Number.isFinite(r.at))
    .sort((a, b) => a.at - b.at);
  const gaps: number[] = [];
  for (let i = 1; i < dates.length; i++) {
    gaps.push((dates[i].at - dates[i - 1].at) / 86_400_000);
  }
  const meanGap = gaps.length ? gaps.reduce((a, b) => a + b, 0) / gaps.length : null;
  const medGap = median(gaps);
  const minGap = gaps.length ? Math.min(...gaps) : null;
  const lastReleaseAt = dates.length ? dates[dates.length - 1].at : null;
  const daysSinceLast = lastReleaseAt !== null ? (Date.now() - lastReleaseAt) / 86_400_000 : null;

  // Deadline comes strictly from the market's own close/cutoff timestamps —
  // question text can carry past window-start dates that produce bogus
  // negative "until market deadline" values.
  const deadlineMs = Number.isFinite(Date.parse(m.closesAt))
    ? Date.parse(m.closesAt)
    : Date.parse(m.evidenceCutoffAt);
  const deadline = Number.isFinite(deadlineMs) ? new Date(deadlineMs) : null;
  const daysToDeadline = deadline
    ? (deadlineMs - Date.now()) / 86_400_000
    : null;

  // Release-index CSV — driven by whatever index.json the market itself
  // names (nodejs.org/dist/index.json, …), never a repo-name check.
  let nodeRows: (string | number)[][] = [];
  const indexUrl = namedReleaseUrls(m).find((u) =>
    /\/index\.json$/i.test(u),
  );
  if (indexUrl) {
    const dist = await getJson<{ version: string; date: string; lts: string | false }[]>(
      indexUrl,
    ).catch(() => []);
    nodeRows = dist.slice(0, 12).map((d) => [d.version, d.date, String(d.lts)]);
  }

  // Expected release timestamp — a milestone due_on matching the target
  // version wins; else cadence estimate (last release + median gap).
  const expectedReleaseUtc =
    (milestones.find(
      (ms) => ms.due_on && p.version && ms.title.includes(p.version),
    )?.due_on ??
      milestones.find((ms) => ms.due_on && /release|v?\d+\.\d+/i.test(ms.title))
        ?.due_on) ??
    (lastReleaseAt !== null && medGap !== null
      ? new Date(lastReleaseAt + medGap * 86_400_000).toISOString()
      : undefined);

  const msSummary = milestones
    .map(
      (ms) =>
        `milestone "${ms.title}" due ${ms.due_on ?? "n/a"} open=${ms.open_issues} closed=${ms.closed_issues} https://github.com/${p.owner}/${p.repo}/milestone/${ms.number}`,
    )
    .join("; ");
  const versionSummary =
    p.version !== null
      ? ` ${versionIssues.length} open issue(s)/PR(s) mention ${p.version}: ` +
        (versionIssues
          .slice(0, 5)
          .map(
            (i) =>
              `#${i.number} ${i.title} https://github.com/${p.owner}/${p.repo}/${i.pull_request ? "pull" : "issues"}/${i.number}`,
          )
          .join("; ") || "none")
      : "";

  // Cite the exact PR/issue/milestone/release URL — never the bare repo root,
  // so the fact check sees a dated primary event rather than a generic page.
  const top = versionIssues[0] as
    | { number: number; pull_request?: unknown; updated_at?: string; created_at?: string }
    | undefined;
  // A milestone URL is only citable when its title names the target
  // version — milestone[0] can be an unrelated roadmap entry, and citing it
  // for a release/tag claim is a link-to-fact mismatch.
  const matchingMilestone = p.version
    ? milestones.find((ms) => ms.title.includes(p.version!))
    : undefined;
  const deepSourceUrl =
    targetTagExists === true && targetTagName
      ? `https://github.com/${p.owner}/${p.repo}/releases/tag/${targetTagName}`
      : top
        ? `https://github.com/${p.owner}/${p.repo}/${top.pull_request ? "pull" : "issues"}/${top.number}`
        : matchingMilestone
          ? `https://github.com/${p.owner}/${p.repo}/milestone/${matchingMilestone.number}`
          : dates.length > 0
            ? `https://github.com/${p.owner}/${p.repo}/releases/tag/${dates.at(-1)!.tag}`
            : `https://github.com/${p.owner}/${p.repo}/releases`;
  const deepUpdatedAt = top?.updated_at ?? top?.created_at;

  // --- CSV: pipeline summary rows 1-10, then newest releases first ----------
  const summaryRows: (string | number | null)[][] = [
    ["pipeline_summary", "last_release", dates.at(-1)?.tag ?? "", lastReleaseAt ? new Date(lastReleaseAt).toISOString() : "", `days_since_last=${daysSinceLast !== null ? round2(daysSinceLast) : "?"}`],
    ["pipeline_summary", "cadence_days", `mean=${meanGap !== null ? round2(meanGap) : "?"}`, `median=${medGap !== null ? round2(medGap) : "?"}`, `min=${minGap !== null ? round2(minGap) : "?"}`],
    ["pipeline_summary", "deadline", deadline?.toISOString() ?? "", `days_remaining=${daysToDeadline !== null ? round2(daysToDeadline) : "?"}`, `open_blockers=${blockers.length}`],
    ...(targetTagExists !== null
      ? [
          [
            "pipeline_summary",
            "target_version_tag",
            p.version ?? "",
            targetTagExists
              ? releases.length
                ? "TAG EXISTS"
                : "tag exists; GitHub release not yet published"
              : "tag not yet created",
            targetTagExists ? "release tagged upstream" : "release not yet tagged",
          ] as (string | number | null)[],
        ]
      : []),
    ["pipeline_summary", "release_branches", branches.slice(0, 5).join("|"), "", `${branches.length} release branches`],
    ...versionIssues.slice(0, 6).map(
      (i): (string | number | null)[] => ["version_issue", `#${i.number}`, i.state, "", i.title],
    ),
    ...milestones.slice(0, 4).map(
      (ms): (string | number | null)[] => ["milestone", ms.title, `open=${ms.open_issues}`, `closed=${ms.closed_issues}`, `due=${ms.due_on ?? "n/a"}`],
    ),
  ];
  const releaseRows = [...dates].reverse().map((d, i, arr): (string | number | null)[] => {
    const prev = arr[i + 1];
    return [
      "release",
      d.tag,
      new Date(d.at).toISOString(),
      prev ? round2((d.at - prev.at) / 86_400_000) : "",
      "",
    ];
  });
  const csvPath = writeCsv(
    dir,
    `github_${p.owner}_${p.repo}_releases`,
    ["row_type", "item", "value_or_date", "aux", "note"],
    [...summaryRows, ...releaseRows],
  );
  if (versionIssues.length && p.version) {
    writeCsv(
      dir,
      `github_${p.owner}_${p.repo}_${p.version}_issues`,
      ["number", "state", "title"],
      versionIssues.map((i) => [i.number, i.state, i.title]),
    );
  }
  if (nodeRows.length) {
    writeCsv(dir, "nodejs_dist_index", ["version", "date", "lts"], nodeRows);
  }

  // Named official release page — when the market names a specific release
  // URL/index, verify the target version on THAT page directly. A hit
  // produces the exact page URL + verbatim entry + the real release date;
  // a miss (page fetched, version absent) means contextOnly for good —
  // milestone/issue/tag activity can never substitute for the release feed.
  const orLater =
    /\bor\s+(?:later|higher|newer)|>=|≥|at\s+least/i.test(
      `${m.question} ${m.resolutionCriteria}`,
    );
  const namedUrls = p.version ? namedReleaseUrls(m) : [];
  let officialHit:
    | { url: string; version: string; dateIso: string; entry: string }
    | null = null;
  if (p.version && namedUrls.length) {
    for (const u of namedUrls.slice(0, 2)) {
      const hit = await checkOfficialReleasePage(u, p.version, orLater).catch(
        () => null,
      );
      if (hit) {
        officialHit = { url: u, ...hit };
        break;
      }
    }
  }
  const namedPageChecked = namedUrls.length > 0;
  const officialNotFound = namedPageChecked && officialHit === null;

  // Fresh-change gate: the pipeline state is only a submittable EVENT when
  // the target version appeared on the official page/tag after the market
  // opened, or a blocker/version item changed within the last 30 minutes.
  // Otherwise it's static "no release yet + cadence math" context —
  // never auto-injected.
  const FRESH_MS = 30 * 60 * 1000;
  const nowMs = Date.now();
  const listedMs = Date.parse(m.listedAt);
  const officialHitAt = officialHit ? Date.parse(officialHit.dateIso) : null;
  const hasFreshChange =
    (officialHit !== null &&
      (officialHitAt === null ||
        !Number.isFinite(listedMs) ||
        officialHitAt > listedMs)) ||
    (targetTagExists === true &&
      (targetTagAt === null ||
        !Number.isFinite(listedMs) ||
        targetTagAt > listedMs));

  return [
    {
      fetcher: "software-release-pipeline",
      title: `${p.owner}/${p.repo} release pipeline state`,
      summary:
        (officialHit
          ? `Official release page ${officialHit.url} lists ${officialHit.version} released ${officialHit.dateIso}: "${officialHit.entry}" `
          : officialNotFound
            ? `Target version ${p.version} NOT listed on the named official release page(s) ${namedUrls.slice(0, 2).join(", ")} as of fetch — absence only, not proof. `
            : "") +
        `${dates.length} recent ${releases.length ? "releases" : "release tags"}; cadence mean=${meanGap !== null ? round2(meanGap) : "?"}, median=${medGap !== null ? round2(medGap) : "?"}, min=${minGap !== null ? round2(minGap) : "?"} days. ` +
        `Last release ${dates.at(-1)?.tag ?? "n/a"} ${daysSinceLast !== null ? `${round2(daysSinceLast)}d ago` : ""}` +
        (targetTagExists !== null
          ? `; target version ${p.version} tag ${
              targetTagExists
                ? releases.length
                  ? "ALREADY EXISTS"
                  : "exists; GitHub release not yet published"
                : "not yet created"
            }`
          : "") +
        (daysToDeadline !== null ? `; ${round2(daysToDeadline)}d until market deadline` : "") +
        `. ${blockers.length} open release-blocker(s); ${branches.length} release branch(es) (${branches.slice(0, 3).join(", ") || "none"}). ` +
        `${msSummary || "No open milestones."}` +
        versionSummary,
      sourceUrl: officialHit?.url ?? deepSourceUrl,
      publisher: "GitHub API",
      retrievedAtUtc: new Date().toISOString(),
      sourceUpdatedAtUtc: officialHit
        ? new Date(Date.parse(officialHit.dateIso)).toISOString()
        : targetTagExists === true
          ? targetTagAt !== null
            ? new Date(targetTagAt).toISOString()
            : undefined
          : (deepUpdatedAt ??
            (lastReleaseAt !== null
              ? new Date(lastReleaseAt).toISOString()
              : undefined)),
      expectedReleaseUtc,
      contextOnly: officialNotFound ? true : !hasFreshChange || undefined,
      csvPath,
      mathSummary:
        `cadence mean=${meanGap !== null ? round2(meanGap) : "n/a"}, median=${medGap ?? "n/a"}, min=${minGap !== null ? round2(minGap) : "n/a"}d` +
        `; days_since_last=${daysSinceLast !== null ? round2(daysSinceLast) : "n/a"}; days_to_deadline=${daysToDeadline !== null ? round2(daysToDeadline) : "n/a"}; blockers=${blockers.length}` +
        (p.version ? `; open items mentioning ${p.version}: ${versionIssues.length}` : ""),
    },
  ];
}
