import { resolve } from "node:path";
import { getConfig } from "../config/env.js";
import { DelphiDb } from "../db/sqlite.js";
import { GeminiClient } from "../llm/gemini.js";
import { DeepSeekClient } from "../llm/deepseek.js";
import { ProviderRouter } from "../llm/providerRouter.js";
import { replayUrlCache } from "../pipeline/urlCacheReplay.js";

/**
 * 24h url_cache recovery replay — re-runs extraction over pages cached in
 * the last 24h on the free reader chain only (zero paid search, zero paid
 * DeepSeek reads). Passing candidates are inserted as queued_ready with
 * stable Idempotency-Keys; --dry-run only reports.
 *
 *   tsx src/cli/replayUrlCache.ts [--dry-run]
 */
async function main(): Promise<void> {
  const dryRun = process.argv.includes("--dry-run");
  const cfg = getConfig();
  const db = new DelphiDb(resolve(cfg.dataDir, "delphi.sqlite"));
  const gemini = new GeminiClient(cfg, db);
  const deepseek = new DeepSeekClient(cfg, db);
  const router = new ProviderRouter(cfg, db, { deepseek });
  const summary = await replayUrlCache(
    { db, router, gemini, deepseek },
    { dryRun },
  );
  console.log(
    `[replay-url-cache] ${dryRun ? "DRY-RUN " : ""}summary:\n` +
      JSON.stringify(summary, null, 2),
  );
  db.close();
}

main().catch((e) => {
  console.error(e instanceof Error ? e.stack ?? e.message : e);
  process.exit(1);
});
