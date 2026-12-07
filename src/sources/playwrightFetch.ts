import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";

const UA = "cg-research-miner/1.0 (+https://delphi.fyi)";
const MAX_TEXT_CHARS = 40_000;

export interface PageContent {
  url: string;
  finalUrl: string;
  contentType: string;
  text: string;
  rendered: "http" | "playwright";
  screenshotPath?: string;
}

export interface FetchPageOpts {
  artifactsDir?: string;
  captureScreenshot?: boolean;
  timeoutMs?: number;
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
// Browser semaphore — max 1 concurrent Chromium (RAM safety on the VPS).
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

async function playwrightRender(
  url: string,
  opts: FetchPageOpts,
): Promise<PageContent> {
  let chromium;
  try {
    ({ chromium } = await import("playwright"));
  } catch {
    throw new Error("playwright package not importable");
  }
  let browser;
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
  try {
    const page = await browser.newPage({
      viewport: { width: 1280, height: 900 },
      userAgent: UA,
    });
    await page.goto(url, {
      waitUntil: "domcontentloaded",
      timeout: opts.timeoutMs ?? 30_000,
    });
    await page.waitForTimeout(1500);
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
    };
  } finally {
    await browser.close();
  }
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
      const res = await fetch(url, {
        headers: { "User-Agent": UA, Accept: "text/html,application/json,text/plain,*/*" },
        redirect: "follow",
        signal: AbortSignal.timeout(opts.timeoutMs ?? 15_000),
      });
      const ct = res.headers.get("content-type") ?? "";
      if (res.ok && !ct.includes("text/html")) {
        const text = await res.text();
        return {
          url,
          finalUrl: res.url,
          contentType: ct,
          text: text.slice(0, MAX_TEXT_CHARS),
          rendered: "http",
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
