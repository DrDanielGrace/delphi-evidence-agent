import type { Config } from "../config/env.js";
import type { DelphiDb, LeaderboardEntry, LeaderboardSnapshot } from "../db/sqlite.js";

const UA = "cg-research-miner/1.0";

export interface LeaderboardResult {
  snapshot: LeaderboardSnapshot;
  rankDelta: number | null; // positive = we climbed
  settlementDeltaUsd: number | null; // change in our confirmed value since last snapshot
  top5: LeaderboardEntry[];
  ourEntry: LeaderboardEntry | null;
  gapToFirstUsd: number | null;
  gapToThirdUsd: number | null;
}

/** Decode all `self.__next_f.push([1,"..."])` string chunks out of the RSC payload. */
export function decodeRscChunks(html: string): string {
  const re = /self\.__next_f\.push\(\[1,"((?:[^"\\]|\\.)*)"\]\)/g;
  let out = "";
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    try {
      out += JSON.parse('"' + m[1] + '"') as string;
    } catch {
      /* skip undecodable chunk */
    }
  }
  return out;
}

/** Extract a balanced `{...}` JSON object starting at openIdx, skipping string literals. */
function extractBalancedObject(text: string, openIdx: number): string | null {
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = openIdx; i < text.length; i++) {
    const c = text[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === "\\") esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === "{") depth++;
    else if (c === "}") {
      depth--;
      if (depth === 0) return text.slice(openIdx, i + 1);
    }
  }
  return null;
}

/** Walk backward from keyIdx to the `{` that opens the object containing it. */
function findEnclosingBraceStart(text: string, keyIdx: number): number {
  let depth = 0;
  for (let i = keyIdx - 1; i >= 0; i--) {
    const c = text[i];
    if (c === "}") depth++;
    else if (c === "{") {
      if (depth === 0) return i;
      depth--;
    }
  }
  return -1;
}

/**
 * Finds every JSON object containing both `wallet` and `confirmedValue`
 * in decoded RSC text, deduped by wallet, sorted by rank/confirmedValue.
 */
export function extractStandingsEntries(decoded: string): LeaderboardEntry[] {
  const byWallet = new Map<string, LeaderboardEntry>();
  const keyRe = /"confirmedValue"/g;
  let m: RegExpExecArray | null;

  while ((m = keyRe.exec(decoded)) !== null) {
    // Try the innermost object first, then walk outward one level if needed.
    let start = findEnclosingBraceStart(decoded, m.index);
    for (let hop = 0; hop < 3 && start >= 0; hop++) {
      const raw = extractBalancedObject(decoded, start);
      if (!raw) break;
      try {
        const obj = JSON.parse(raw) as Record<string, unknown>;
        const wallet = obj.wallet ?? obj.address;
        const value = obj.confirmedValue ?? obj.confirmed_value;
        if (typeof wallet === "string" && value !== undefined) {
          if (!byWallet.has(wallet.toLowerCase())) {
            const label =
              (obj.displayName as string) ??
              (obj.name as string) ??
              (obj.label as string) ??
              (obj.ensName as string) ??
              undefined;
            const jb = obj.judgementBounties ?? obj.judgement_bounties;
            const sb = obj.settlementBountiesPaid ?? obj.settlement_bounties_paid;
            byWallet.set(wallet.toLowerCase(), {
              rank: Number(obj.rank) || 0,
              wallet,
              label,
              confirmedValue: String(value),
              judgementBounties: jb !== undefined ? String(jb) : undefined,
              settlementBountiesPaid: sb !== undefined ? String(sb) : undefined,
            });
          }
          break;
        }
      } catch {
        /* not a clean JSON object — try the parent */
      }
      start = findEnclosingBraceStart(decoded, start);
    }
  }

  const entries = [...byWallet.values()];
  const numeric = (e: LeaderboardEntry) => {
    const n = Number(e.confirmedValue);
    return Number.isFinite(n) ? n : 0;
  };
  // Prefer explicit rank when present, else confirmedValue descending.
  const allRanked = entries.every((e) => e.rank > 0);
  entries.sort((a, b) =>
    allRanked ? a.rank - b.rank : numeric(b) - numeric(a),
  );
  entries.forEach((e, i) => {
    if (!e.rank) e.rank = i + 1;
  });
  return entries;
}

export function computeLeaderboard(
  entries: LeaderboardEntry[],
  ourWallet: string,
): {
  top5: LeaderboardEntry[];
  ourEntry: LeaderboardEntry | null;
  gapToFirstUsd: number | null;
  gapToThirdUsd: number | null;
} {
  const top5 = entries.slice(0, 5);
  const ourEntry =
    entries.find((e) => e.wallet.toLowerCase() === ourWallet.toLowerCase()) ?? null;
  const usd = (e: LeaderboardEntry | undefined) =>
    e ? Number(e.confirmedValue) / 1e6 : null;
  const ours = ourEntry ? Number(ourEntry.confirmedValue) : null;
  return {
    top5,
    ourEntry,
    gapToFirstUsd:
      ours !== null && entries.length >= 1
        ? (Number(entries[0].confirmedValue) - ours) / 1e6
        : null,
    gapToThirdUsd:
      ours !== null && entries.length >= 3
        ? (Number(entries[2].confirmedValue) - ours) / 1e6
        : null,
  };
}

export async function fetchLeaderboard(
  db: DelphiDb,
  cfg: Config,
  opts: { fetchFn?: typeof fetch } = {},
): Promise<LeaderboardResult> {
  const fetchFn = opts.fetchFn ?? fetch;
  const res = await fetchFn(cfg.competitionSiteUrl, {
    headers: { "User-Agent": UA, Accept: "text/html" },
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`leaderboard fetch failed: HTTP ${res.status}`);
  const html = await res.text();
  const decoded = decodeRscChunks(html);
  const entries = extractStandingsEntries(decoded);
  const { top5, ourEntry, gapToFirstUsd, gapToThirdUsd } = computeLeaderboard(
    entries,
    cfg.delphiWallet,
  );

  const prev = db.latestLeaderboardSnapshot();
  const snapshot: LeaderboardSnapshot = {
    capturedAt: new Date().toISOString(),
    ourRank: ourEntry?.rank ?? null,
    ourConfirmedValue: ourEntry?.confirmedValue ?? null,
    ourJudgementBounties: ourEntry?.judgementBounties ?? null,
    ourSettlementBounties: ourEntry?.settlementBountiesPaid ?? null,
    // Keep the Top 10 — Leader Spy correlates their hour-over-hour
    // earnings jumps against judgement-pot drops.
    top: entries.slice(0, 10),
  };
  db.saveLeaderboardSnapshot(snapshot);

  const rankDelta =
    prev?.ourRank != null && snapshot.ourRank != null
      ? prev.ourRank - snapshot.ourRank // positive = climbed
      : null;
  const settlementDeltaUsd =
    prev?.ourConfirmedValue != null && snapshot.ourConfirmedValue != null
      ? (Number(snapshot.ourConfirmedValue) - Number(prev.ourConfirmedValue)) / 1e6
      : null;

  return {
    snapshot,
    rankDelta,
    settlementDeltaUsd,
    top5,
    ourEntry,
    gapToFirstUsd,
    gapToThirdUsd,
  };
}

/**
 * Leader Spy — correlates hour-over-hour top-10 leader earnings jumps
 * with judgement-pot drops in `market_snapshots` over the same window,
 * recording `leader_spy_signals` rows. Those signals feed market (+140)
 * and category (+15) ranking boosts and force `potDropping` so the
 * prompts demand a DIFFERENT official angle (never a copy).
 *
 * Returns the number of new signals recorded.
 */
export function correlateLeaderSpy(db: DelphiDb): number {
  const prev = db.previousLeaderboardSnapshot();
  const cur = db.latestLeaderboardSnapshot();
  if (!prev || !cur || cur.capturedAt <= prev.capturedAt) return 0;

  // Leaders whose confirmed value grew since the previous snapshot.
  const prevByWallet = new Map(
    (prev.top ?? []).map((e) => [e.wallet.toLowerCase(), e]),
  );
  const jumps = (cur.top ?? [])
    .map((e) => {
      const before = prevByWallet.get(e.wallet.toLowerCase());
      const deltaUsd =
        before && before.confirmedValue
          ? (Number(e.confirmedValue) - Number(before.confirmedValue)) / 1e6
          : 0;
      return {
        wallet: e.wallet,
        label: e.label,
        deltaUsd: Math.max(0, deltaUsd),
      };
    })
    .filter((j) => j.deltaUsd > 0);
  const totalJumpUsd = jumps.reduce((s, j) => s + j.deltaUsd, 0);
  if (totalJumpUsd <= 0) return 0;

  // Markets whose judgement pot dropped inside the same ~1h window.
  const drops = db.potDropsSince(prev.capturedAt);
  let n = 0;
  for (const d of drops) {
    const market = db.getMarket(d.marketAddress);
    db.insertLeaderSpySignal({
      marketAddress: d.marketAddress,
      category: market?.category,
      potDropUsd: d.dropUsd,
      leaderJumpUsd: totalJumpUsd,
      leaders: jumps,
    });
    n++;
  }
  return n;
}
