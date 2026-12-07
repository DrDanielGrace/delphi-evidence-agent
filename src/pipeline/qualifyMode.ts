import type { DelphiDb } from "../db/sqlite.js";
import type { TelegramNotifier } from "../notify/telegram.js";

// ---------------------------------------------------------------------------
// Qualification Safety Net — when judged+pending submissions fall behind the
// Dec 11 18:00 WAT qualification pace, qualify mode relaxes ONLY the external
// yield gates (mainstream/dataSource novelty, raced-feed staleness) so extra
// dated official facts can submit. Every safety/accuracy gate stays ON:
// official primary source, post-open/pre-cutoff date, stat period, non-event,
// direction lock, resolution-criteria match, own-submission dedup, dead-market
// and cutoff blocks. Max QUALIFY_DAILY_CAP qualify submits per UTC day.
// ---------------------------------------------------------------------------

/** Buffer over the 10-submission qualification floor. */
export const QUALIFY_BUFFER_TARGET = 12;
/** Minimum distinct markets the buffer must span. */
export const QUALIFY_MIN_MARKETS = 3;
/** Max qualify-mode submits per UTC day. */
export const QUALIFY_DAILY_CAP = 6;
/**
 * Judged submissions needed to qualify. Once reached across >=
 * QUALIFY_MIN_MARKETS markets the miner graduates to precision mode and
 * qualify mode stays OFF for good.
 */
export const QUALIFY_QUALIFIED_JUDGED = 10;
// Checkpoints in UTC (WAT = UTC+1): Dec 8/9/10 18:00 WAT and the Dec 11
// 06:00 WAT stop — 12h before the deadline so submits finish judging.
// (Date.UTC args — no literal date strings, per the zero-hardcoding rule.)
export const QUALIFY_CHECKPOINT_DEC8_MS = Date.UTC(2026, 11, 8, 17, 0, 0);
export const QUALIFY_CHECKPOINT_DEC9_MS = Date.UTC(2026, 11, 9, 17, 0, 0);
export const QUALIFY_CHECKPOINT_DEC10_MS = Date.UTC(2026, 11, 10, 17, 0, 0);
export const QUALIFY_STOP_MS = Date.UTC(2026, 11, 11, 5, 0, 0);

export interface QualifyCounts {
  judged: number;
  pending: number;
  distinctMarkets: number;
}

export interface QualifyEval {
  active: boolean;
  reason: string;
  target: number;
  total: number;
  nextCheckpointWat: string | null;
  /**
   * Qualified miner running in precision mode — >= QUALIFY_QUALIFIED_JUDGED
   * judged submissions across >= QUALIFY_MIN_MARKETS markets (rejected and
   * manipulation verdicts excluded). Qualify mode stays OFF permanently;
   * all LLM fact-check thresholds tighten.
   */
  precisionMode: boolean;
}

/**
 * Has the miner qualified? judged >= 10 across >= 3 distinct markets.
 * `qualificationCounts()` excludes rejected/manipulation rows already.
 */
export function isPrecisionMode(counts: QualifyCounts): boolean {
  return (
    counts.judged >= QUALIFY_QUALIFIED_JUDGED &&
    counts.distinctMarkets >= QUALIFY_MIN_MARKETS
  );
}

function nextCheckpointWat(nowMs: number): string | null {
  if (nowMs < QUALIFY_CHECKPOINT_DEC8_MS) return "Dec 8 18:00 WAT (min 8)";
  if (nowMs < QUALIFY_CHECKPOINT_DEC9_MS) return "Dec 9 18:00 WAT (min 12)";
  if (nowMs < QUALIFY_CHECKPOINT_DEC10_MS) return "Dec 10 18:00 WAT (min 12)";
  if (nowMs < QUALIFY_STOP_MS) return "Dec 11 06:00 WAT (stop)";
  return null;
}

/** Should qualify mode be hunting extra submissions right now? */
export function evaluateQualifyMode(
  counts: QualifyCounts,
  nowMs = Date.now(),
): QualifyEval {
  const total = counts.judged + counts.pending;
  const base = {
    target: QUALIFY_BUFFER_TARGET,
    total,
    nextCheckpointWat: nextCheckpointWat(nowMs),
    precisionMode: false,
  };
  // Qualified miner: precision mode for good — qualify mode NEVER turns on
  // again, even at the Dec 8/9/10 checkpoints or past the stop.
  if (isPrecisionMode(counts)) {
    return {
      ...base,
      active: false,
      reason: "qualified_precision_mode",
      precisionMode: true,
    };
  }
  if (nowMs >= QUALIFY_STOP_MS) {
    return { ...base, active: false, reason: "past_stop_cutoff_dec11_06wat" };
  }
  if (total >= QUALIFY_BUFFER_TARGET && counts.distinctMarkets >= QUALIFY_MIN_MARKETS) {
    return { ...base, active: false, reason: "buffer_target_reached" };
  }
  if (nowMs >= QUALIFY_CHECKPOINT_DEC10_MS) {
    return { ...base, active: true, reason: "checkpoint_dec10_18wat_below_12" };
  }
  if (nowMs >= QUALIFY_CHECKPOINT_DEC9_MS) {
    return { ...base, active: true, reason: "checkpoint_dec9_18wat_below_12" };
  }
  if (
    nowMs >= QUALIFY_CHECKPOINT_DEC8_MS &&
    (total < 8 || counts.distinctMarkets < QUALIFY_MIN_MARKETS)
  ) {
    return { ...base, active: true, reason: "checkpoint_dec8_18wat_below_8" };
  }
  return { ...base, active: false, reason: "on_track" };
}

/**
 * Re-evaluate qualify mode against live counts, persist the state, and fire
 * ONE Telegram alert on transitions only — never a per-tick ping.
 */
export async function syncQualifyMode(
  db: DelphiDb,
  telegram?: Pick<TelegramNotifier, "sendUrgent">,
  nowMs = Date.now(),
): Promise<QualifyEval> {
  const counts = db.qualificationCounts();
  const next = evaluateQualifyMode(counts, nowMs);
  const prev = db.getState("qualify_mode_active") === "1";
  db.setState("qualify_mode_active", next.active ? "1" : "0");
  db.setState("qualify_mode_reason", next.reason);
  if (prev !== next.active) {
    await telegram
      ?.sendUrgent(
        `${next.active ? "🟢" : "⚪"} <b>Qualify mode ${next.active ? "ON" : "OFF"}</b> — ` +
          `${counts.judged} judged + ${counts.pending} pending = ${next.total}/${QUALIFY_BUFFER_TARGET} ` +
          `across ${counts.distinctMarkets} markets (<code>${next.reason}</code>)`,
      )
      .catch(() => false);
  }
  return next;
}
