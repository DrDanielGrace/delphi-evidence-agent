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
