import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Browser } from "playwright";
import {
  MAX_PDF_BYTES,
  extractPdfTextFromBuffer,
  hasPdfHeader,
  isPdfUrl,
} from "./pdfExtract.js";

const UA = "cg-research-miner/1.0 (+https://delphi.fyi)";
const MAX_TEXT_CHARS = 40_000;

/**
 * Pull a post-publication update timestamp out of raw HTML: OpenGraph
 * `article:modified_time` / `og:updated_time` or JSON-LD `dateModified`.
 */
function extractModifiedTime(html: string): string | undefined {
  const og = html.match(
    /<meta[^>]+(?:property|name)=["'](?:article:modified_time|og:updated_time)["'][^>]+content=["']([^"']+)["']/i,
  )?.[1] ?? html.match(
    /<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["'](?:article:modified_time|og:updated_time)["']/i,
  )?.[1];
  if (og && Number.isFinite(Date.parse(og))) return og;
  for (const m of html.matchAll(/"dateModified"\s*:\s*"([^"]+)"/g)) {
    if (Number.isFinite(Date.parse(m[1]!))) return m[1]!;
  }
  return undefined;
}

export interface PageContent {
  url: string;
  finalUrl: string;
  contentType: string;
  text: string;
  rendered: "http" | "playwright";
  screenshotPath?: string;
  /** HTTP status code from fetch/Playwright navigation (200 = ok). */
  httpStatus?: number;
  /** Last-Modified / article:modified_time / JSON-LD dateModified (ISO UTC). */
  updatedAtUtc?: string;
}

export interface FetchPageOpts {
  artifactsDir?: string;
  captureScreenshot?: boolean;
  timeoutMs?: number;
  /** HostGuard-wrapped fetch (rate spacing + block detection). */
  fetchFn?: typeof fetch;
  /** Test-only PDF text extractor override (default: pdftotext/pypdf). */
  extractPdfFn?: (buf: Buffer) => Promise<string>;
}

function isProbablyJsRendered(url: string, html: string): boolean {
  const host = (() => {
    try {
      return new URL(url).hostname;
    } catch {
      return "";
    }
  })();
  if (/^(x|twitter)\.com$|reddit\.com$|facebook\.com$/.test(host)) return true;
  const stripped = html.replace(/<script[\s\S]*?<\/script>/g, "").replace(/<[^>]+>/g, "").trim();
  return stripped.length < 200 && html.includes("<script");
}

// ---------------------------------------------------------------------------
// Browser semaphore — max 1 concurrent Chromium page render (RAM safety on
// the VPS).
// ---------------------------------------------------------------------------
let browserQueue: Promise<void> = Promise.resolve();

async function withBrowserSlot<T>(fn: () => Promise<T>): Promise<T> {
  const prev = browserQueue;
  let release!: () => void;
  browserQueue = new Promise((r) => {
    release = r;
  });
  await prev;
  try {
    return await fn();
  } finally {
    release();
  }
}

// ---------------------------------------------------------------------------
// Warm Chromium singleton — a cold launch costs ~1-3s per page, so ONE
// headless browser is reused across renders. It restarts automatically on
// disconnect/crash and idles out after 2 minutes so VPS RAM stays lean.
// Every render still gets a fresh BrowserContext + Page so cookies/site
// state never leak across URLs.
// ---------------------------------------------------------------------------
const BROWSER_IDLE_MS = 2 * 60 * 1000;
let warmBrowser: Browser | null = null;
let idleTimer: ReturnType<typeof setTimeout> | null = null;

async function launchBrowser(): Promise<Browser> {
  let chromium;
  try {
    ({ chromium } = await import("playwright"));
  } catch {
    throw new Error("playwright package not importable");
  }
  let browser: Browser;
  try {
    browser = await chromium.launch({
      headless: true,
      args: ["--disable-dev-shm-usage"],
    });
  } catch (err) {
    throw new Error(
      `Playwright chromium unavailable (run \`npx playwright install chromium\`): ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
  browser.on("disconnected", () => {
    if (warmBrowser === browser) warmBrowser = null;
  });
  return browser;
}

async function getWarmBrowser(): Promise<Browser> {
  if (idleTimer) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
  if (warmBrowser && warmBrowser.isConnected()) return warmBrowser;
  if (warmBrowser) {
    const dead = warmBrowser;
    warmBrowser = null;
    void dead.close().catch(() => undefined);
  }
  warmBrowser = await launchBrowser();
  return warmBrowser;
}

/** Arm the idle auto-close — called after every render completes. */
function scheduleIdleClose(): void {
  if (idleTimer) clearTimeout(idleTimer);
  const b = warmBrowser;
  idleTimer = setTimeout(() => {
    idleTimer = null;
    if (warmBrowser === b) {
      warmBrowser = null;
      void b?.close().catch(() => undefined);
    }
  }, BROWSER_IDLE_MS);
  // Never let the idle timer keep the process alive on its own.
  idleTimer.unref?.();
}

/** Close the shared browser — called from process shutdown. */
export async function closeWarmBrowser(): Promise<void> {
  if (idleTimer) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
  const b = warmBrowser;
  warmBrowser = null;
  if (b) await b.close().catch(() => undefined);
}

async function renderInContext(
  browser: Browser,
  url: string,
  opts: FetchPageOpts,
): Promise<PageContent> {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    userAgent: UA,
  });
  try {
    const page = await context.newPage();
    const resp = await page.goto(url, {
      waitUntil: "domcontentloaded",
      timeout: opts.timeoutMs ?? 30_000,
    });
    await page.waitForTimeout(500);
    const text = (await page.evaluate("document.body ? document.body.innerText : ''")) as string;
    let screenshotPath: string | undefined;
    if (opts.captureScreenshot && opts.artifactsDir) {
      mkdirSync(resolve(opts.artifactsDir), { recursive: true });
      const safe = url.replace(/[^a-z0-9]+/gi, "_").slice(0, 60);
      screenshotPath = join(opts.artifactsDir, `shot_${safe}.png`);
      await page.screenshot({ path: screenshotPath, fullPage: false });
    }
    return {
      url,
      finalUrl: page.url(),
      contentType: "text/html",
      text: text.slice(0, MAX_TEXT_CHARS),
      rendered: "playwright",
      screenshotPath,
      httpStatus: resp?.status(),
    };
  } finally {
    await context.close().catch(() => undefined);
  }
}

async function playwrightRender(
  url: string,
  opts: FetchPageOpts,
): Promise<PageContent> {
  let lastErr: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    const browser = await getWarmBrowser();
    try {
      const out = await renderInContext(browser, url, opts);
      scheduleIdleClose();
      return out;
    } catch (e) {
      lastErr = e;
      const died =
        warmBrowser !== browser || browser.isConnected() === false;
      if (warmBrowser === browser) {
        warmBrowser = null;
        void browser.close().catch(() => undefined);
      }
      // Only a crashed/disconnected browser earns a retry on a fresh
      // instance — page errors (timeouts, bad URLs) propagate immediately.
      if (!died) throw e;
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

/**
 * Fast HTTP fetch first; falls back to headless Chromium for JS-rendered or
 * blocked pages, and whenever a screenshot is requested.
 */
export async function fetchPageContent(
  url: string,
  opts: FetchPageOpts = {},
): Promise<PageContent> {
  if (!opts.captureScreenshot) {
    try {
      const res = await (opts.fetchFn ?? fetch)(url, {
        headers: { "User-Agent": UA, Accept: "text/html,application/json,text/plain,*/*" },
        redirect: "follow",
        signal: AbortSignal.timeout(opts.timeoutMs ?? 15_000),
      });
      const ct = res.headers.get("content-type") ?? "";
      const lastMod = res.headers.get("last-modified") ?? undefined;
      // Official PDFs carry real evidence — deep-read them with pdftotext,
      // never hand raw binary (or a .pdf URL) to Playwright Chromium.
      if (res.ok && (ct.includes("application/pdf") || isPdfUrl(res.url || url))) {
        const empty = (): PageContent => ({
          url,
          finalUrl: res.url || url,
          contentType: ct || "application/pdf",
          text: "",
          rendered: "http",
          httpStatus: res.status,
          updatedAtUtc: lastMod,
        });
        const cl = Number(res.headers.get("content-length") ?? "0");
        if (Number.isFinite(cl) && cl > MAX_PDF_BYTES) return empty();
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.byteLength > MAX_PDF_BYTES || !hasPdfHeader(buf)) return empty();
        const text = await extractPdfTextFromBuffer(buf, {
          extractPdfFn: opts.extractPdfFn,
        });
        return {
          url,
          finalUrl: res.url || url,
          contentType: "application/pdf",
          text: text.slice(0, MAX_TEXT_CHARS),
          rendered: "http",
          httpStatus: res.status,
          updatedAtUtc: lastMod,
        };
      }
      if (res.ok && !ct.includes("text/html")) {
        const text = await res.text();
        return {
          url,
          finalUrl: res.url,
          contentType: ct,
          text: text.slice(0, MAX_TEXT_CHARS),
          rendered: "http",
          httpStatus: res.status,
          updatedAtUtc: lastMod,
        };
      }
      if (res.ok) {
        const html = await res.text();
        if (!isProbablyJsRendered(url, html)) {
          const text = html
            .replace(/<script[\s\S]*?<\/script>/g, " ")
            .replace(/<style[\s\S]*?<\/style>/g, " ")
            .replace(/<[^>]+>/g, " ")
            .replace(/\s+/g, " ")
            .trim();
          return {
            url,
            finalUrl: res.url,
            contentType: ct,
            text: text.slice(0, MAX_TEXT_CHARS),
            rendered: "http",
            httpStatus: res.status,
            updatedAtUtc: extractModifiedTime(html) ?? lastMod,
          };
        }
        // fall through to playwright
      } else if (res.status === 404) {
        throw new Error(`HTTP 404 for ${url}`);
      }
      // 403/429/5xx or JS-rendered -> playwright
    } catch (err) {
      if (err instanceof Error && err.message.startsWith("HTTP 404")) throw err;
      // network error -> try playwright as last resort
    }
  }

  return withBrowserSlot(() => playwrightRender(url, opts));
}
