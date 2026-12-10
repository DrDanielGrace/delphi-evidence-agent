/**
 * Judge readability check — the Delphi judge fetches our cited URLs with
 * plain HTTP (no JS, no cookies). If the source is bot-walled, login-gated,
 * JS-only, or a PDF-adjacent shell the judge can't read, we must capture a
 * Playwright screenshot + pin an exact dated quote into the note instead.
 */
import { readFileSync } from "node:fs";
import { fetchPageContent } from "./playwrightFetch.js";
import { isErrorOrBlockPageText } from "../utils/sanitize.js";

// PDF deep-reader helpers live in pdfExtract.ts (no import cycle with
// playwrightFetch) — re-exported here per the Edge-3 contract.
export {
  MAX_PDF_BYTES,
  extractPdfTextFromBuffer,
  isPdfUrl,
} from "./pdfExtract.js";

const UA = "Mozilla/5.0 (compatible; DelphiJudgeCheck/1.0)";
const TIMEOUT_MS = 12_000;
const MIN_READABLE_CHARS = 250;

const WALLED_HOSTS =
  /(^|\.)(x\.com|twitter\.com|reddit\.com|linkedin\.com|bloomberg\.com|ft\.com|wsj\.com|nytimes\.com)$/i;
const WALL_MARKERS =
  /captcha|cf-browser-verification|attention required! \| cloudflare|enable javascript|please enable cookies|sign in to continue|subscribe to read/i;

export interface JudgeReadability {
  readable: boolean;
  isPdf: boolean;
  needsScreenshot: boolean;
  screenshotPath?: string;
  extractedSnippet?: string;
  reason: string;
  /** Rendered page is an error/block wall — abort the submit entirely. */
  blockedErrorPage?: boolean;
}

/**
 * Pull the concrete, checkable terms out of a note: real numbers, % figures,
 * capitalized entities, and quoted phrases — the judge looks for exactly
 * these on the cited page.
 */
export function extractKeyTerms(note: string): string[] {
  const terms = new Set<string>();
  for (const m of note.matchAll(/\b\d[\d,]*(?:\.\d+)?%?\b/g)) {
    if (m[0].replace(/[,%.]/g, "").length >= 3) terms.add(m[0].replace(/%$/, ""));
  }
  for (const m of note.matchAll(/"([^"]{8,80})"/g)) {
    m[1].split(/\s+/).forEach((w) => {
      if (/^[A-Za-zÀ-ž][\w-]{5,}$/.test(w)) terms.add(w);
    });
  }
  for (const m of note.matchAll(/\b[A-ZÀ-Ž][A-Za-zÀ-ž-]{5,}\b/g)) {
    terms.add(m[0]);
  }
  return [...terms].slice(0, 8);
}

// Navigation/site chrome lines — GitHub menus, cookie banners, generic
// header/footer junk that must never be pinned as a "Direct quote".
const CHROME_LINE_RE =
  /^\s*(skip to content|navigation menu|toggle navigation|sign in|sign up|products|developers|businesses|resources|pricing|search|repository navigation|code|issues|pull requests|actions|projects|security|insights|edit file|raw|blame|history|footer|home|menu|close|accept all cookies|reject all cookies|cookie (settings|policy|preferences)|we use cookies|this site uses cookies|privacy policy|terms of service|all rights reserved)\s*[.:|·»]?$/i;

// Inline footer/nav strings that survive line-level chrome stripping when
// they share a line with real content — stripped before any snippet is
// pinned as a "Direct quote".
const INLINE_CHROME_RE =
  /(?:©\s*20\d{2}\s+[A-Z][\w.-]{2,}(?:\s*,?\s*Inc\.?)?|Footer\s+navigation|Manage\s+cookies|Do\s+not\s+share\s+my\s+personal(?:\s+information)?|Skip\s+to\s+content(?:\s+Navigation\s+Menu)?|Travaux\s+r[ée]cents\s+Vid[ée]os\s+Accueil|Load\s+more|all\s+rights\s+reserved)/giu;

/**
 * Extract a ~240-char judge-verifiable snippet from fetched page text:
 * strip navigation chrome, center on the first keyTerm hit, else take the
 * first meaningful sentence. Returns undefined when nothing meaningful
 * remains — garbage chrome is never appended as a "Direct quote".
 */
export function extractCleanSnippet(
  text: string,
  keyTerms: string[] = [],
): string | undefined {
  const cleaned = text
    .split(/\n+/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !CHROME_LINE_RE.test(l))
    .join(" ")
    .replace(INLINE_CHROME_RE, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length < 40) return undefined;
  const low = cleaned.toLowerCase();
  for (const t of keyTerms) {
    const term = t.trim().toLowerCase();
    if (term.length < 3) continue;
    const i = low.indexOf(term);
    if (i >= 0) {
      const start = Math.max(0, i - 120);
      const s = cleaned.slice(start, start + 240).trim();
      if (s.length >= 40) return s;
    }
  }
  // First meaningful sentence (>= 40 chars); fall back to a long
  // punctuation-free run rather than returning chrome.
  const sentences = cleaned.match(/[^.!?]{40,}[.!?]?/g) ?? [];
  const first = sentences[0]?.trim();
  if (first && first.length >= 40) return first.slice(0, 240);
  return undefined;
}

function stripHtml(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/g, " ")
    .replace(/<style[\s\S]*?<\/style>/g, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export async function verifyJudgeReadability(args: {
  url: string;
  keyTerms: string[];
  artifactsDir: string;
  fetchFn?: typeof fetch;
  screenshotFn?: (
    url: string,
    dir: string,
  ) => Promise<{ text: string; screenshotPath?: string }>;
}): Promise<JudgeReadability> {
  const fetchFn = args.fetchFn ?? fetch;
  const screenshotFn =
    args.screenshotFn ??
    ((url: string, dir: string) =>
      fetchPageContent(url, { captureScreenshot: true, artifactsDir: dir }));

  const capture = async (reason: string): Promise<JudgeReadability> => {
    let screenshotPath: string | undefined;
    let extractedSnippet: string | undefined;
    let blockedErrorPage = false;
    try {
      const page = await screenshotFn(args.url, args.artifactsDir);
      // A Playwright-rendered error/block wall (Access Denied, HTTP 474,
      // Cloudflare interstitial) is NOT a readable page — flag it so the
      // submit is aborted rather than attaching a screenshot of an error.
      if (
        (page.text ?? "").length < 120 ||
        isErrorOrBlockPageText(page.text)
      ) {
        blockedErrorPage = true;
      } else {
        screenshotPath = page.screenshotPath;
        extractedSnippet = extractCleanSnippet(page.text, args.keyTerms);
      }
    } catch {
      /* screenshot unavailable — flag still stands, note keeps its links */
    }
    return {
      readable: false,
      isPdf: false,
      needsScreenshot: true,
      screenshotPath,
      extractedSnippet,
      blockedErrorPage: blockedErrorPage || undefined,
      reason,
    };
  };

  let res: Response;
  let body: string;
  try {
    res = await fetchFn(args.url, {
      headers: { "User-Agent": UA, Accept: "*/*" },
      redirect: "follow",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    body = await res.text();
  } catch {
    return capture("fetch_failed");
  }

  const ct = res.headers.get("content-type") ?? "";
  // Direct PDF: the judge's plain fetch sees the raw PDF bytes fine.
  if (ct.includes("application/pdf") || body.startsWith("%PDF")) {
    return {
      readable: true,
      isPdf: true,
      needsScreenshot: false,
      reason: "direct_pdf_ok",
    };
  }
  if (res.status !== 200) return capture(`http_${res.status}`);

  const host = (() => {
    try {
      return new URL(res.url || args.url).hostname;
    } catch {
      return "";
    }
  })();
  if (WALLED_HOSTS.test(host)) return capture("walled_host");
  if (WALL_MARKERS.test(body)) return capture("bot_or_login_wall");

  const text = stripHtml(body);
  if (text.length < MIN_READABLE_CHARS) return capture("thin_or_js_only");

  // Fewer than half the checkable terms present -> the judge sees a
  // different (generic/redirected) page than the one we cited.
  const terms = args.keyTerms;
  if (terms.length >= 2) {
    const low = text.toLowerCase();
    const hits = terms.filter((t) => low.includes(t.toLowerCase())).length;
    if (hits < terms.length / 2) return capture("key_terms_missing");
  }
  return {
    readable: true,
    isPdf: false,
    needsScreenshot: false,
    reason: "plain_http_ok",
  };
}

export interface SubmitFile {
  name: string;
  blob: Blob;
  essential?: boolean;
}

/**
 * Apply the readability gate to a built submit payload: when the primary
 * source needs a screenshot, pin a dated quote into the note and attach the
 * PNG (essential), never exceeding Delphi's 3-item cap (note + links +
 * files). On any checker error the payload passes through unmodified — the
 * gate must never stall a submit.
 */
export async function applyJudgeReadability(args: {
  url: string | null;
  note: string;
  links: string[];
  files: SubmitFile[];
  artifactsDir: string;
  fetchFn?: typeof fetch;
  screenshotFn?: (
    url: string,
    dir: string,
  ) => Promise<{ text: string; screenshotPath?: string }>;
}): Promise<{ note: string; files: SubmitFile[]; check?: JudgeReadability }> {
  const { url } = args;
  if (!url) return { note: args.note, files: args.files };
  try {
    const check = await verifyJudgeReadability({
      url,
      keyTerms: extractKeyTerms(args.note),
      artifactsDir: args.artifactsDir,
      fetchFn: args.fetchFn,
      screenshotFn: args.screenshotFn,
    });
    if (!check.needsScreenshot) {
      return { note: args.note, files: args.files, check };
    }

    // 1. Exact dated quote pinned into the note (within the 8k limit).
    let note = args.note;
    if (!/"[^"]{12,}"/.test(note) && check.extractedSnippet) {
      const date = new Date().toISOString().slice(0, 10);
      const quote = check.extractedSnippet.slice(0, 260);
      const add = `\nDirect quote (${date}): "${quote}" — Source: ${url}`;
      note = (note + add).slice(0, 8000);
    }

    // 2. Attach the screenshot within the 3-item cap — prefer dropping a
    //    CSV over the screenshot when the primary page is unreadable.
    const files = [...args.files];
    if (check.screenshotPath) {
      const png: SubmitFile = {
        name: check.screenshotPath.split("/").pop() ?? "source.png",
        blob: new Blob([readFileSync(check.screenshotPath)], {
          type: "image/png",
        }),
        essential: true,
      };
      const maxFiles = Math.max(0, 3 - 1 - args.links.length);
      while (files.length >= Math.max(1, maxFiles)) files.shift();
      if (maxFiles >= 1) files.push(png);
    }
    return { note, files, check };
  } catch {
    return { note: args.note, files: args.files };
  }
}

// ---------------------------------------------------------------------------
// Submit-payload sanitizer — raw multi-MB JSON API links and oversized CSVs
// are what cause "truncated" $0 strikes: Delphi's judge reads only the head
// of a link/attachment, so a 400 KB JSON endpoint or a 40 KB CSV gets cut
// before the verified figures ever show. Strip raw-JSON links and compact
// every CSV so the verified rows ALWAYS land inside the judge's read window.
// ---------------------------------------------------------------------------

export const MAX_COMPACT_CSV_BYTES = 3000;
export const MAX_JSON_LINK_BYTES = 8192;

const RAW_JSON_API_HOSTS =
  /^(?:data\.elexon\.co\.uk|api\.bcb\.gov\.br|usdmdataservices\.unl\.edu|aviationweather\.gov|services\.swpc\.noaa\.gov|apidatos\.ree\.es)$/i;

/**
 * True when a URL is (or was fetched as) a large raw JSON API payload — the
 * judge's truncating reader can never see the verified figures inside it.
 * NEVER substituted for a human page — such links are stripped, not swapped.
 */
export function isLargeRawJsonApiUrl(
  url: string | null | undefined,
  opts?: { contentType?: string | null; bodyBytes?: number | null },
): boolean {
  if (
    opts?.contentType &&
    /application\/json/i.test(opts.contentType) &&
    (opts.bodyBytes ?? 0) > MAX_JSON_LINK_BYTES
  ) {
    return true;
  }
  if (!url) return false;
  let p: URL;
  try {
    p = new URL(url);
  } catch {
    return false;
  }
  // Small official JMA forecast JSON (~6.25 KB) — Delphi's basic HTTP
  // fetcher reads it directly, unlike the JS SPA forecast page. Only a
  // genuinely oversized body (>8 KB) is stripped.
  if (
    /^https:\/\/www\.jma\.go\.jp\/bosai\/forecast\/data\/forecast\/\d+\.json$/i.test(
      url,
    ) &&
    (opts?.bodyBytes ?? 0) <= MAX_JSON_LINK_BYTES
  ) {
    return false;
  }
  const pathQuery = `${p.pathname}${p.search}`;
  if (/[?&]format=json(?:&|$)/i.test(p.search)) return true;
  if (/\/api\/v\d+\//i.test(p.pathname)) return true;
  if (/\/w\/api\.php/i.test(p.pathname)) return true;
  if (/\/api\/data\//i.test(p.pathname)) return true;
  if (/\.json(?:$|\?)/i.test(pathQuery)) return true;
  const host = p.hostname.toLowerCase().replace(/^www\./, "");
  // Known raw-JSON API hosts — flag unless the path is a human HTML page.
  if (
    RAW_JSON_API_HOSTS.test(host) &&
    !/\.(?:html?|pdf|php|aspx?|jsp|cfm)$/i.test(p.pathname)
  ) {
    return true;
  }
  return false;
}

/**
 * Header + as many leading data rows as fit strictly under `maxBytes`
 * (UTF-8), ending cleanly on a newline — the verified top rows always sit
 * inside the judge's truncated read window.
 */
export function compactCsvText(
  csv: string,
  maxBytes = MAX_COMPACT_CSV_BYTES,
): string {
  if (Buffer.byteLength(csv, "utf8") <= maxBytes) return csv;
  let out = "";
  for (const line of csv.split("\n")) {
    const next = out + line + "\n";
    if (Buffer.byteLength(next, "utf8") > maxBytes) break;
    out = next;
  }
  return out;
}

/**
 * Sanitize a submit payload: strip raw-JSON API links (recording them in
 * `strippedJsonLinks` — never substituting an unfetched URL), compact every
 * CSV over `maxCsvBytes` to header + leading rows, and synthesize a tiny
 * `verified_summary.csv` when a stripped JSON link left the payload with no
 * attachment at all, so the judge always sees a clean compact artifact.
 */
export async function sanitizeSubmitLinksAndFiles(args: {
  links: string[];
  files: SubmitFile[];
  note?: string | null;
  maxCsvBytes?: number;
}): Promise<{
  links: string[];
  files: SubmitFile[];
  strippedJsonLinks: string[];
}> {
  const maxCsvBytes = args.maxCsvBytes ?? MAX_COMPACT_CSV_BYTES;
  const strippedJsonLinks: string[] = [];
  const links = args.links.filter((u) => {
    if (isLargeRawJsonApiUrl(u)) {
      strippedJsonLinks.push(u);
      return false;
    }
    return true;
  });

  const files: SubmitFile[] = [];
  for (const f of args.files) {
    const isCsv =
      /\.csv$/i.test(f.name) || (f.blob.type ?? "").toLowerCase().includes("csv");
    if (!isCsv) {
      files.push(f);
      continue;
    }
    const text = await f.blob.text();
    if (Buffer.byteLength(text, "utf8") <= maxCsvBytes) {
      files.push(f);
      continue;
    }
    const compact = compactCsvText(text, maxCsvBytes);
    files.push({ ...f, blob: new Blob([compact], { type: "text/csv" }) });
  }

  if (strippedJsonLinks.length > 0 && files.length === 0 && args.note) {
    const esc = (s: string) => `"${s.replace(/"/g, '""').replace(/\n/g, " ")}"`;
    const summary =
      "source_endpoint,verified_summary\n" +
      `${esc(strippedJsonLinks[0]!)},${esc(args.note.slice(0, 500))}\n`;
    files.push({
      name: "verified_summary.csv",
      blob: new Blob([summary], { type: "text/csv" }),
      essential: true,
    });
  }
  return { links, files, strippedJsonLinks };
}
