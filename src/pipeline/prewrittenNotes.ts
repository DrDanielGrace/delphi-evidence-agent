/**
 * Pre-written notes — deterministic yes/no draft templates prepared ahead of
 * a scheduled release so a burst-window source change can fill + submit in
 * seconds. Zero extra LLM spend; every filled draft still runs the FULL
 * precision gate suite, and an unfilled placeholder can NEVER submit.
 */
import type { DelphiDb, PrewrittenDraftRow } from "../db/sqlite.js";
import type { CompetitionMarket } from "../types.js";
import { CUTOFF_MARGIN_MS } from "./releaseCalendar.js";

const clip = (s: string, n: number): string =>
  s.length <= n ? s : s.slice(0, n);

/** Prepare drafts only when the release lands within this lookahead. */
const PREWRITE_LOOKAHEAD_MS = 6 * 60 * 60 * 1000;

const PLACEHOLDER_RE = /\{\{[^}]*\}\}/;

/** Any remaining {{TOKEN}} marks a draft as unfillable/unsubmittable. */
export function containsUnfilledPlaceholder(note: string): boolean {
  return PLACEHOLDER_RE.test(note);
}

export interface ReleaseDraftContext {
  snipeMode?: string;
  scheduledUtc: string;
  officialUrl: string | null;
}

function draftText(
  market: CompetitionMarket,
  direction: "yes" | "no",
  officialUrl: string,
): string {
  return (
    `The scheduled release this market waits on ${direction === "yes" ? "confirms the outcome" : "does NOT confirm the outcome"}.\n` +
    `Published figure: {{VALUE}} (released {{DATE_UTC}} UTC).\n` +
    `Official source: ${officialUrl} — direct quote: "{{VERBATIM_QUOTE}}".\n` +
    `Measured against the resolution criteria: ${clip(market.resolutionCriteria ?? "", 300)}`
  );
}

/**
 * Build + persist yes/no placeholder drafts for a market whose scheduled
 * release lands within 6h and strictly before (cutoff - margin). Returns the
 * number of drafts written (0 when the entry isn't draftable).
 */
export function preparePrewrittenDraftsForMarket(
  market: CompetitionMarket,
  releaseEntry: ReleaseDraftContext,
  db: Pick<DelphiDb, "upsertPrewrittenDraft">,
  nowMs = Date.now(),
): number {
  if (releaseEntry.snipeMode !== "release") return 0;
  if (!releaseEntry.officialUrl || !/^https?:\/\//i.test(releaseEntry.officialUrl)) {
    return 0;
  }
  const scheduledMs = Date.parse(releaseEntry.scheduledUtc);
  const cutoffMs = Date.parse(market.evidenceCutoffAt);
  if (!Number.isFinite(scheduledMs) || !Number.isFinite(cutoffMs)) return 0;
  if (scheduledMs <= nowMs || scheduledMs - nowMs > PREWRITE_LOOKAHEAD_MS) {
    return 0;
  }
  if (!(scheduledMs < cutoffMs - CUTOFF_MARGIN_MS)) return 0;
  let n = 0;
  for (const direction of ["yes", "no"] as const) {
    db.upsertPrewrittenDraft({
      marketAddress: market.address,
      direction,
      draftText: draftText(market, direction, releaseEntry.officialUrl),
      sourceUrl: releaseEntry.officialUrl,
      scheduledUtc: releaseEntry.scheduledUtc,
    });
    n++;
  }
  return n;
}

/**
 * Fill a draft with VERIFIED values. HARD INVARIANT: returns null when the
 * real value is missing/blank/still a placeholder, the date isn't a valid
 * ISO timestamp, or ANY {{...}} token survives substitution — an unfilled
 * draft can never leave this function.
 */
export function fillPrewrittenDraft(
  draft: Pick<PrewrittenDraftRow, "draft_text"> | string,
  verified: {
    realValue?: string | null;
    dateUtc?: string | null;
    verbatimQuote?: string | null;
  },
): string | null {
  const text = typeof draft === "string" ? draft : draft.draft_text;
  const value = (verified.realValue ?? "").trim();
  if (!value || PLACEHOLDER_RE.test(value) || value.length > 200) return null;
  const dateUtc = (verified.dateUtc ?? "").trim();
  if (!Number.isFinite(Date.parse(dateUtc))) return null;
  const quote = (verified.verbatimQuote ?? "").trim().replace(/["{}]/g, "'");
  const filled = text
    .replace(/\{\{VALUE\}\}/g, value)
    .replace(/\{\{DATE_UTC\}\}/g, dateUtc)
    .replace(/\{\{VERBATIM_QUOTE\}\}/g, quote);
  return containsUnfilledPlaceholder(filled) ? null : filled;
}
