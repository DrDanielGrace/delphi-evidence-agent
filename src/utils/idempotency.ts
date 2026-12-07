import { createHash } from "node:crypto";

/**
 * Deterministic Idempotency-Key for a submission — stable across retries and
 * queue drains so a retry can NEVER double-post the same note.
 * Format: cg-<candidateId>-<sha256(market|note)[:16]>
 */
export function candidateIdempotencyKey(
  candidateId: number | string,
  marketAddress: string,
  note: string,
): string {
  const sha = createHash("sha256")
    .update(`${marketAddress}|${note}`)
    .digest("hex")
    .slice(0, 16);
  return `cg-${candidateId}-${sha}`;
}
