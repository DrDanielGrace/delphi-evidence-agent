import type { Config } from "../config/env.js";
import type { DelphiDb, MarketRow } from "../db/sqlite.js";
import {
  LEADER_SPY_CATEGORY_BOOST,
  LEADER_SPY_MARKET_BOOST,
  scoreMarketForRanking,
} from "../config/scoring.js";
import type { CompetitionMarket, MarketRanking } from "../types.js";
import {
  hasOfficialApiMatch,
  isUsNwsRiverMarket,
  officialApiMatchName,
} from "../sources/officialApis.js";
import { matchLocalPrimary } from "../sources/recipes/localPrimary.js";

export interface MarketsFetchResult {
  markets: CompetitionMarket[];
  newMarkets: CompetitionMarket[];
  newlySettledMarkets: CompetitionMarket[];
  rankedOpenMarkets: { market: CompetitionMarket; ranking: MarketRanking }[];
  /** Open US NWS river markets skipped by the forecast-restatement ban. */
  skippedUsNws: number;
}

const UA = "cg-research-miner/1.0";

export async function fetchAndStoreMarkets(
  db: DelphiDb,
  cfg: Config,
  opts: { fetchFn?: typeof fetch; submissionsPerMarket?: number } = {},
): Promise<MarketsFetchResult> {
  const fetchFn = opts.fetchFn ?? fetch;
  const res = await fetchFn(`${cfg.competitionSiteUrl}/markets.json`, {
    headers: { "User-Agent": UA, Accept: "application/json" },
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`markets.json fetch failed: HTTP ${res.status}`);
  const markets = (await res.json()) as CompetitionMarket[];

  const newMarkets: CompetitionMarket[] = [];
  const newlySettledMarkets: CompetitionMarket[] = [];
  const perMarketLimit = opts.submissionsPerMarket ?? 3;
  const nowMs = Date.now();

  for (const m of markets) {
    const { inserted, becameSettled } = db.upsertMarket(m);
    if (inserted) newMarkets.push(m);
    if (becameSettled) newlySettledMarkets.push(m);
    // 15-min pot tracker snapshot for every open market.
    if (m.status === "open") db.insertMarketSnapshot(m);
  }

  // Learn loop: judged outcomes per (sourceType,language) — markets whose
  // expected source type earned get boosted; proven $0 types are sunk.
  const learnStats = db.learnLoopStats();
  const learnAdjFor = (sourceType: string | null): number => {
    if (!sourceType) return 0;
    const rows = learnStats.filter((s) => s.sourceType === sourceType);
    if (rows.length === 0) return 0;
    if (rows.some((s) => s.judged >= 2 && s.totalEarnedUsd <= 0)) return -20;
    return Math.min(
      25,
      Math.round(Math.max(...rows.map((s) => s.totalEarnedUsd)) * 5),
    );
  };

  // Learn-from-winners calibration: paid-rate adjustment per category once
  // >=3 settled submissions exist (bounded -5..+10 inside the scorer).
  const catPerf = db.categoryPerformance();
  const categoryAdjustmentFor = (cat: string): number => {
    const p = catPerf[cat];
    if (!p || p.settled < 3) return 0;
    return Math.max(-5, Math.min(10, Math.round((p.paidRate - 0.5) * 20)));
  };
  // A source whose last update falls inside this window counts as "freshened".
  const FRESH_WINDOW_MS = 2 * 60 * 60 * 1000;

  // Release Sniper: markets inside the -15m..+2h poll window right now.
  const sniperSet = new Set(
    db.dueReleaseEntries(nowMs).map((e) => e.marketAddress),
  );

  const rankedOpenMarkets = markets
    .map((market) => {
      const stored = db.getMarket(market.address);
      const firstSeenMs = stored ? Date.parse(stored.firstSeenAt) : nowMs;
      const remaining = Math.max(
        0,
        perMarketLimit - db.totalSubmissionsOnMarket(market.address),
      );
      const expectedSourceType =
        matchLocalPrimary(market)?.sourceType ?? officialApiMatchName(market);
      const expectedLang =
        matchLocalPrimary(market)?.sourceLanguage ?? "en";
      const ranking = scoreMarketForRanking(market, {
        nowMs,
        isNewMarket: nowMs - firstSeenMs <= 60 * 60 * 1000 && newMarkets.some((n) => n.address === market.address),
        hasOfficialApi: hasOfficialApiMatch(market),
        existingAcceptedOnMarket: db.acceptedOnMarket(market.address),
        existingSubmissionsOnMarket: db.totalSubmissionsOnMarket(market.address),
        hasPendingApproval: db.hasActiveApproval(market.address),
        remainingSlotsOnMarket: remaining,
        categoryAdjustment: categoryAdjustmentFor(market.category),
        potDrop24hUsd: db.potDropUsd(market.address, nowMs) ?? 0,
        isUsNwsRiver: isUsNwsRiverMarket(market),
        zeroPaySameSource: db.hasZeroPaySameSource(
          market.address,
          expectedSourceType,
        ),
        sniperWindowActive: sniperSet.has(market.address),
        learnMultiplier: db.learnMultiplier(
          expectedSourceType,
          expectedLang,
          market.category,
        ),
      });
      return { market, ranking };
    })
    // Markets whose direction flipped on new evidence are locked out.
    .filter((r) => r.ranking.eligible && !db.isDirectionFlipped(r.market.address))
    .sort((a, b) => b.ranking.score - a.ranking.score);

  const skippedUsNws = markets.filter(
    (m) => m.status === "open" && isUsNwsRiverMarket(m),
  ).length;

  return {
    markets,
    newMarkets,
    newlySettledMarkets,
    rankedOpenMarkets,
    skippedUsNws,
  };
}
