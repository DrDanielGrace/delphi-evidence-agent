/**
 * Pre-written notes — deterministic yes/no draft templates prepared ahead of
 * a scheduled release so a burst-window source change can fill + submit in
 * seconds. Zero extra LLM spend; every filled draft still runs the FULL
 * precision gate suite, and an unfilled placeholder can NEVER submit.
 */
import type { DelphiDb, PrewrittenDraftRow } from "../db/sqlite.js";
import type { CompetitionMarket } from "../types.js";
import { CUTOFF_MARGIN_MS } from "./releaseCalendar.js";
import { isReleaseMarket } from "./factChecks.js";
import {
  matchSoftwareRelease,
  namedReleaseUrls,
  type ReleaseRaceEvent,
} from "../sources/recipes/softwareReleases.js";
import { checkNeutralWording } from "../utils/sanitize.js";

const clip = (s: string, n: number): string =>
  s.length <= n ? s : s.slice(0, n);

/** Prepare drafts only when the scheduled event lands within this lookahead. */
const PREWRITE_LOOKAHEAD_MS = 24 * 60 * 60 * 1000;

/** Scheduled-event market types that get 24h pre-built yes/no drafts. */
const SCHEDULED_EVENT_TYPES = new Set([
  "vote",
  "central_bank",
  "court_hearing",
  "stats_release",
  "decision",
  "official_release",
]);

const PLACEHOLDER_RE = /\{\{[^}]*\}\}/;

/** Any remaining {{TOKEN}} marks a draft as unfillable/unsubmittable. */
export function containsUnfilledPlaceholder(note: string): boolean {
  return PLACEHOLDER_RE.test(note);
}

export interface ReleaseDraftContext {
  snipeMode?: string;
  scheduledUtc: string;
  officialUrl: string | null;
  /** classifyEvent bucket — scheduled-event types pre-build drafts 24h out. */
  eventType?: string | null;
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
  // Scheduled-event types (votes, central-bank, hearings, stats releases,
  // decisions, official releases) pre-build drafts up to 24h out; a bare
  // "release" snipe entry also qualifies.
  const isScheduledEvent =
    releaseEntry.snipeMode === "release" ||
    (releaseEntry.eventType != null &&
      SCHEDULED_EVENT_TYPES.has(releaseEntry.eventType));
  if (!isScheduledEvent) return 0;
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

// ---------------------------------------------------------------------------
// Release Race — deterministic templates for release markets can drop at ANY
// moment before cutoff, so drafts are pre-built without the 6h lookahead.
// ---------------------------------------------------------------------------

/**
 * Pre-build the "yes" release-race template for an open release market —
 * releases resolve YES when published, so only the yes direction is drafted.
 * No lookahead restriction: the event can fire seconds before cutoff.
 */
export function prepareReleaseRaceDraftsForMarket(
  market: CompetitionMarket,
  db: Pick<DelphiDb, "upsertPrewrittenDraft">,
  nowMs = Date.now(),
): number {
  if (!isReleaseMarket(market)) return 0;
  const cutoffMs = Date.parse(market.evidenceCutoffAt);
  if (!Number.isFinite(cutoffMs) || !(nowMs < cutoffMs - CUTOFF_MARGIN_MS)) {
    return 0;
  }
  const sr = matchSoftwareRelease(market);
  const officialUrl =
    namedReleaseUrls(market)[0] ??
    (sr ? `https://github.com/${sr.owner}/${sr.repo}/releases` : null);
  if (!officialUrl || !/^https?:\/\//i.test(officialUrl)) return 0;
  db.upsertPrewrittenDraft({
    marketAddress: market.address,
    direction: "yes",
    draftText: draftText(market, "yes", officialUrl),
    sourceUrl: officialUrl,
    scheduledUtc: new Date(cutoffMs).toISOString(),
  });
  return 1;
}

/**
 * Fill a release-race note from a DETECTED event — every timestamp comes
 * from the API/feed, never fetch time. Returns null when the result would
 * carry an unfilled placeholder, exceed the note bounds, or trip the
 * neutral-wording gate.
 */
export function buildReleaseRaceNote(
  market: CompetitionMarket,
  event: ReleaseRaceEvent,
): string | null {
  const ts = event.eventTimestampUtc;
  if (!ts || !Number.isFinite(Date.parse(ts))) return null;
  const quote = event.verbatimQuote.trim().replace(/["{}]/g, "'");
  let note: string;
  if (event.kind === "tag_only") {
    note =
      `Git tag ${event.tagName} was pushed at ${ts} UTC; GitHub release not yet published. ` +
      `This is positive upstream release-pipeline evidence for the market's exact target version ${event.version}: the signed/annotated tag object exists upstream. ` +
      `Direct quote: "${quote}". ` +
      `Source: ${event.sourceUrl}. ` +
      `Measured against the resolution criteria: ${clip(market.resolutionCriteria ?? "", 240)}`;
  } else if (event.kind === "release_published") {
    note =
      `GitHub release ${event.tagName} was published at ${ts} UTC (non-draft official release). ` +
      `Direct quote: "${quote}". ` +
      `Source: ${event.sourceUrl}. ` +
      `Measured against the resolution criteria: ${clip(market.resolutionCriteria ?? "", 240)}`;
  } else {
    note =
      `Official release source ${event.sourceUrl} lists ${event.tagName} with release date ${ts} UTC. ` +
      `Direct quote: "${quote}". ` +
      `Measured against the resolution criteria: ${clip(market.resolutionCriteria ?? "", 240)}`;
  }
  if (containsUnfilledPlaceholder(note)) return null;
  if (note.length < 120 || note.length > 1500) return null;
  if (!checkNeutralWording(note).safe) return null;
  return note;
}
