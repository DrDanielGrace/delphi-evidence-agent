/**
 * Web auth for the private Delphi dashboard — single-user password auth
 * (bcrypt), signed HttpOnly session cookies, and a SQLite-persisted
 * per-IP login lockout (5 wrong attempts -> 15 minutes).
 */
import bcrypt from "bcryptjs";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { DelphiDb } from "../db/sqlite.js";

export const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
export const LOGIN_MAX_FAILURES = 5;
export const LOGIN_LOCKOUT_MS = 15 * 60 * 1000; // 15 minutes

function safeEqualHex(a: string, b: string): boolean {
  const ba = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

// ---------------------------------------------------------------------------
// Password verification — fail closed when no hash is configured.
// ---------------------------------------------------------------------------

export async function verifyPassword(
  password: string,
  hash: string | undefined,
): Promise<boolean> {
  if (
    !hash ||
    !(hash.startsWith("$2a$") || hash.startsWith("$2b$") || hash.startsWith("$2y$"))
  ) {
    return false;
  }
  try {
    return await bcrypt.compare(password, hash);
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Signed session cookie: cg_session = "admin.<expMs>.<hmacSha256>"
// ---------------------------------------------------------------------------

function sessionSecret(hash?: string, botToken?: string): string {
  return (
    process.env.CG_UI_SESSION_SECRET ??
    createHash("sha256")
      .update(`cg-ui-session:${hash ?? ""}:${botToken ?? ""}`)
      .digest("hex")
  );
}

export function signSession(hash?: string, botToken?: string): string {
  const exp = Date.now() + SESSION_TTL_MS;
  const payload = `admin.${exp}`;
  const sig = createHmac("sha256", sessionSecret(hash, botToken))
    .update(payload)
    .digest("hex");
  return `${payload}.${sig}`;
}

/** Verify the cg_session cookie. Returns "admin" when valid, else null. */
export function verifySession(
  cookie: string | undefined,
  hash?: string,
  botToken?: string,
): { userId: string } | null {
  if (!cookie) return null;
  const m = /(?:^|;\s*)cg_session=([^;]+)/.exec(cookie);
  if (!m) return null;
  const parts = decodeURIComponent(m[1]).split(".");
  if (parts.length !== 3) return null;
  const [userId, expStr, sig] = parts;
  if (userId !== "admin") return null;
  const exp = Number(expStr);
  if (!Number.isFinite(exp) || exp < Date.now()) return null;
  const calc = createHmac("sha256", sessionSecret(hash, botToken))
    .update(`admin.${expStr}`)
    .digest("hex");
  if (!safeEqualHex(calc, sig)) return null;
  return { userId: "admin" };
}

export function sessionCookieHeader(
  hash?: string,
  botToken?: string,
): string {
  return (
    `cg_session=${encodeURIComponent(signSession(hash, botToken))}; ` +
    `Path=/; HttpOnly; SameSite=Strict; Max-Age=${SESSION_TTL_MS / 1000}; Secure`
  );
}

export function clearSessionCookieHeader(): string {
  return "cg_session=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0; Secure";
}

// ---------------------------------------------------------------------------
// Per-IP login lockout — persisted in bot_state so restarts keep an active
// lockout. Key: ui_login_rl:<ip> -> "<failCount>|<lockedUntilMs>"
// ---------------------------------------------------------------------------

/**
 * Client IP: prefer X-Real-IP, else the RIGHTMOST X-Forwarded-For entry
 * (the real TCP peer Caddy appended — the leftmost entry is client-spoofable),
 * else the socket address.
 */
export function clientIp(req: IncomingMessage): string {
  const xri = req.headers["x-real-ip"];
  if (typeof xri === "string" && xri.trim()) {
    return xri.trim();
  }
  const xff = req.headers["x-forwarded-for"];
  if (typeof xff === "string" && xff.trim()) {
    const entries = xff
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (entries.length > 0) return entries[entries.length - 1];
  }
  return req.socket.remoteAddress ?? "unknown";
}

export function checkLoginLockout(
  db: DelphiDb,
  ip: string,
  nowMs = Date.now(),
): { locked: boolean; retryAfterSec: number } {
  const raw = db.getState(`ui_login_rl:${ip}`);
  if (!raw) return { locked: false, retryAfterSec: 0 };
  const lockedUntil = Number(raw.split("|")[1] ?? "0");
  if (Number.isFinite(lockedUntil) && lockedUntil > nowMs) {
    return {
      locked: true,
      retryAfterSec: Math.ceil((lockedUntil - nowMs) / 1000),
    };
  }
  return { locked: false, retryAfterSec: 0 };
}

export function recordLoginFailure(
  db: DelphiDb,
  ip: string,
  nowMs = Date.now(),
): void {
  const key = `ui_login_rl:${ip}`;
  const raw = db.getState(key);
  const prevLockedUntil = Number(raw?.split("|")[1] ?? "0") || 0;
  // A lockout window that already expired clears the slate — a single typo
  // after 15 minutes must not immediately re-lock.
  const prevCount =
    prevLockedUntil > 0 && nowMs >= prevLockedUntil
      ? 0
      : Number(raw?.split("|")[0] ?? "0") || 0;
  const count = prevCount + 1;
  const lockedUntil =
    count >= LOGIN_MAX_FAILURES ? nowMs + LOGIN_LOCKOUT_MS : 0;
  db.setState(key, `${count}|${lockedUntil}`);
}

export function clearLoginFailures(db: DelphiDb, ip: string): void {
  db.setState(`ui_login_rl:${ip}`, "");
}
