import type { Config } from "../config/env.js";
import type { DelphiDb, MarketRow } from "../db/sqlite.js";
import { scoreMarketForRanking } from "../config/scoring.js";
import type { CompetitionMarket, MarketRanking } from "../types.js";
import {
  hasOfficialApiMatch,
  isUsNwsRiverMarket,
  officialApiMatchName,
} from "../sources/officialApis.js";
import {
  detectNativeLanguage,
  matchLocalPrimary,
} from "../sources/recipes/localPrimary.js";

/** HTTP error from a markets.json fetch — carries the status code so the
 * scheduler can back off on 429/5xx instead of tight-looping. */
export class MarketsHttpError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "MarketsHttpError";
  }
}

export interface MarketsFetchResult {
  markets: CompetitionMarket[];
  newMarkets: CompetitionMarket[];
  newlySettledMarkets: CompetitionMarket[];
  rankedOpenMarkets: { market: CompetitionMarket; ranking: MarketRanking }[];
  /** Open US NWS river markets skipped by the forecast-restatement ban. */
  skippedUsNws: number;
  /** ETag from the response — feed back via opts.etag for conditional polls. */
  etag?: string | null;
  /** HTTP 304 — caller keeps its last rankedOpenMarkets. */
  notModified?: boolean;
  /** Live pot-drop / odds-shock events detected on this poll. */
  shockedMarkets: MarketShockEvent[];
}

/**
 * Pot-drop / odds-shock event — a competitor's submission drained judgement
 * pot dollars, or the crowd moved yes-odds by >=5 points. Both are live
 * signals worth an immediate follow-up research pass.
 */
export interface MarketShockEvent {
  market: CompetitionMarket;
  oddsShock: boolean;
  potDrop: boolean;
  oddsDelta: number;
  potDropUsd: number;
  reason: string;
}

/**
 * Compare the pre-upsert row with the new payload: fires only on open,
 * evidence-live markets when |ΔoddsYes| >= 0.05 OR the remaining judgement
 * pot strictly decreased.
 */
export function detectPotDropOrOddsShock(
  prev: {
    oddsYes: number | null;
    potRemainingJudgement: string | null;
  },
  next: CompetitionMarket,
): MarketShockEvent | null {
  if (next.status !== "open" || !next.evidenceOpen) return null;
  const oddsDelta =
    prev.oddsYes !== null ? Math.abs(next.odds.yes - prev.oddsYes) : 0;
  const oddsShock = oddsDelta >= 0.05;
  const potDropMicro =
    prev.potRemainingJudgement !== null
      ? Math.max(
          0,
          Number(prev.potRemainingJudgement) -
            Number(next.potsRemaining.judgement),
        )
      : 0;
  const potDrop = potDropMicro > 0;
  if (!oddsShock && !potDrop) return null;
  const bits: string[] = [];
  if (oddsShock) {
    bits.push(
      `yes odds moved ${(oddsDelta * 100).toFixed(1)}pts (${prev.oddsYes} -> ${next.odds.yes})`,
    );
  }
  if (potDrop) {
    bits.push(
      `judgement pot dropped $${(potDropMicro / 1e6).toFixed(2)} (${prev.potRemainingJudgement} -> ${next.potsRemaining.judgement})`,
    );
  }
  return {
    market: next,
    oddsShock,
    potDrop,
    oddsDelta,
    potDropUsd: potDropMicro / 1e6,
    reason: bits.join("; "),
  };
}

const UA = "cg-research-miner/1.0";

/**
 * ONE consistent open-market ranking rule shared by the market ranker, the
 * calendar sweep, and the /delphi/admin dashboard. Applies remaining-slots,
 * zero-pay-same-source (matching BOTH the expected source type AND the
 * market's first official dataSource host), sniper-window, pot-drop, and
 * learn-multiplier context, plus the alreadySubmitted 0.4x discount, then
 * returns eligible, non-direction-flipped markets sorted by score.
 */
export function rankOpenMarkets(
  db: DelphiDb,
  markets: CompetitionMarket[],
  opts: {
    nowMs?: number;
    submissionsPerMarket?: number;
    newMarketAddresses?: Set<string>;
    potPriorityEnabled?: boolean;
    multiNoteEnabled?: boolean;
  } = {},
): { market: CompetitionMarket; ranking: MarketRanking }[] {
  const nowMs = opts.nowMs ?? Date.now();
  const perMarketLimit = opts.submissionsPerMarket ?? 3;

  // Learn-from-winners calibration: paid-rate adjustment per category once
  // >=3 settled submissions exist (bounded -5..+10 inside the scorer).
  const catPerf = db.categoryPerformance();
  const categoryAdjustmentFor = (cat: string): number => {
    const p = catPerf[cat];
    if (!p || p.settled < 3) return 0;
    return Math.max(-5, Math.min(10, Math.round((p.paidRate - 0.5) * 20)));
  };

  // Release Sniper: markets inside the -15m..+2h poll window right now.
  const sniperSet = new Set(
    db.dueReleaseEntries(nowMs).map((e) => e.marketAddress),
  );

  return markets
    .map((market) => {
      const stored = db.getMarket(market.address);
      const firstSeenMs = stored ? Date.parse(stored.firstSeenAt) : nowMs;
      const totalSubs = db.totalSubmissionsOnMarket(market.address);
      const remaining = Math.max(0, perMarketLimit - totalSubs);
      const lp = matchLocalPrimary(market);
      const expectedSourceType =
        lp?.sourceType ?? officialApiMatchName(market);
      const expectedLang =
        detectNativeLanguage(market)?.lang ?? lp?.sourceLanguage ?? "en";
      const ranking = scoreMarketForRanking(market, {
        nowMs,
        isNewMarket:
          nowMs - firstSeenMs <= 60 * 60 * 1000 &&
          (opts.newMarketAddresses === undefined ||
            opts.newMarketAddresses.has(market.address)),
        hasOfficialApi: hasOfficialApiMatch(market),
        existingAcceptedOnMarket: db.acceptedOnMarket(market.address),
        existingSubmissionsOnMarket: totalSubs,
        hasPendingApproval: db.hasActiveApproval(market.address),
        remainingSlotsOnMarket: remaining,
        categoryAdjustment: categoryAdjustmentFor(market.category),
        potDrop24hUsd: db.potDropUsd(market.address, nowMs) ?? 0,
        isUsNwsRiver: isUsNwsRiverMarket(market),
        sniperWindowActive: sniperSet.has(market.address),
        learnMultiplier: db.learnMultiplier(
          expectedSourceType,
          expectedLang,
          market.category,
        ),
        alreadySubmitted: totalSubs > 0,
        potPriorityEnabled: opts.potPriorityEnabled,
        multiNoteEnabled: opts.multiNoteEnabled,
      });
      return { market, ranking };
    })
    // Markets whose direction flipped on new evidence are locked out.
    .filter((r) => r.ranking.eligible && !db.isDirectionFlipped(r.market.address))
    .sort((a, b) => b.ranking.score - a.ranking.score);
}

export async function fetchAndStoreMarkets(
  db: DelphiDb,
  cfg: Config,
  opts: {
    fetchFn?: typeof fetch;
    submissionsPerMarket?: number;
    /** Send If-None-Match — returns notModified:true on HTTP 304. */
    etag?: string;
  } = {},
): Promise<MarketsFetchResult> {
  const fetchFn = opts.fetchFn ?? fetch;
  const headers: Record<string, string> = {
    "User-Agent": UA,
    Accept: "application/json",
  };
  if (opts.etag) headers["If-None-Match"] = opts.etag;
  const res = await fetchFn(`${cfg.competitionSiteUrl}/markets.json`, {
    headers,
    signal: AbortSignal.timeout(20_000),
  });
  if (res.status === 304) {
    // Conditional poll — zero parsing, zero DB writes; caller keeps the
    // last rankedOpenMarkets snapshot.
    return {
      markets: [],
      newMarkets: [],
      newlySettledMarkets: [],
      rankedOpenMarkets: [],
      skippedUsNws: 0,
      shockedMarkets: [],
      etag: res.headers.get("etag") ?? opts.etag ?? null,
      notModified: true,
    };
  }
  if (!res.ok)
    throw new MarketsHttpError(
      res.status,
      `markets.json fetch failed: HTTP ${res.status}`,
    );
  const markets = (await res.json()) as CompetitionMarket[];
  const etag = res.headers.get("etag");

  const newMarkets: CompetitionMarket[] = [];
  const newlySettledMarkets: CompetitionMarket[] = [];
  const shockedMarkets: MarketShockEvent[] = [];
  const perMarketLimit = opts.submissionsPerMarket ?? 3;
  const nowMs = Date.now();

  for (const m of markets) {
    const {
      inserted,
      becameSettled,
      prevOddsYes,
      prevPotRemainingJudgement,
    } = db.upsertMarket(m);
    if (inserted) newMarkets.push(m);
    if (becameSettled) newlySettledMarkets.push(m);
    if (!inserted) {
      const shock = detectPotDropOrOddsShock(
        { oddsYes: prevOddsYes, potRemainingJudgement: prevPotRemainingJudgement },
        m,
      );
      if (shock) shockedMarkets.push(shock);
    }
    // 15-min pot tracker snapshot for every open market.
    if (m.status === "open") db.insertMarketSnapshot(m);
  }

  // One shared ranking rule — same scorer the calendar sweep and the
  // /delphi/admin dashboard consume via rankOpenMarkets.
  const rankedOpenMarkets = rankOpenMarkets(db, markets, {
    nowMs,
    submissionsPerMarket: perMarketLimit,
    newMarketAddresses: new Set(newMarkets.map((m) => m.address)),
    potPriorityEnabled: cfg.potPriorityEnabled,
    multiNoteEnabled: cfg.multiNoteEnabled,
  });

  const skippedUsNws = markets.filter(
    (m) => m.status === "open" && isUsNwsRiverMarket(m),
  ).length;

  return {
    markets,
    newMarkets,
    newlySettledMarkets,
    rankedOpenMarkets,
    skippedUsNws,
    shockedMarkets,
    etag,
    notModified: false,
  };
}
