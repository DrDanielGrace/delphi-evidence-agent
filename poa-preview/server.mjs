/* Local preview server for the PoA Fleet Console.
   http://127.0.0.1:4388 - serves site/, SPA fallback, cached read-only /api proxy. */
import http from "node:http";
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { join, extname, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "site");
const PORT = 4388;
const UPSTREAM = "https://poa.creativegrace.tech";
const MIME = { ".html": "text/html; charset=utf-8", ".css": "text/css", ".js": "text/javascript", ".mjs": "text/javascript", ".svg": "image/svg+xml", ".json": "application/json", ".png": "image/png", ".woff2": "font/woff2", ".ico": "image/x-icon" };

const cache = new Map(); /* path -> { ts, body, etag } */
async function proxy(path, req, res) {
  const c = cache.get(path);
  const inm = req.headers["if-none-match"];
  if (inm && c && c.etag && inm.split(",").map(s => s.trim().replace(/^W\//, "")).includes(c.etag.replace(/^W\//, ""))) {
    res.writeHead(304, { etag: c.etag, "cache-control": "no-cache", "access-control-expose-headers": "ETag" }).end();
    return;
  }
  if (c && Date.now() - c.ts < 10000) {
    const h = { "content-type": "application/json", "x-cache": "hit", "cache-control": "no-cache", "access-control-expose-headers": "ETag" };
    if (c.etag) h.etag = c.etag;
    res.writeHead(200, h).end(c.body);
    return;
  }
  try {
    const up = {};
    if (c && c.etag) up["if-none-match"] = c.etag;
    else if (inm) up["if-none-match"] = inm;
    const r = await fetch(UPSTREAM + path, { signal: AbortSignal.timeout(10000), headers: up });
    if (r.status === 304 && c) {
      c.ts = Date.now();
      res.writeHead(304, { etag: c.etag, "cache-control": "no-cache", "access-control-expose-headers": "ETag" }).end();
      return;
    }
    const body = await r.text();
    const etag = r.headers.get("etag") || '"' + createHash("sha256").update(body).digest("hex").slice(0, 16) + '"';
    if (r.ok) cache.set(path, { ts: Date.now(), body, etag: etag || (c && c.etag) });
    const h = { "content-type": r.headers.get("content-type") || "application/json", "cache-control": "no-cache", "access-control-expose-headers": "ETag" };
    if (etag) h.etag = etag;
    res.writeHead(r.status, h).end(body);
  } catch (e) {
    res.writeHead(502, { "content-type": "application/json" }).end(JSON.stringify({ error: "upstream unavailable", detail: String(e && e.message || e) }));
  }
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, "http://x");
  const p = decodeURIComponent(url.pathname);
  if (p === "/api/stats" || p === "/api/atp-intel") return proxy(p, req, res);
  let fp = join(ROOT, p);
  let ok = false;
  try { ok = statSync(fp).isFile(); } catch (e) {}
  if (!ok) fp = join(ROOT, "index.html"); /* SPA fallback for all UI routes */
  const body = readFileSync(fp);
  res.writeHead(200, { "content-type": MIME[extname(fp)] || "application/octet-stream" }).end(body);
});
server.listen(PORT, "127.0.0.1", () => console.log(`PoA preview on http://127.0.0.1:${PORT}`));
