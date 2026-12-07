// One-off debug probe: run gatherPrimaryContent + extraction on ONE market.
import { getConfig } from "../config/env.js";
import { getDb } from "../db/sqlite.js";
import { DelphiEvidenceClient } from "../delphi/client.js";
import { fetchAndStoreMarkets } from "../delphi/markets.js";
import { fetchOfficialEvidence } from "../sources/officialApis.js";
import { matchLocalPrimary } from "../sources/recipes/localPrimary.js";
import { buildExtractAndNoveltyPrompt } from "../config/prompts.js";
import { DeepSeekClient } from "../llm/deepseek.js";
import { GeminiClient } from "../llm/gemini.js";
import { ProviderRouter } from "../llm/providerRouter.js";
import { gatherPrimaryContent } from "../pipeline/researcher.js";

async function main(): Promise<void> {
  const needle = (process.env.PROBE_FILTER ?? "T-57/24").toLowerCase();
  const cfg = getConfig();
  const db = getDb(`${cfg.dataDir}/dry-run-reboot.sqlite`);
  const delphi = new DelphiEvidenceClient(cfg);
  const gemini = new GeminiClient(cfg, db);
  const deepseek = new DeepSeekClient(cfg, db);
  const router = new ProviderRouter(cfg, db, { deepseek });

  const res = await fetchAndStoreMarkets(db, cfg);
  const entry = res.rankedOpenMarkets.find((r) =>
    r.market.question.toLowerCase().includes(needle),
  );
  if (!entry) {
    console.error("market not found:", needle);
    process.exit(1);
  }
  const market = entry.market;
  const deps = { db, cfg, delphi, gemini, deepseek, router };

  const official = await fetchOfficialEvidence(market, cfg.artifactsDir, {
    db,
    cfg,
    router,
  });
  const lp = matchLocalPrimary(market);
  console.log("LP:", lp?.sourceType, "| official:", official.map((o) => o.fetcher));
  const content = await gatherPrimaryContent(market, {}, official, deps, lp);
  console.log("=== PRIMARY CONTENT (first 3500 chars) ===");
  console.log(content.slice(0, 3500));

  const prompt = buildExtractAndNoveltyPrompt(market, content, "", "", "");
  try {
    const r = await router.generateReaderJson<{ candidates?: unknown[] }>(
      prompt,
      { label: "probe-extract", hardNonEnglish: true },
    );
    console.log("=== EXTRACTION RESULT ===");
    console.log(JSON.stringify(r.data, null, 2).slice(0, 4000));
  } catch (e) {
    console.error("EXTRACTION THREW:", e instanceof Error ? e.message : e);
  }
  db.close();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
