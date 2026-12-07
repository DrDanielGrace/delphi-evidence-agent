import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { getConfig } from "../config/env.js";
import { getDb } from "../db/sqlite.js";
import { DelphiEvidenceClient } from "../delphi/client.js";
import { fetchAndStoreMarkets } from "../delphi/markets.js";
import { fetchLeaderboard } from "../delphi/leaderboard.js";
import { GeminiClient } from "../llm/gemini.js";
import { DeepSeekClient } from "../llm/deepseek.js";
import { ProviderRouter } from "../llm/providerRouter.js";
import { runResearchCycle, type SampleNote } from "../pipeline/researcher.js";
import {
  hasOfficialApiMatch,
  officialApiMatchName,
} from "../sources/officialApis.js";
import { matchLocalPrimary } from "../sources/recipes/localPrimary.js";
import type { CompetitionMarket, MarketRanking } from "../types.js";
import {
  buildAlertEmbed,
  buildDailyReportEmbed,
  buildSubmissionEmbed,
} from "../notify/discord.js";
import {
  formatAlertHtml,
  formatApprovalRequestHtml,
  formatDailySummaryHtml,
  formatPaidHtml,
  formatTopHtml,
} from "../notify/telegram.js";
import { providerUsageLine } from "../scheduler.js";
import {
  QUALIFY_MIN_JUDGED,
  QUALIFY_MIN_MARKETS,
  TAVILY_DAILY_CAP,
  DEEPSEEK_HARD_CAP_USD,
} from "../config/scoring.js";

function code(o: unknown): string {
  return "```json\n" + JSON.stringify(o, null, 2) + "\n```";
}

function secondOpinionLabel(s: SampleNote): string {
  return s.secondOpinionPassed === false ? "not run / unavailable" : "not run";
}

function sampleSection(i: number, s: SampleNote): string {
  const sc = s.scores;
  return [
    `### Sample ${i + 1}: ${s.marketQuestion}`,
    "",
    `- Market: ${s.marketUrl}`,
    `- Direction: **${s.direction.toUpperCase()}**`,
    `- Source: ${s.candidate.sourceUrl} (${s.candidate.publisher})`,
    `- Source type / language: ${s.candidate.sourceType ?? "web_search"} / ${s.candidate.sourceLanguage ?? "en"}`,
    s.csvPath ? `- Attached CSV: \`${s.csvPath}\`` : null,
    s.officialApiUsed ? `- Official API fetcher: ${s.officialApiUsed}` : null,
    "",
    "**Note:**",
    "",
    "> " + s.note.split("\n").join("\n> "),
    "",
    `**DeepSeek score:** overall=${sc.overall} novelty=${sc.novelty} relevance=${sc.relevance} sourceStrength=${sc.sourceStrength} ` +
      `· contradictsStrongOdds=${sc.contradictsStrongOdds} · safetyPassed=${sc.safetyPassed} · verdict=${sc.verdictPrediction}`,
    "",
    s.secondOpinion
      ? `**Second opinion (${s.secondOpinionProvider ?? "?"}):** overall=${s.secondOpinion.overall} ` +
        `novelty=${s.secondOpinion.novelty} relevance=${s.secondOpinion.relevance} sourceStrength=${s.secondOpinion.sourceStrength} ` +
        `· direction=${s.secondOpinion.direction} · safetyPassed=${s.secondOpinion.safetyPassed} ` +
        `· dual-gate ${s.secondOpinionPassed ? "PASSED" : "FAILED"}`
      : `**Second opinion:** ${secondOpinionLabel(s)}`,
    s.precheck
      ? `**Decisions pre-check:** in_data_sources=${s.precheck.inDataSources.toFixed(2)} ` +
        `in_mainstream_news=${s.precheck.inMainstreamNews.toFixed(2)} ` +
        `is_duplicate_own=${s.precheck.isDuplicateOwn.toFixed(2)} ` +
        `matches_resolution_criteria=${s.precheck.matchesResolutionCriteria.toFixed(2)} ` +
        `is_verifiable_fact=${s.precheck.isVerifiableFact.toFixed(2)} ` +
        `-> ${s.precheck.pass ? "pass" : "DROP (" + s.precheck.reasons.join("; ") + ")"}`
      : null,
    "",
    `**Rationale:** ${sc.rationale ?? "—"}`,
    s.csvPreview
      ? `\n<details><summary>CSV preview</summary>\n\n\`\`\`csv\n${s.csvPreview}\n\`\`\`\n</details>`
      : null,
    "",
    "---",
    "",
  ]
    .filter((l) => l !== null)
    .join("\n");
}

async function main(): Promise<void> {
  const cfg = getConfig();
  if (!cfg.dryRun) {
    console.error("Run with DRY_RUN=true (npm run dry-run)");
    process.exit(1);
  }
  mkdirSync(resolve(cfg.dataDir), { recursive: true });
  // Reboot mode (DRY_RUN_REBOOT=1): fresh sqlite so Serper/Tavily usage
  // counters and DeepSeek spend start at zero; writes data/reboot-top5.md.
  const REBOOT = process.env.DRY_RUN_REBOOT === "1";
  const db = getDb(
    `${cfg.dataDir}/${REBOOT ? "dry-run-reboot.sqlite" : "dry-run.sqlite"}`,
  );
  const delphi = new DelphiEvidenceClient(cfg);
  const gemini = new GeminiClient(cfg, db);
  const deepseek = new DeepSeekClient(cfg, db);
  const router = new ProviderRouter(cfg, db, { deepseek });

  console.log("[dry-run] fetching markets + leaderboard …");
  const marketsRes = await fetchAndStoreMarkets(db, cfg);
  const lb = await fetchLeaderboard(db, cfg).catch((e) => {
    console.log(`[dry-run] leaderboard failed: ${e instanceof Error ? e.message : e}`);
    return null;
  });

  console.log(
    `[dry-run] ${marketsRes.markets.length} markets, ${marketsRes.newMarkets.length} new, ` +
      `${marketsRes.rankedOpenMarkets.length} ranked-eligible`,
  );

  // Smart diverse batch bucketed by the FETCHER that actually matches (not the
  // rulesParser recipe label — it mislabels "released"-worded stats markets as
  // software_release). Per-fetcher caps guarantee coverage: rivers (incl.
  // Rhine), METAR, GitHub releases, grid, wikipedia/swpc, official stats,
  // votes/local. Serper/Tavily are at daily caps, so non-API markets get 2
  // slots max.
  const MAX_DRY_RUN_MARKETS = REBOOT ? 12 : 16;
  const FETCHER_ORDER: [string, number][] = [
    ["rivers", 4],
    ["weather-metar", 2],
    ["software-release", 3],
    ["grid-energy", 2],
    ["wikipedia", 1],
    ["swpc", 1],
    ["official-stats", 2],
    ["votes-gov-local", 1],
  ];
  // Optional targeted subset: DRY_RUN_MARKET_FILTER="substr1,substr2" limits
  // the batch to markets whose question contains any substring (case-insens.).
  const filterSubs = (process.env.DRY_RUN_MARKET_FILTER ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  const rankedPool = filterSubs.length
    ? marketsRes.rankedOpenMarkets.filter((r) =>
        filterSubs.some((s) => r.market.question.toLowerCase().includes(s)),
      )
    : marketsRes.rankedOpenMarkets;
  const withApi = rankedPool.filter((r) => hasOfficialApiMatch(r.market));
  const withoutApi = rankedPool.filter(
    (r) => !hasOfficialApiMatch(r.market),
  );
  const fetcherBuckets = new Map<string, typeof withApi>();
  for (const r of withApi) {
    const f = officialApiMatchName(r.market) ?? "other";
    const b = fetcherBuckets.get(f) ?? [];
    b.push(r);
    fetcherBuckets.set(f, b);
  }
  const batch: { market: CompetitionMarket; ranking: MarketRanking }[] = [];
  const inBatch = new Set<string>();
  // Reboot batch: local-language primary-source recipe markets FIRST (they
  // are the new strategy's core), before the fetcher buckets fill slots.
  if (REBOOT) {
    for (const r of rankedPool) {
      if (batch.length >= MAX_DRY_RUN_MARKETS) break;
      if (matchLocalPrimary(r.market) && !inBatch.has(r.market.address)) {
        batch.push(r);
        inBatch.add(r.market.address);
      }
    }
  }
  for (const [fetcher, cap] of FETCHER_ORDER) {
    const bucket = fetcherBuckets.get(fetcher) ?? [];
    for (const r of bucket.slice(0, cap)) {
      if (batch.length >= MAX_DRY_RUN_MARKETS) break;
      if (!inBatch.has(r.market.address)) {
        batch.push(r);
        inBatch.add(r.market.address);
      }
    }
  }
  // Fill remaining slots: best non-API markets (search credits nearly spent).
  for (const r of withoutApi.slice(0, 2)) {
    if (batch.length >= MAX_DRY_RUN_MARKETS) break;
    if (!inBatch.has(r.market.address)) {
      batch.push(r);
      inBatch.add(r.market.address);
    }
  }

  console.log(
    `[dry-run] running research pipeline until 3 DISTINCT markets pass BOTH ` +
      `DeepSeek AND Gemini Decisions 8+ (batch: ${batch.length} markets, ` +
      `${withApi.length} official-API, ${fetcherBuckets.size} fetchers) …`,
  );
  for (const b of batch) {
    const label =
      matchLocalPrimary(b.market)?.sourceType ??
      officialApiMatchName(b.market) ??
      "search";
    console.log(
      `  [batch] ${label.padEnd(16)} ${b.market.question.slice(0, 88)}`,
    );
  }
  const research = await runResearchCycle(batch, {
    db,
    cfg,
    delphi,
    gemini,
    deepseek,
    router,
  }, {
    collectSamples: REBOOT ? 5 : 3,
    sampleMinOverall: 8,
    requireSecondOpinion: true,
    deepseekBudgetUsd: REBOOT ? 0.2 : 0.5, // reboot scan: < $0.20
    maxMarkets: MAX_DRY_RUN_MARKETS,
  });

  // Show the 3 highest-scoring samples, preferring distinct evidence
  // categories (fetcher used or web-search) so the preview is diverse.
  const dual = (s: SampleNote) =>
    s.scores.overall >= 8 && s.secondOpinionPassed === true;
  const ranked = [...research.samples].sort(
    (a, b) =>
      Number(dual(b)) - Number(dual(a)) || b.scores.overall - a.scores.overall,
  );
  const TOP_N = REBOOT ? 5 : 3;
  const samples: SampleNote[] = [];
  const seenMarket = new Set<string>();
  const seenCategory = new Set<string>();
  // Prefer distinct markets that passed BOTH gates.
  for (const s of ranked) {
    if (samples.length >= TOP_N) break;
    if (!dual(s) || seenMarket.has(s.marketAddress)) continue;
    const cat = s.officialApiUsed ?? "web-search";
    if (seenCategory.has(cat) && samples.length < TOP_N) continue;
    samples.push(s);
    seenMarket.add(s.marketAddress);
    seenCategory.add(cat);
  }
  // Backfill with distinct-market dual-passers, then best-scored others.
  for (const s of ranked) {
    if (samples.length >= TOP_N) break;
    if (!samples.includes(s) && dual(s) && !seenMarket.has(s.marketAddress)) {
      samples.push(s);
      seenMarket.add(s.marketAddress);
    }
  }
  for (const s of ranked) {
    if (samples.length >= TOP_N) break;
    if (!samples.includes(s) && !seenMarket.has(s.marketAddress)) {
      samples.push(s);
      seenMarket.add(s.marketAddress);
    }
  }

  const terms = await delphi.getTerms().catch(() => null);

  const now = new Date();
  const lbTop1 = lb?.top5[0];
  const lbTop3 = lb?.top5[2];
  const ourUsd = lb?.ourEntry ? Number(lb.ourEntry.confirmedValue) / 1e6 : 0;
  const first = samples[0];

  const pendingEmbed = buildSubmissionEmbed(
    {
      question: first?.marketQuestion ?? "(no sample)",
      marketUrl: first?.marketUrl ?? "",
      direction: first?.direction,
      score: first
        ? {
            overall: first.scores.overall,
            novelty: first.scores.novelty,
            relevance: first.scores.relevance,
            sourceStrength: first.scores.sourceStrength,
          }
        : undefined,
      state: { kind: "queued" },
    },
    now,
  );
  const paidEmbed = buildSubmissionEmbed(
    {
      question: first?.marketQuestion ?? "(no sample)",
      marketUrl: first?.marketUrl ?? "",
      direction: first?.direction,
      score: first
        ? {
            overall: first.scores.overall,
            novelty: first.scores.novelty,
            relevance: first.scores.relevance,
            sourceStrength: first.scores.sourceStrength,
          }
        : undefined,
      verdict: "paid",
      earnedUsd: 3.4,
      settlementUpToUsd: 8.2,
      state: { kind: "accepted", bountyUsd: 3.4 },
    },
    now,
  );
  const alertEmbed = buildAlertEmbed(
    "DeepSeek budget warning",
    "Spend reached $1.50 of $2.00 hard cap — new LLM calls paused at cap.",
    [{ name: "Action", value: "Fallback fetchers + templates continue", inline: true }],
    now,
  );
  const dailyEmbed = buildDailyReportEmbed(
    {
      rank: lb?.ourEntry?.rank ?? null,
      rankDelta: lb?.rankDelta ?? null,
      ourUsd,
      top1: lbTop1
        ? { label: lbTop1.label ?? lbTop1.wallet.slice(0, 8), usd: Number(lbTop1.confirmedValue) / 1e6 }
        : undefined,
      top3: lbTop3
        ? { label: lbTop3.label ?? lbTop3.wallet.slice(0, 8), usd: Number(lbTop3.confirmedValue) / 1e6 }
        : undefined,
      judgedCount: db.judgedCount(),
      judgedMarkets: db.distinctJudgedMarkets(),
      qualifyMinJudged: QUALIFY_MIN_JUDGED,
      qualifyMinMarkets: QUALIFY_MIN_MARKETS,
      earnedTodayUsd: db.dailyStats().earnedTodayUsd,
      earnedTotalUsd: db.dailyStats().earnedTotalUsd,
      judgementEarnedUsd: db.dailyStats().earnedTotalUsd,
      settlementEarnedUsd: 0,
      tavilyUsed: db.tavilyCountToday(),
      tavilyCap: TAVILY_DAILY_CAP,
      deepseekSpendUsd: db.deepseekSpendUsd(),
      deepseekCapUsd: DEEPSEEK_HARD_CAP_USD,
      providerUsage: providerUsageLine(db),
    },
    now,
  );

  const tgPaid = formatPaidHtml({
    question: first?.marketQuestion ?? "(no sample)",
    marketUrl: first?.marketUrl ?? "",
    direction: first?.direction ?? "yes",
    bountyUsd: 3.4,
    settleUpToUsd: 8.2,
  });
  const tgAlert = formatAlertHtml({
    title: "DeepSeek budget warning",
    detail: "Spend reached $1.50 of $2.00 hard cap",
  });
  const tgSummary = formatDailySummaryHtml({
    rank: lb?.ourEntry?.rank ?? null,
    ourUsd,
    earnedTodayUsd: db.dailyStats().earnedTodayUsd,
    judgedCount: db.judgedCount(),
    qualifyMinJudged: QUALIFY_MIN_JUDGED,
    marketsQualified: db.distinctJudgedMarkets(),
    qualifyMinMarkets: QUALIFY_MIN_MARKETS,
    tavilyUsed: db.tavilyCountToday(),
    tavilyCap: TAVILY_DAILY_CAP,
    deepseekUsd: db.deepseekSpendUsd(),
    deepseekCap: DEEPSEEK_HARD_CAP_USD,
    providerUsage: providerUsageLine(db),
    now,
  });
  // Day-1 approval-gate mockup with inline keyboard buttons.
  const tgApproval = formatApprovalRequestHtml({
    approvalId: 42,
    question: first?.marketQuestion ?? "(no sample)",
    marketUrl: first?.marketUrl ?? "",
    direction: (first?.direction as "yes" | "no") ?? "yes",
    keyFact: (first?.summaryOneLine ?? first?.note ?? "").slice(0, 240),
    dsOverall: first?.scores.overall ?? 0,
    soOverall: first?.secondOpinion?.overall,
    soProvider: first?.secondOpinionProvider,
    minutesLeft: 45,
  });
  const tgTop = formatTopHtml({
    top5: (lb?.top5 ?? []).map((t) => ({
      rank: t.rank,
      label: t.label,
      wallet: t.wallet,
      usd: Number(t.confirmedValue) / 1e6,
    })),
    ourRank: lb?.ourEntry?.rank ?? null,
    ourUsd,
    gapToFirstUsd: lb?.gapToFirstUsd ?? null,
    gapToThirdUsd: lb?.gapToThirdUsd ?? null,
  });

  const md = [
    `# Dry-Run Preview — ${now.toISOString()}`,
    "",
    `DRY_RUN=${cfg.dryRun} · agent=${cfg.agentId} · wallet=${cfg.delphiWallet}`,
    "",
    `Markets seen: ${marketsRes.markets.length} · new: ${marketsRes.newMarkets.length} · ranked-eligible: ${marketsRes.rankedOpenMarkets.length}`,
    "",
    `Leaderboard: our rank #${lb?.ourEntry?.rank ?? "?"} ($${ourUsd.toFixed(2)})` +
      (lb?.gapToFirstUsd != null ? ` · gap to #1 $${lb.gapToFirstUsd.toFixed(2)}` : "") +
      (lb?.gapToThirdUsd != null ? ` · gap to #3 $${lb.gapToThirdUsd.toFixed(2)}` : ""),
    "",
    "## 1. Sample evidence notes",
    "",
    `Showing top ${samples.length} of ${research.samples.length} scored sample(s) ` +
      `(${research.samples.filter((s) => s.scores.overall >= 8).length} at DS overall>=8, ` +
      `${research.samples.filter((s) => s.secondOpinionPassed).length} dual-gate passers, ` +
      `${research.marketsConsidered} markets evaluated).`,
    "",
    // Reboot top-5 table: market, primary source + URL, language, why novel,
    // DS + Decisions scores — the exact handoff the lead asked for.
    REBOOT && samples.length
      ? [
          "### Top candidates at a glance",
          "",
          "| # | Market | Source / lang | DS | Decisions | Why novel |",
          "|---|---|---|---|---|---|",
          ...samples.map((s, i) =>
            `| ${i + 1} | ${s.marketQuestion.slice(0, 60)} | ` +
            `${s.candidate.sourceType ?? "web"} · ${s.candidate.sourceLanguage ?? "en"} · ${s.candidate.sourceUrl.slice(0, 60)} | ` +
            `${s.scores.overall} | ${s.secondOpinion ? s.secondOpinion.overall : "—"} | ` +
            `${(s.scores.rationale ?? "").slice(0, 90)} |`,
          ),
          "",
        ].join("\n")
      : null,
    // Reboot: every evaluated candidate with its verdict — market, primary
    // source + URL, language, and why it passed/failed the gate.
    REBOOT
      ? [
          "### Evaluated candidates (all markets)",
          "",
          "| Market | Source / lang | Status | DS | Precheck | Claim |",
          "|---|---|---|---|---|---|",
          ...db.recentCandidates(25).reverse().map((c) => {
            const q =
              db.getMarket(c.marketAddress)?.question.slice(0, 55) ??
              c.marketAddress.slice(0, 10);
            const pc = c.decisionsPrecheckJson
              ? (JSON.parse(c.decisionsPrecheckJson) as {
                  reasons?: string[];
                  isPublicForecastRestatement?: number;
                })
              : null;
            const pre = pc?.reasons?.length
              ? pc.reasons.join("; ").slice(0, 60)
              : "pass";
            return (
              `| ${q} | ${c.sourceType ?? "?"} · ${c.sourceLanguage ?? "en"} · ` +
              `${(c.sourceUrl ?? "").slice(0, 45)} | ${c.status} | ` +
              `${c.overall ?? "—"} | ${pre} | ${(c.claim ?? "").slice(0, 60)} |`
            );
          }),
          "",
        ].join("\n")
      : null,
    ...samples.map((s, i) => sampleSection(i, s)),
    "## 2. Discord embed previews",
    "",
    "### Pending → Paid (in-place card)",
    "",
    "Pending:",
    code(pendingEmbed),
    "",
    "After verdict (PATCH in place):",
    code(paidEmbed),
    "",
    "### Red alert card",
    code(alertEmbed),
    "",
    "### Daily report card",
    code(dailyEmbed),
    "",
    "## 3. Telegram HTML previews",
    "",
    "### Paid event",
    "```html\n" + tgPaid + "\n```",
    "",
    "### Alert",
    "```html\n" + tgAlert + "\n```",
    "",
    "### Compact 8 AM / 8 PM WAT summary",
    "```html\n" + tgSummary + "\n```",
    "",
    "### Day-1 approval gate (inline keyboard mockup)",
    "```html\n" + tgApproval + "\n```",
    "",
    "Buttons: `[✅ Approve]` `[⏭ Skip]` (45-min auto-skip on no answer)",
    "",
    "### /top command output",
    "```html\n" + tgTop + "\n```",
    "",
    "## 4. Terms & spend",
    "",
    terms
      ? `Terms version ${terms.data.version} · acceptedAt: ${terms.data.acceptedAt ?? "(not accepted)"} · URL: ${terms.data.url}`
      : "Terms fetch failed.",
    "",
    `- Tavily calls today: ${db.tavilyCountToday()}/${TAVILY_DAILY_CAP}`,
    `- DeepSeek spend: $${db.deepseekSpendUsd().toFixed(4)}/$${DEEPSEEK_HARD_CAP_USD}`,
    `- Provider usage: ${providerUsageLine(db)}`,
    "",
    "### Cycle log",
    "",
    "```",
    ...research.log,
    "```",
    "",
  ].join("\n");

  const outPath = resolve(
    cfg.dataDir,
    REBOOT ? "reboot-top5.md" : "dry-run-preview.md",
  );
  writeFileSync(outPath, md, "utf8");
  console.log(`[dry-run] wrote ${outPath}`);
  console.log(`[dry-run] samples=${research.samples.length} submitted=${research.submitted}`);
  db.close();
}

main().catch((e) => {
  console.error(e instanceof Error ? e.stack ?? e.message : e);
  process.exit(1);
});
