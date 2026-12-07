// Single source of truth for provider quota policy: per-provider daily caps,
// reset timezones, the sniper reserve fraction, and lifetime pacing so free
// credits stretch through the competition window instead of burning out on
// day one (Dec 6 incident: serper 450/450, tavily 170, gemini_lite 553 UTC
// all exhausted by 21:00 UTC).
// ---------------------------------------------------------------------------

// ProviderName is defined in providerRouter; import type only (erased at
// runtime — providerRouter imports this module at runtime, not vice versa).
import type { ProviderName } from "./providerRouter.js";

export type QuotaMode = "background" | "sniper";

/** Providers with real call quotas — deepseek is USD-capped, not call-capped;
 *  subq manages its own concurrency/circuit-breaker inside SubQClient. */
export type QuotaProvider = Exclude<ProviderName, "deepseek" | "subq">;

/** Pace lifetime-capped providers through the last competition day (Dec 11 17:00 UTC). */
export const PACING_DEADLINE_MS = Date.parse("2026-12-11T17:00:00Z");

export interface QuotaSpec {
  maxDailyCap: number;
  lifetimeCap?: number;
  resetTz: "America/Los_Angeles" | "UTC";
  /** Fraction of the effective daily cap reserved for sniper-mode calls only. */
  reserveFraction: number;
}

export const QUOTA_SPECS: Record<QuotaProvider, QuotaSpec> = {
  gemini_lite: {
    maxDailyCap: 490,
    resetTz: "America/Los_Angeles",
    reserveFraction: 0.5,
  },
  gemini_hard: {
    maxDailyCap: 18,
    resetTz: "America/Los_Angeles",
    reserveFraction: 0,
  },
  gemini_grounding: {
    maxDailyCap: 490,
    resetTz: "America/Los_Angeles",
    reserveFraction: 0.5,
  },
  gemini_decisions: {
    maxDailyCap: 490,
    resetTz: "America/Los_Angeles",
    reserveFraction: 0,
  },
  groq: { maxDailyCap: 980, resetTz: "UTC", reserveFraction: 0 },
  openrouter: { maxDailyCap: 48, resetTz: "UTC", reserveFraction: 0 },
  // Serper: 2,500 free credits ever (~65 sign-up + 1,885 activation),
  // 450/day API limit -> pace 477 already spent through Dec 11.
  serper: {
    maxDailyCap: 450,
    lifetimeCap: 2020,
    resetTz: "UTC",
    reserveFraction: 0.5,
  },
  // Tavily: 1,000 free credits/month, ~578 left of Dec's 750 -> pace to Dec 11.
  tavily: {
    maxDailyCap: 170,
    lifetimeCap: 750,
    resetTz: "UTC",
    reserveFraction: 0.5,
  },
};

/** Milliseconds at which `now`'s provider-day begins in the provider's reset TZ. */
export function providerDayStartMs(
  resetTz: "America/Los_Angeles" | "UTC",
  now: Date = new Date(),
): number {
  if (resetTz === "UTC") return Date.parse(now.toISOString().slice(0, 10) + "T00:00:00.000Z");
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Los_Angeles",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? 0);
  const y = get("year");
  const mo = get("month") - 1;
  const d = get("day");
  const asUtc = Date.UTC(y, mo, d, get("hour"), get("minute"), get("second"));
  // Truncate to whole seconds so dayStartIso is always an exact :00.000Z.
  const wholeSecMs = Math.floor(now.getTime() / 1000) * 1000;
  const offsetMs = wholeSecMs - asUtc; // tz offset (LA is behind UTC)
  // Midnight of the PROVIDER's local date, not the UTC date's midnight.
  return Date.UTC(y, mo, d, 0, 0, 0) + offsetMs;
}

export interface DailyBudget {
  /** Real cap for today — maxDailyCap, or paced down when lifetime-limited. */
  effectiveDailyCap: number;
  /** Background-mode calls stop here. */
  backgroundCap: number;
  /** Extra calls only sniper-mode may use (effCap - backgroundCap). */
  sniperReserve: number;
  lifetimeCap: number | null;
  lifetimeRemaining: number | null;
  daysRemaining: number;
  dayStartIso: string;
}

export function computeDailyBudget(
  spec: QuotaSpec,
  opts: { usedToday: number; usedLifetime: number; now?: Date },
): DailyBudget {
  const now = opts.now ?? new Date();
  const dayStart = providerDayStartMs(spec.resetTz, now);
  const daysRemaining = Math.max(
    1,
    Math.ceil((PACING_DEADLINE_MS - dayStart) / 86_400_000),
  );
  let effectiveDailyCap = spec.maxDailyCap;
  if (spec.lifetimeCap !== undefined) {
    const usedBeforeToday = Math.max(0, opts.usedLifetime - opts.usedToday);
    const remainingAtDayStart = Math.max(0, spec.lifetimeCap - usedBeforeToday);
    effectiveDailyCap = Math.min(
      spec.maxDailyCap,
      Math.floor(remainingAtDayStart / daysRemaining),
    );
  }
  const backgroundCap =
    spec.reserveFraction > 0
      ? Math.floor(effectiveDailyCap * (1 - spec.reserveFraction))
      : effectiveDailyCap;
  return {
    effectiveDailyCap,
    backgroundCap,
    sniperReserve: effectiveDailyCap - backgroundCap,
    lifetimeCap: spec.lifetimeCap ?? null,
    lifetimeRemaining:
      spec.lifetimeCap !== undefined
        ? Math.max(0, spec.lifetimeCap - opts.usedLifetime)
        : null,
    daysRemaining,
    dayStartIso: new Date(dayStart).toISOString(),
  };
}

export interface QuotaReservationResult {
  allowed: boolean;
  reason: "daily_cap" | "sniper_reserve" | "lifetime_cap" | null;
  /** Row id of the api_usage INSERT — only set when `allowed`. */
  usageId?: number;
  usedToday: number;
  usedLifetime: number;
  /** Mode-dependent cap checked against (backgroundCap or effectiveDailyCap). */
  limit: number;
  effectiveDailyCap: number;
  backgroundCap: number;
  sniperReserve: number;
  lifetimeCap: number | null;
  lifetimeRemaining: number | null;
  daysRemaining: number;
  dayStartIso: string;
}
