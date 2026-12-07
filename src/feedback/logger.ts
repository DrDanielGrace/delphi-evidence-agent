import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

const HEADER = `# Delphi Evidence Agent — Feedback Log

Structured feedback for the DoraHacks / Delphi competition feedback bounty (5 x $250).
Each entry is dated (UTC) and deduplicated per day so this file stays crisp and
ready to submit before Dec 11.

---

`;

export type FeedbackCategory =
  | "waf_block"
  | "api_bug"
  | "docs_gap"
  | "rate_limit"
  | "judging_issue"
  | "sdk_issue"
  | "ux_suggestion"
  | "other";

export interface FeedbackEntry {
  category: FeedbackCategory | string;
  title: string;
  details: string;
  requestId?: string;
  marketAddress?: string;
  submissionId?: string;
}

function utcDay(): string {
  return new Date().toISOString().slice(0, 10);
}

function ensureFile(path: string): void {
  if (existsSync(path)) return;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, HEADER, "utf8");
}

/**
 * Appends a dated UTC feedback entry to feedback.md. Identical
 * (category, title, utcDay) entries are deduplicated.
 */
export function logFeedback(entry: FeedbackEntry, path = resolve(process.cwd(), "feedback.md")): void {
  ensureFile(path);
  const day = utcDay();
  const dedupKey = `<!-- ${entry.category}::${entry.title}::${day} -->`;
  const existing = readFileSync(path, "utf8");
  if (existing.includes(dedupKey)) return;

  const meta: string[] = [];
  if (entry.requestId) meta.push(`requestId: \`${entry.requestId}\``);
  if (entry.marketAddress) meta.push(`market: \`${entry.marketAddress}\``);
  if (entry.submissionId) meta.push(`submission: \`${entry.submissionId}\``);

  const block = [
    "",
    dedupKey,
    `## ${day} — [${entry.category}] ${entry.title}`,
    "",
    meta.length ? `_${meta.join(" · ")}_` : null,
    "",
    entry.details.trim(),
    "",
  ]
    .filter((l) => l !== null)
    .join("\n");

  appendFileSync(path, block, "utf8");
}
