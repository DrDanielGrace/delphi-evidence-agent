import { existsSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { join, resolve } from "node:path";

/**
 * Delete artifacts older than maxAgeMs, skipping any path referenced by live
 * pending_approvals or queued_reserve candidates (protectedPaths).
 */
export function cleanupOldArtifacts(
  artifactsDir: string,
  opts: { maxAgeMs: number; protectedPaths?: Set<string> | string[] } = { maxAgeMs: 48 * 3600e3 },
): number {
  const dir = resolve(artifactsDir);
  if (!existsSync(dir)) return 0;
  const protectedSet = new Set(
    [...(opts.protectedPaths ?? [])].map((p) => resolve(p)),
  );
  const cutoff = Date.now() - opts.maxAgeMs;
  let removed = 0;
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    try {
      const st = statSync(path);
      if (!st.isFile()) continue;
      if (st.mtimeMs > cutoff) continue;
      if (protectedSet.has(path)) continue;
      unlinkSync(path);
      removed++;
    } catch {
      /* per-file best effort */
    }
  }
  return removed;
}
