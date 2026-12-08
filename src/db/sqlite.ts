import Database from "better-sqlite3";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { CompetitionMarket, Direction, ScoreCandidate } from "../types.js";
import { parseSettledOutcome } from "../types.js";
import { extractTargetInstants } from "../sources/apiHelpers.js";
import { isNearDuplicateText } from "../utils/sanitize.js";
import {
  computeDailyBudget,
  QUOTA_SPECS,
  type QuotaMode,
  type QuotaProvider,
  type QuotaReservationResult,
  type QuotaSpec,
} from "../llm/quota.js";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS markets (
  address TEXT PRIMARY KEY,
  question TEXT NOT NULL,
  category TEXT NOT NULL,
  category_label TEXT,
  status TEXT NOT NULL,
  evidence_open INTEGER NOT NULL,
  evidence_cutoff_at TEXT,
  closes_at TEXT,
  listed_at TEXT,
  market_tier TEXT,
  odds_yes REAL,
  odds_no REAL,
  pot_judgement TEXT,
  pot_settlement TEXT,
  pot_remaining_judgement TEXT,
  pot_remaining_settlement TEXT,
  data_sources TEXT,
  resolution_criteria TEXT,
  delphi_url TEXT,
  wave INTEGER,
  settled TEXT,
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  chosen_direction TEXT,
  raw_json TEXT
);

CREATE TABLE IF NOT EXISTS search_cache (
  query TEXT NOT NULL,
  source TEXT NOT NULL,
  results_json TEXT NOT NULL,
  fetched_at TEXT NOT NULL,
  PRIMARY KEY (query, source)
);

CREATE TABLE IF NOT EXISTS candidates (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  market_address TEXT NOT NULL,
  claim TEXT,
  direction TEXT,
  source_url TEXT,
  source_title TEXT,
  note TEXT,
  status TEXT NOT NULL DEFAULT 'scored',
  novelty REAL,
  relevance REAL,
  source_strength REAL,
  overall REAL,
  contradicts_strong_odds INTEGER,
  safety_passed INTEGER,
  verdict_prediction TEXT,
  rationale TEXT,
  queue_priority REAL DEFAULT 0,
  attachment_path TEXT,
  source_type TEXT,
  source_language TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS submissions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  delphi_id TEXT,
  candidate_id INTEGER,
  market_address TEXT NOT NULL,
  direction TEXT,
  note TEXT,
  status TEXT NOT NULL DEFAULT 'queued',
  verdict TEXT,
  bounty_amount TEXT,
  zero_pay_reason TEXT,
  settlement_up_to TEXT,
  discord_message_id TEXT,
  source_type TEXT,
  source_language TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  judged_at TEXT,
  predicted_overall REAL,
  raw_json TEXT
);

-- 15-min pot tracker: every open market's pot/odds per fetch cycle.
CREATE TABLE IF NOT EXISTS market_snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  captured_at TEXT NOT NULL,
  market_address TEXT NOT NULL,
  judgement_remaining TEXT,
  settlement_remaining TEXT,
  odds_yes REAL,
  listed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_market_snapshots_addr_time
  ON market_snapshots (market_address, captured_at);

CREATE TABLE IF NOT EXISTS leaderboard_snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  captured_at TEXT NOT NULL,
  our_rank INTEGER,
  our_confirmed_value TEXT,
  our_judgement_bounties TEXT,
  our_settlement_bounties TEXT,
  top_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS api_usage (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  service TEXT NOT NULL,
  used_at TEXT NOT NULL,
  utc_day TEXT NOT NULL,
  tokens_input INTEGER DEFAULT 0,
  tokens_output INTEGER DEFAULT 0,
  cached_input INTEGER DEFAULT 0,
  cost_usd REAL DEFAULT 0,
  meta TEXT
);

CREATE TABLE IF NOT EXISTS bot_state (
  key TEXT PRIMARY KEY,
  value TEXT,
  updated_at TEXT
);

CREATE TABLE IF NOT EXISTS watched_sources (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  market_address TEXT NOT NULL,
  url TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'page',
  alternate_urls_json TEXT,
  etag TEXT,
  last_modified TEXT,
  last_hash TEXT,
  last_checked_at TEXT,
  last_changed_at TEXT,
  change_count INTEGER DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  UNIQUE(market_address, url)
);
CREATE TABLE IF NOT EXISTS rejected_urls (
  url TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  reason TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (url, content_hash)
);
CREATE TABLE IF NOT EXISTS host_pacing (
  host TEXT PRIMARY KEY,
  interval_ms INTEGER NOT NULL DEFAULT 120000,
  clean_since_ms INTEGER,
  hold_until_ms INTEGER DEFAULT 0,
  burst_tolerant INTEGER NOT NULL DEFAULT 0,
  last_cause TEXT,
  first_blocked_at INTEGER,
  recovered_at INTEGER,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS prewritten_drafts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  market_address TEXT NOT NULL,
  direction TEXT NOT NULL,
  draft_text TEXT NOT NULL,
  source_url TEXT,
  status TEXT NOT NULL DEFAULT 'prepared',
  scheduled_utc TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(market_address, direction)
);
CREATE TABLE IF NOT EXISTS url_cache (
  url TEXT PRIMARY KEY,
  text TEXT NOT NULL,
  fetched_at TEXT NOT NULL
);

-- Fact-check cache: binary resolution-criteria verdicts per claim+market.
CREATE TABLE IF NOT EXISTS fact_check_cache (
  key TEXT PRIMARY KEY,
  score REAL NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS source_freshness (
  market_address TEXT NOT NULL,
  fetcher TEXT NOT NULL,
  last_updated_utc TEXT NOT NULL,
  checked_at TEXT NOT NULL,
  payload_hash TEXT,
  PRIMARY KEY (market_address, fetcher)
);

CREATE TABLE IF NOT EXISTS query_plan_cache (
  market_address TEXT PRIMARY KEY,
  plan_json TEXT NOT NULL,
  source TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS pending_approvals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  candidate_id INTEGER,
  market_address TEXT NOT NULL,
  direction TEXT,
  note TEXT,
  summary TEXT,
  links_json TEXT,
  file_path TEXT,
  file_essential INTEGER DEFAULT 1,
  ds_score_json TEXT,
  so_score_json TEXT,
  so_provider TEXT,
  telegram_message_id TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

-- Release Sniper: scheduled official releases/decisions per open market.
CREATE TABLE IF NOT EXISTS release_calendar (
  market_address TEXT PRIMARY KEY,
  event_type TEXT,
  scheduled_utc TEXT,
  official_url TEXT,
  description TEXT,
  last_polled_at TEXT,
  last_content_hash TEXT,
  triggered INTEGER DEFAULT 0
);

-- Leader Spy: leader earnings jumps correlated with judgement-pot drops.
CREATE TABLE IF NOT EXISTS leader_spy_signals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  captured_at TEXT NOT NULL,
  market_address TEXT NOT NULL,
  category TEXT,
  pot_drop_usd REAL,
  leader_jump_usd REAL,
  leaders_json TEXT
);

-- SubQ shadow mode: fire-and-forget comparison rows (never gates submits).
CREATE TABLE IF NOT EXISTS subq_shadow_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at TEXT NOT NULL,
  task TEXT NOT NULL,
  market_address TEXT,
  valid_json INTEGER NOT NULL,
  latency_ms INTEGER NOT NULL,
  agreed INTEGER,
  gate_passed INTEGER,
  current_gate_passed INTEGER,
  error TEXT
);
`;

function nowIso(): string {
  return new Date().toISOString();
}

function utcDay(d = new Date()): string {
  return d.toISOString().slice(0, 10);
}

export interface MarketRow extends CompetitionMarket {
  firstSeenAt: string;
  lastSeenAt: string;
  chosenDirection: Direction | null;
}

export interface SubmissionRecord {
  id: number;
  delphiId: string | null;
  candidateId: number | null;
  marketAddress: string;
  direction: Direction | null;
  note: string | null;
  status: string;
  verdict: string | null;
  bountyAmount: string | null;
  zeroPayReason: string | null;
  settlementUpTo: string | null;
  discordMessageId: string | null;
  createdAt: string;
  updatedAt: string;
  judgedAt: string | null;
  predictedOverall: number | null;
  sourceType: string | null;
  sourceLanguage: string | null;
}

export interface LeaderboardEntry {
  rank: number;
  wallet: string;
  label?: string;
  confirmedValue: string; // base units
  judgementBounties?: string; // base units
  settlementBountiesPaid?: string; // base units
}

export interface WatchedSourceRow {
  id: number;
  market_address: string;
  url: string;
  kind: string;
  alternate_urls_json: string | null;
  etag: string | null;
  last_modified: string | null;
  last_hash: string | null;
  last_checked_at: string | null;
  last_changed_at: string | null;
  change_count: number;
  active: number;
  created_at: string;
}

export interface HostPacingRow {
  host: string;
  interval_ms: number;
  clean_since_ms: number | null;
  hold_until_ms: number;
  burst_tolerant: number;
  last_cause: string | null;
  first_blocked_at: number | null;
  recovered_at: number | null;
  updated_at: string;
}

export interface PrewrittenDraftRow {
  id: number;
  market_address: string;
  direction: Direction;
  draft_text: string;
  source_url: string | null;
  status: string;
  scheduled_utc: string | null;
  created_at: string;
  updated_at: string;
}

export interface PendingApprovalRow {
  id: number;
  candidateId: number | null;
  marketAddress: string;
  direction: Direction | null;
  note: string | null;
  summary: string | null;
  links: string[];
  filePath: string | null;
  fileEssential: boolean;
  dsScore: ScoreCandidate | null;
  soScore: ScoreCandidate | null;
  soProvider: string | null;
  telegramMessageId: string | null;
  status: string;
  createdAt: string;
  expiresAt: string;
}

export interface LeaderboardSnapshot {
  capturedAt: string;
  ourRank: number | null;
  ourConfirmedValue: string | null;
  ourJudgementBounties?: string | null;
  ourSettlementBounties?: string | null;
  top: LeaderboardEntry[];
}

/** Per-market rejected-URL memory window — a URL that failed a gate for one
 *  market is skipped (never re-fetched/re-checked) for this long. */
export const REJECTED_URL_TTL_MS = 6 * 3600 * 1000;

/** Official live API/feed sources — every fresh dated reading is a NEW
 *  datapoint, so the $0-same-source yield guard never treats them as
 *  repeats of an earlier judged reading. */
export function isOfficialLiveFeedSource(
  sourceType?: string | null,
  sourceUrl?: string | null,
): boolean {
  if (
    sourceType &&
    /^(?:elexon|caiso|ree|metar|usdm|wikipedia|swpc|official[-_]api|grid[-_]tso|github[-_]api)/i.test(
      sourceType.trim(),
    )
  ) {
    return true;
  }
  if (sourceUrl) {
    try {
      const h = new URL(sourceUrl).hostname.toLowerCase().replace(/^www\./, "");
      if (
        /^(?:data\.elexon\.co\.uk|oasis\.caiso\.com|caiso\.com|apidatos\.ree\.es|aviationweather\.gov|usdmdataservices\.unl\.edu|droughtmonitor\.unl\.edu|en\.wikipedia\.org|services\.swpc\.noaa\.gov|api\.github\.com)$/i.test(
          h,
        )
      ) {
        return true;
      }
    } catch {
      /* malformed url */
    }
  }
  return false;
}

export class DelphiDb {
  private db: Database.Database;

  constructor(path: string) {
    if (path !== ":memory:") {
      mkdirSync(dirname(resolve(path)), { recursive: true });
    }
    this.db = new Database(path);
    this.db.pragma("journal_mode = WAL");
    this.db.exec(SCHEMA);
    this.migrate();
  }

  private migrate(): void {
    const cols = this.db
      .prepare("SELECT name FROM pragma_table_info('leaderboard_snapshots')")
      .all() as { name: string }[];
    const have = new Set(cols.map((c) => c.name));
    if (!have.has("our_judgement_bounties")) {
      this.db.exec(
        "ALTER TABLE leaderboard_snapshots ADD COLUMN our_judgement_bounties TEXT",
      );
    }
    if (!have.has("our_settlement_bounties")) {
      this.db.exec(
        "ALTER TABLE leaderboard_snapshots ADD COLUMN our_settlement_bounties TEXT",
      );
    }
    const mCols = this.db
      .prepare("SELECT name FROM pragma_table_info('markets')")
      .all() as { name: string }[];
    if (!mCols.some((c) => c.name === "chosen_direction")) {
      this.db.exec("ALTER TABLE markets ADD COLUMN chosen_direction TEXT");
    }
    const cCols = this.db
      .prepare("SELECT name FROM pragma_table_info('candidates')")
      .all() as { name: string }[];
    if (!cCols.some((c) => c.name === "attachment_path")) {
      this.db.exec("ALTER TABLE candidates ADD COLUMN attachment_path TEXT");
    }
    const subCols = this.db
      .prepare("SELECT name FROM pragma_table_info('submissions')")
      .all() as { name: string }[];
    if (!subCols.some((c) => c.name === "direction_vs_odds")) {
      this.db.exec("ALTER TABLE submissions ADD COLUMN direction_vs_odds TEXT");
    }
    if (!mCols.some((c) => c.name === "direction_flipped")) {
      this.db.exec("ALTER TABLE markets ADD COLUMN direction_flipped INTEGER DEFAULT 0");
    }
    for (const col of [
      "decisions_precheck_json TEXT",
      "second_opinion_provider TEXT",
      "second_opinion_overall REAL",
      "second_opinion_json TEXT",
      "source_type TEXT",
      "source_language TEXT",
      "our_prob_yes REAL",
      "settlement_edge REAL",
      "queue_flag TEXT",
      "block_reason TEXT",
      "idempotency_key TEXT",
      "expected_move_nats REAL",
      "qualify_mode INTEGER DEFAULT 0",
      "checker_provider TEXT",
    ]) {
      if (!cCols.some((c) => c.name === col.split(" ")[0])) {
        this.db.exec(`ALTER TABLE candidates ADD COLUMN ${col}`);
      }
    }
    if (!mCols.some((c) => c.name === "last_researched_at")) {
      this.db.exec("ALTER TABLE markets ADD COLUMN last_researched_at TEXT");
    }
    if (!mCols.some((c) => c.name === "last_no_new_at")) {
      this.db.exec("ALTER TABLE markets ADD COLUMN last_no_new_at TEXT");
    }
    const rcCols = this.db
      .prepare("SELECT name FROM pragma_table_info('release_calendar')")
      .all() as { name: string }[];
    if (!rcCols.some((c) => c.name === "window_before_min")) {
      this.db.exec(
        "ALTER TABLE release_calendar ADD COLUMN window_before_min INTEGER DEFAULT 15",
      );
    }
    if (!rcCols.some((c) => c.name === "window_after_min")) {
      this.db.exec(
        "ALTER TABLE release_calendar ADD COLUMN window_after_min INTEGER DEFAULT 120",
      );
    }
    if (!rcCols.some((c) => c.name === "results_only")) {
      this.db.exec(
        "ALTER TABLE release_calendar ADD COLUMN results_only INTEGER DEFAULT 0",
      );
    }
    if (!rcCols.some((c) => c.name === "window_start_utc")) {
      this.db.exec(
        "ALTER TABLE release_calendar ADD COLUMN window_start_utc TEXT",
      );
    }
    if (!rcCols.some((c) => c.name === "window_end_utc")) {
      this.db.exec(
        "ALTER TABLE release_calendar ADD COLUMN window_end_utc TEXT",
      );
    }
    if (!rcCols.some((c) => c.name === "cutoff_utc")) {
      this.db.exec("ALTER TABLE release_calendar ADD COLUMN cutoff_utc TEXT");
    }
    if (!rcCols.some((c) => c.name === "snipe_mode")) {
      this.db.exec(
        "ALTER TABLE release_calendar ADD COLUMN snipe_mode TEXT DEFAULT 'release'",
      );
    }
    const sfCols = this.db
      .prepare("SELECT name FROM pragma_table_info('source_freshness')")
      .all() as { name: string }[];
    if (!sfCols.some((c) => c.name === "payload_hash")) {
      this.db.exec(
        "ALTER TABLE source_freshness ADD COLUMN payload_hash TEXT",
      );
    }
    const sCols = this.db
      .prepare("SELECT name FROM pragma_table_info('submissions')")
      .all() as { name: string }[];
    for (const col of [
      "second_opinion_provider TEXT",
      "second_opinion_overall REAL",
      "second_opinion_json TEXT",
      "source_type TEXT",
      "source_language TEXT",
      "qualify_mode INTEGER DEFAULT 0",
      "market_category TEXT",
    ]) {
      if (!sCols.some((c) => c.name === col.split(" ")[0])) {
        this.db.exec(`ALTER TABLE submissions ADD COLUMN ${col}`);
      }
    }
    // Backfill categories onto older submission rows from their market.
    this.db.exec(
      `UPDATE submissions SET market_category = (
         SELECT category FROM markets WHERE markets.address = submissions.market_address
       ) WHERE market_category IS NULL`,
    );
  }

  close(): void {
    this.db.close();
  }

  // ---------- bot_state ----------

  getState(key: string): string | null {
    const row = this.db
      .prepare("SELECT value FROM bot_state WHERE key = ?")
      .get(key) as { value: string | null } | undefined;
    return row?.value ?? null;
  }

  setState(key: string, value: string): void {
    this.db
      .prepare(
        `INSERT INTO bot_state (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(key, value, nowIso());
  }

  // ---------- markets ----------

  /**
   * Upserts a market. Returns whether the row is brand-new (first time seen)
   * and whether it transitioned to a settled/closed state in this update.
   */
  upsertMarket(m: CompetitionMarket): {
    inserted: boolean;
    becameSettled: boolean;
    prevOddsYes: number | null;
    prevPotRemainingJudgement: string | null;
  } {
    const existing = this.db
      .prepare(
        "SELECT status, settled, first_seen_at, odds_yes, pot_remaining_judgement FROM markets WHERE address = ?",
      )
      .get(m.address) as
      | {
          status: string;
          settled: string | null;
          first_seen_at: string;
          odds_yes: number | null;
          pot_remaining_judgement: string | null;
        }
      | undefined;

    const now = nowIso();
    const outcome = parseSettledOutcome(m.settled);
    const isSettled =
      outcome !== null || m.status === "settled" || m.status === "closed";
    const wasSettled = existing
      ? existing.settled !== null ||
        existing.status === "settled" ||
        existing.status === "closed"
      : false;

    this.db
      .prepare(
        `INSERT INTO markets (
          address, question, category, category_label, status, evidence_open,
          evidence_cutoff_at, closes_at, listed_at, market_tier, odds_yes, odds_no,
          pot_judgement, pot_settlement, pot_remaining_judgement, pot_remaining_settlement,
          data_sources, resolution_criteria, delphi_url, wave, settled,
          first_seen_at, last_seen_at, raw_json
        ) VALUES (
          @address, @question, @category, @categoryLabel, @status, @evidenceOpen,
          @evidenceCutoffAt, @closesAt, @listedAt, @marketTier, @oddsYes, @oddsNo,
          @potJudgement, @potSettlement, @potRemJudgement, @potRemSettlement,
          @dataSources, @resolutionCriteria, @delphiUrl, @wave, @settled,
          @firstSeenAt, @lastSeenAt, @rawJson
        )
        ON CONFLICT(address) DO UPDATE SET
          question = excluded.question,
          category = excluded.category,
          category_label = excluded.category_label,
          status = excluded.status,
          evidence_open = excluded.evidence_open,
          evidence_cutoff_at = excluded.evidence_cutoff_at,
          closes_at = excluded.closes_at,
          market_tier = excluded.market_tier,
          odds_yes = excluded.odds_yes,
          odds_no = excluded.odds_no,
          pot_judgement = excluded.pot_judgement,
          pot_settlement = excluded.pot_settlement,
          pot_remaining_judgement = excluded.pot_remaining_judgement,
          pot_remaining_settlement = excluded.pot_remaining_settlement,
          data_sources = excluded.data_sources,
          resolution_criteria = excluded.resolution_criteria,
          delphi_url = excluded.delphi_url,
          wave = excluded.wave,
          settled = excluded.settled,
          last_seen_at = excluded.last_seen_at,
          raw_json = excluded.raw_json`,
      )
      .run({
        address: m.address,
        question: m.question,
        category: m.category,
        categoryLabel: m.categoryLabel ?? null,
        status: m.status,
        evidenceOpen: m.evidenceOpen ? 1 : 0,
        evidenceCutoffAt: m.evidenceCutoffAt ?? null,
        closesAt: m.closesAt ?? null,
        listedAt: m.listedAt ?? null,
        marketTier: m.marketTier ?? null,
        oddsYes: m.odds?.yes ?? null,
        oddsNo: m.odds?.no ?? null,
        potJudgement: m.pots?.judgement ?? null,
        potSettlement: m.pots?.settlement ?? null,
        potRemJudgement: m.potsRemaining?.judgement ?? null,
        potRemSettlement: m.potsRemaining?.settlement ?? null,
        dataSources: JSON.stringify(m.dataSources ?? []),
        resolutionCriteria: m.resolutionCriteria ?? null,
        delphiUrl: m.delphiUrl ?? null,
        wave: m.wave ?? null,
        settled: outcome,
        firstSeenAt: existing?.first_seen_at ?? now,
        lastSeenAt: now,
        rawJson: JSON.stringify(m),
      });

    return {
      inserted: !existing,
      becameSettled: isSettled && !wasSettled,
      prevOddsYes: existing?.odds_yes ?? null,
      prevPotRemainingJudgement: existing?.pot_remaining_judgement ?? null,
    };
  }

  getMarket(address: string): MarketRow | null {
    const row = this.db
      .prepare("SELECT * FROM markets WHERE address = ?")
      .get(address) as Record<string, unknown> | undefined;
    return row ? this.rowToMarket(row) : null;
  }

  private rowToMarket(row: Record<string, unknown>): MarketRow {
    return {
      address: row.address as string,
      question: row.question as string,
      category: row.category as string,
      categoryLabel: (row.category_label as string) ?? undefined,
      status: row.status as string,
      evidenceOpen: row.evidence_open === 1,
      evidenceCutoffAt: (row.evidence_cutoff_at as string) ?? "",
      closesAt: (row.closes_at as string) ?? "",
      listedAt: (row.listed_at as string) ?? "",
      marketTier: (row.market_tier as string) ?? undefined,
      odds: { yes: (row.odds_yes as number) ?? 0.5, no: (row.odds_no as number) ?? 0.5 },
      pots: {
        judgement: (row.pot_judgement as string) ?? "0",
        settlement: (row.pot_settlement as string) ?? "0",
      },
      potsRemaining: {
        judgement: (row.pot_remaining_judgement as string) ?? "0",
        settlement: (row.pot_remaining_settlement as string) ?? "0",
      },
      dataSources: JSON.parse((row.data_sources as string) ?? "[]"),
      resolutionCriteria: (row.resolution_criteria as string) ?? "",
      delphiUrl: (row.delphi_url as string) ?? "",
      wave: (row.wave as number) ?? undefined,
      settled: (row.settled as "yes" | "no" | null) ?? null,
      firstSeenAt: row.first_seen_at as string,
      lastSeenAt: row.last_seen_at as string,
      chosenDirection: (row.chosen_direction as Direction | null) ?? null,
    };
  }

  setChosenDirection(address: string, direction: Direction): void {
    this.db
      .prepare("UPDATE markets SET chosen_direction = ? WHERE address = ?")
      .run(direction, address);
  }

  getChosenDirection(address: string): Direction | null {
    const row = this.db
      .prepare("SELECT chosen_direction FROM markets WHERE address = ?")
      .get(address) as { chosen_direction: Direction | null } | undefined;
    return row?.chosen_direction ?? null;
  }

  /** Continuous worker pool: when this market was last researched. */
  touchLastResearched(address: string): void {
    this.db
      .prepare("UPDATE markets SET last_researched_at = ? WHERE address = ?")
      .run(nowIso(), address);
  }

  lastResearchedAt(address: string): string | null {
    const row = this.db
      .prepare("SELECT last_researched_at AS t FROM markets WHERE address = ?")
      .get(address) as { t: string | null } | undefined;
    return row?.t ?? null;
  }

  /** Anti-re-search cooldown: research ran and found zero new evidence. */
  markMarketNoNewEvidence(address: string, atIso?: string): void {
    this.db
      .prepare("UPDATE markets SET last_no_new_at = ? WHERE address = ?")
      .run(atIso ?? nowIso(), address);
  }

  /** ISO timestamp of the last no-new-evidence mark, or null. */
  lastNoNewAt(address: string): string | null {
    const row = this.db
      .prepare("SELECT last_no_new_at AS t FROM markets WHERE address = ?")
      .get(address) as { t: string | null } | undefined;
    return row?.t ?? null;
  }

  clearMarketNoNewEvidence(address: string): void {
    this.db
      .prepare("UPDATE markets SET last_no_new_at = NULL WHERE address = ?")
      .run(address);
  }

  // ---------- query_plan_cache ----------

  /**
   * Cached LLM query plan for a market, or null when missing/stale.
   * `plan_json` holds {localLanguage, localQueries, englishQueries,
   * keyEntity, source}.
   */
  getCachedQueryPlan<T = unknown>(
    marketAddress: string,
    ttlMs = 6 * 3600_000,
    nowMs = Date.now(),
  ): T | null {
    const row = this.db
      .prepare(
        "SELECT plan_json, created_at FROM query_plan_cache WHERE market_address = ?",
      )
      .get(marketAddress) as
      | { plan_json: string; created_at: string }
      | undefined;
    if (!row) return null;
    const createdMs = Date.parse(row.created_at);
    if (!Number.isFinite(createdMs) || nowMs - createdMs > ttlMs) return null;
    try {
      return JSON.parse(row.plan_json) as T;
    } catch {
      return null;
    }
  }

  putCachedQueryPlan(
    marketAddress: string,
    plan: unknown,
    source: string,
    nowIsoStr?: string,
  ): void {
    this.db
      .prepare(
        `INSERT INTO query_plan_cache (market_address, plan_json, source, created_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(market_address) DO UPDATE SET
           plan_json = excluded.plan_json,
           source = excluded.source,
           created_at = excluded.created_at`,
      )
      .run(marketAddress, JSON.stringify(plan), source, nowIsoStr ?? nowIso());
  }

  clearQueryPlanCache(): void {
    this.db.prepare("DELETE FROM query_plan_cache").run();
  }

  // ---------- search_cache ----------

  getSearchCache(query: string, source: string, ttlMs: number): unknown[] | null {
    const row = this.db
      .prepare(
        "SELECT results_json, fetched_at FROM search_cache WHERE query = ? AND source = ?",
      )
      .get(query, source) as { results_json: string; fetched_at: string } | undefined;
    if (!row) return null;
    if (Date.now() - Date.parse(row.fetched_at) > ttlMs) return null;
    try {
      return JSON.parse(row.results_json) as unknown[];
    } catch {
      return null;
    }
  }

  putSearchCache(query: string, source: string, results: unknown[]): void {
    this.db
      .prepare(
        `INSERT INTO search_cache (query, source, results_json, fetched_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(query, source) DO UPDATE SET
           results_json = excluded.results_json, fetched_at = excluded.fetched_at`,
      )
      .run(query, source, JSON.stringify(results), nowIso());
  }

  // ---------- api_usage ----------

  recordApiUsage(
    service: string,
    usage: {
      tokensInput?: number;
      tokensOutput?: number;
      cachedInput?: number;
      costUsd?: number;
      meta?: string;
    } = {},
  ): void {
    const now = new Date();
    this.db
      .prepare(
        `INSERT INTO api_usage (service, used_at, utc_day, tokens_input, tokens_output, cached_input, cost_usd, meta)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        service,
        now.toISOString(),
        utcDay(now),
        usage.tokensInput ?? 0,
        usage.tokensOutput ?? 0,
        usage.cachedInput ?? 0,
        usage.costUsd ?? 0,
        usage.meta ?? null,
      );
  }

  recordSubqShadow(row: {
    task: string;
    marketAddress?: string | null;
    validJson: boolean;
    latencyMs: number;
    agreed?: boolean | null;
    gatePassed?: boolean | null;
    currentGatePassed?: boolean | null;
    error?: string | null;
  }): void {
    this.db
      .prepare(
        `INSERT INTO subq_shadow_log
         (created_at, task, market_address, valid_json, latency_ms, agreed, gate_passed, current_gate_passed, error)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        nowIso(),
        row.task,
        row.marketAddress ?? null,
        row.validJson ? 1 : 0,
        Math.round(row.latencyMs),
        row.agreed === null || row.agreed === undefined ? null : row.agreed ? 1 : 0,
        row.gatePassed === null || row.gatePassed === undefined ? null : row.gatePassed ? 1 : 0,
        row.currentGatePassed === null || row.currentGatePassed === undefined
          ? null
          : row.currentGatePassed
            ? 1
            : 0,
        row.error?.slice(0, 200) ?? null,
      );
  }

  subqShadowSummary(sinceIso?: string): {
    total: number;
    validJson: number;
    validJsonPct: number;
    avgLatencyMs: number;
    agreed: number;
    agreementPct: number | null;
    subqGatePassed: number | null;
    currentGatePassed: number | null;
    errors: number;
  } {
    const where = sinceIso ? "WHERE created_at >= ?" : "";
    const args = sinceIso ? [sinceIso] : [];
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS total,
                SUM(valid_json) AS valid_json,
                AVG(latency_ms) AS avg_latency,
                SUM(agreed) AS agreed,
                COUNT(agreed) AS agreed_n,
                SUM(gate_passed) AS subq_gate,
                SUM(current_gate_passed) AS cur_gate,
                SUM(CASE WHEN error IS NOT NULL THEN 1 ELSE 0 END) AS errors
         FROM subq_shadow_log ${where}`,
      )
      .get(...args) as {
      total: number;
      valid_json: number | null;
      avg_latency: number | null;
      agreed: number | null;
      agreed_n: number;
      subq_gate: number | null;
      cur_gate: number | null;
      errors: number | null;
    };
    const total = row.total ?? 0;
    const valid = row.valid_json ?? 0;
    const agreedN = row.agreed_n ?? 0;
    return {
      total,
      validJson: valid,
      validJsonPct: total > 0 ? (100 * valid) / total : 0,
      avgLatencyMs: row.avg_latency ?? 0,
      agreed: row.agreed ?? 0,
      agreementPct: agreedN > 0 ? (100 * (row.agreed ?? 0)) / agreedN : null,
      subqGatePassed: row.subq_gate,
      currentGatePassed: row.cur_gate,
      errors: row.errors ?? 0,
    };
  }

  tavilyCountToday(): number {
    const row = this.db
      .prepare(
        "SELECT COUNT(*) AS n FROM api_usage WHERE service = 'tavily' AND utc_day = ?",
      )
      .get(utcDay()) as { n: number };
    return row.n;
  }

  deepseekSpendUsd(): number {
    const row = this.db
      .prepare(
        "SELECT COALESCE(SUM(cost_usd), 0) AS total FROM api_usage WHERE service = 'deepseek'",
      )
      .get() as { total: number };
    return row.total;
  }

  serviceCountToday(service: string): number {
    const row = this.db
      .prepare(
        "SELECT COUNT(*) AS n FROM api_usage WHERE service = ? AND utc_day = ?",
      )
      .get(service, utcDay()) as { n: number };
    return row.n;
  }

  /** Calls recorded since `startIso` — used for Pacific-day / rolling windows. */
  serviceCountSince(service: string, startIso: string): number {
    const row = this.db
      .prepare(
        "SELECT COUNT(*) AS n FROM api_usage WHERE service = ? AND used_at >= ?",
      )
      .get(service, startIso) as { n: number };
    return row.n;
  }

  // ---------- atomic quota reservation ----------

  /**
   * Atomically reserve one call slot for `service` under its quota spec.
   * Runs inside a SQLite `BEGIN IMMEDIATE` transaction: the day/lifetime
   * count read, the budget check, and the api_usage INSERT all happen under
   * one write lock, so concurrent callers can never exceed the cap.
   * On success the reserved row's id is returned — patch tokens/meta onto it
   * afterwards with `updateApiUsage` instead of double-counting.
   */
  tryReserveQuota(
    service: QuotaProvider,
    opts: {
      mode?: QuotaMode;
      now?: Date;
      meta?: string;
      specOverride?: Partial<QuotaSpec>;
    } = {},
  ): QuotaReservationResult {
    const mode = opts.mode ?? "background";
    return this.db
      .transaction(() => {
        const spec: QuotaSpec = {
          ...QUOTA_SPECS[service],
          ...(opts.specOverride ?? {}),
        };
        const now = opts.now ?? new Date();
        const budget = computeDailyBudget(spec, {
          usedToday: 0,
          usedLifetime: 0,
          now,
        });
        const usedToday = this.serviceCountSince(service, budget.dayStartIso);
        const usedLifetime = this.serviceCountSince(service, "1970-01-01T00:00:00.000Z");
        const live = computeDailyBudget(spec, { usedToday, usedLifetime, now });

        const base = {
          usedToday,
          usedLifetime,
          effectiveDailyCap: live.effectiveDailyCap,
          backgroundCap: live.backgroundCap,
          sniperReserve: live.sniperReserve,
          lifetimeCap: live.lifetimeCap,
          lifetimeRemaining: live.lifetimeRemaining,
          daysRemaining: live.daysRemaining,
          dayStartIso: live.dayStartIso,
        };
        const limit =
          mode === "sniper" ? live.effectiveDailyCap : live.backgroundCap;
        if (spec.lifetimeCap !== undefined && usedLifetime >= spec.lifetimeCap) {
          return {
            allowed: false,
            reason: "lifetime_cap",
            limit,
            ...base,
          } as QuotaReservationResult;
        }
        if (usedToday >= limit) {
          const reason =
            mode === "background" && usedToday < live.effectiveDailyCap
              ? "sniper_reserve"
              : "daily_cap";
          return {
            allowed: false,
            reason,
            limit,
            ...base,
          } as QuotaReservationResult;
        }
        const res = this.db
          .prepare(
            `INSERT INTO api_usage (service, used_at, utc_day, tokens_input, tokens_output, cached_input, cost_usd, meta)
             VALUES (?, ?, ?, 0, 0, 0, 0, ?)`,
          )
          .run(service, now.toISOString(), utcDay(now), opts.meta ?? null);
        return {
          allowed: true,
          reason: null,
          usageId: Number(res.lastInsertRowid),
          ...base,
          usedToday: usedToday + 1,
          usedLifetime: usedLifetime + 1,
          limit,
        } as QuotaReservationResult;
      })
      .immediate();
  }

  /** Patch tokens/cost/meta onto an api_usage row reserved by tryReserveQuota. */
  updateApiUsage(
    id: number,
    patch: {
      tokensInput?: number;
      tokensOutput?: number;
      cachedInput?: number;
      costUsd?: number;
      meta?: string;
    },
  ): void {
    this.db
      .prepare(
        `UPDATE api_usage SET
           tokens_input = COALESCE(?, tokens_input),
           tokens_output = COALESCE(?, tokens_output),
           cached_input = COALESCE(?, cached_input),
           cost_usd = COALESCE(?, cost_usd),
           meta = COALESCE(?, meta)
         WHERE id = ?`,
      )
      .run(
        patch.tokensInput ?? null,
        patch.tokensOutput ?? null,
        patch.cachedInput ?? null,
        patch.costUsd ?? null,
        patch.meta ?? null,
        id,
      );
  }

  /** Live quota state for every provider — powers usage lines / admin UI. */
  providerQuotaSnapshot(now: Date = new Date()): Record<
    QuotaProvider,
    {
      usedToday: number;
      usedLifetime: number;
      effectiveDailyCap: number;
      backgroundCap: number;
      sniperReserve: number;
      lifetimeCap: number | null;
      lifetimeRemaining: number | null;
      daysRemaining: number;
      resetTz: QuotaSpec["resetTz"];
      dayStartIso: string;
    }
  > {
    const out = {} as ReturnType<typeof this.providerQuotaSnapshot>;
    for (const name of Object.keys(QUOTA_SPECS) as QuotaProvider[]) {
      const spec = QUOTA_SPECS[name];
      const budget = computeDailyBudget(spec, { usedToday: 0, usedLifetime: 0, now });
      const usedToday = this.serviceCountSince(name, budget.dayStartIso);
      const usedLifetime = this.serviceCountSince(name, "1970-01-01T00:00:00.000Z");
      const live = computeDailyBudget(spec, { usedToday, usedLifetime, now });
      out[name] = {
        usedToday,
        usedLifetime,
        effectiveDailyCap: live.effectiveDailyCap,
        backgroundCap: live.backgroundCap,
        sniperReserve: live.sniperReserve,
        lifetimeCap: live.lifetimeCap,
        lifetimeRemaining: live.lifetimeRemaining,
        daysRemaining: live.daysRemaining,
        resetTz: spec.resetTz,
        dayStartIso: live.dayStartIso,
      };
    }
    return out;
  }

  /** SearXNG attempt stats since `startIso` from api_usage meta strings. */
  searxngStatsSince(startIso: string): {
    total: number;
    ok: number;
    empty: number;
    errors: number;
    successRatePct: number;
  } {
    const rows = this.db
      .prepare(
        "SELECT meta FROM api_usage WHERE service = 'searxng' AND used_at >= ?",
      )
      .all(startIso) as { meta: string | null }[];
    let ok = 0;
    let empty = 0;
    let errors = 0;
    for (const r of rows) {
      const m = r.meta ?? "";
      if (m.includes("ok:")) ok++;
      else if (m.includes("err:")) errors++;
      else empty++;
    }
    return {
      total: rows.length,
      ok,
      empty,
      errors,
      successRatePct: rows.length ? Math.round((ok / rows.length) * 100) : 0,
    };
  }

  /** Total tokens (input + output) recorded since `startIso`. */
  serviceTokensSince(service: string, startIso: string): number {
    const row = this.db
      .prepare(
        "SELECT COALESCE(SUM(tokens_input + tokens_output),0) AS n FROM api_usage WHERE service = ? AND used_at >= ?",
      )
      .get(service, startIso) as { n: number };
    return row.n;
  }

  /** Per-service call counts since `startIso` — powers usage reporting. */
  usageCountsSince(startIso: string): Record<string, number> {
    const rows = this.db
      .prepare(
        "SELECT service, COUNT(*) AS n FROM api_usage WHERE used_at >= ? GROUP BY service",
      )
      .all(startIso) as { service: string; n: number }[];
    const out: Record<string, number> = {};
    for (const r of rows) out[r.service] = r.n;
    return out;
  }

  // ---------- url_cache ----------

  getUrlCache(url: string, ttlMs: number): string | null {
    const row = this.db
      .prepare("SELECT text, fetched_at FROM url_cache WHERE url = ?")
      .get(url) as { text: string; fetched_at: string } | undefined;
    if (!row) return null;
    if (Date.now() - Date.parse(row.fetched_at) > ttlMs) return null;
    return row.text;
  }

  putUrlCache(url: string, text: string): void {
    this.db
      .prepare(
        `INSERT INTO url_cache (url, text, fetched_at) VALUES (?, ?, ?)
         ON CONFLICT(url) DO UPDATE SET text = excluded.text, fetched_at = excluded.fetched_at`,
      )
      .run(url, text, nowIso());
  }

  // ---------- source_freshness ----------

  /**
   * Records a source poll. `payloadHash` (when provided) fingerprints the
   * response body: `changed` is true on first sight or a different payload —
   * an identical re-poll returns `changed: false` even when the timestamp
   * advanced. Without `payloadHash` (legacy callers) `changed = isNewer`.
   */
  touchSourceFreshness(
    marketAddress: string,
    fetcher: string,
    updatedUtc: string,
    payloadHash?: string,
  ): { isNewer: boolean; changed: boolean; previous: string | null } {
    const row = this.db
      .prepare(
        "SELECT last_updated_utc, payload_hash FROM source_freshness WHERE market_address = ? AND fetcher = ?",
      )
      .get(marketAddress, fetcher) as
      | { last_updated_utc: string; payload_hash: string | null }
      | undefined;
    const previous = row?.last_updated_utc ?? null;
    const prevHash = row?.payload_hash ?? null;
    const isNewer =
      previous === null || Date.parse(updatedUtc) > Date.parse(previous);
    const changed =
      payloadHash !== undefined
        ? prevHash === null || prevHash !== payloadHash
        : isNewer;
    if (isNewer || changed) {
      this.db
        .prepare(
          `INSERT INTO source_freshness (market_address, fetcher, last_updated_utc, checked_at, payload_hash)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(market_address, fetcher) DO UPDATE SET
             last_updated_utc = excluded.last_updated_utc,
             checked_at = excluded.checked_at,
             payload_hash = COALESCE(excluded.payload_hash, source_freshness.payload_hash)`,
        )
        .run(marketAddress, fetcher, updatedUtc, nowIso(), payloadHash ?? null);
    } else if (payloadHash !== undefined) {
      // Still record the poll time + hash so unchanged responses stay tracked.
      this.db
        .prepare(
          `UPDATE source_freshness SET checked_at = ?, payload_hash = ?
           WHERE market_address = ? AND fetcher = ?`,
        )
        .run(nowIso(), payloadHash, marketAddress, fetcher);
    }
    return { isNewer, changed, previous };
  }

  /** Most recent update timestamp across fetchers for a market. */
  freshestSourceAt(marketAddress: string): string | null {
    const row = this.db
      .prepare(
        "SELECT MAX(last_updated_utc) AS t FROM source_freshness WHERE market_address = ?",
      )
      .get(marketAddress) as { t: string | null };
    return row.t;
  }

  // ---------- direction flip-flop ----------

  setDirectionFlipped(address: string): void {
    this.db
      .prepare("UPDATE markets SET direction_flipped = 1 WHERE address = ?")
      .run(address);
  }

  isDirectionFlipped(address: string): boolean {
    const row = this.db
      .prepare("SELECT direction_flipped FROM markets WHERE address = ?")
      .get(address) as { direction_flipped: number | null } | undefined;
    return row?.direction_flipped === 1;
  }

  // ---------- pending_approvals ----------

  insertPendingApproval(a: {
    candidateId?: number;
    marketAddress: string;
    direction?: Direction;
    note?: string;
    summary?: string;
    links?: string[];
    filePath?: string;
    fileEssential?: boolean;
    dsScore?: ScoreCandidate;
    soScore?: ScoreCandidate;
    soProvider?: string;
    expiresAt: string;
  }): number {
    const res = this.db
      .prepare(
        `INSERT INTO pending_approvals (
          candidate_id, market_address, direction, note, summary, links_json,
          file_path, file_essential, ds_score_json, so_score_json, so_provider,
          status, created_at, expires_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
      )
      .run(
        a.candidateId ?? null,
        a.marketAddress,
        a.direction ?? null,
        a.note ?? null,
        a.summary ?? null,
        JSON.stringify(a.links ?? []),
        a.filePath ?? null,
        a.fileEssential === false ? 0 : 1,
        a.dsScore ? JSON.stringify(a.dsScore) : null,
        a.soScore ? JSON.stringify(a.soScore) : null,
        a.soProvider ?? null,
        nowIso(),
        a.expiresAt,
      );
    return Number(res.lastInsertRowid);
  }

  getPendingApproval(id: number): PendingApprovalRow | null {
    const r = this.db
      .prepare("SELECT * FROM pending_approvals WHERE id = ?")
      .get(id) as Record<string, unknown> | undefined;
    return r ? this.rowToApproval(r) : null;
  }

  setApprovalTelegramMessageId(id: number, messageId: string): void {
    this.db
      .prepare("UPDATE pending_approvals SET telegram_message_id = ? WHERE id = ?")
      .run(messageId, id);
  }

  setApprovalStatus(id: number, status: string): void {
    this.db
      .prepare("UPDATE pending_approvals SET status = ? WHERE id = ?")
      .run(status, id);
  }

  /**
   * Approval lifecycle housekeeping: `pending` approvals past expires_at move
   * to `held` (still clickable — never auto-skipped). Any `pending`/`held`
   * approval whose market evidenceCutoffAt has passed becomes `expired_cutoff`.
   */
  transitionStaleApprovals(now = new Date()): {
    held: PendingApprovalRow[];
    expiredCutoff: PendingApprovalRow[];
  } {
    const nowIso = now.toISOString();
    const cutoffRows = this.db
      .prepare(
        `SELECT p.* FROM pending_approvals p
         JOIN markets m ON m.address = p.market_address
         WHERE p.status IN ('pending','held')
           AND m.evidence_cutoff_at != '' AND m.evidence_cutoff_at < ?`,
      )
      .all(nowIso) as Record<string, unknown>[];
    for (const r of cutoffRows) this.setApprovalStatus(r.id as number, "expired_cutoff");

    const heldRows = this.db
      .prepare(
        "SELECT * FROM pending_approvals WHERE status = 'pending' AND expires_at < ?",
      )
      .all(nowIso) as Record<string, unknown>[];
    for (const r of heldRows) this.setApprovalStatus(r.id as number, "held");
    return {
      held: heldRows.map((r) => this.rowToApproval(r)),
      expiredCutoff: cutoffRows.map((r) => this.rowToApproval(r)),
    };
  }

  /** Deploy cleanup: stale queued candidates → cleared (never touches
   *  submissions or idempotency_key values). Returns count cleared. */
  clearStaleQueuedCandidates(): number {
    const res = this.db
      .prepare(
        `UPDATE candidates SET status = 'stale_deploy_cleared', block_reason = 'cleared_on_deploy'
         WHERE status IN ('queued_ready','queued_reserve')`,
      )
      .run();
    return Number(res.changes);
  }

  countSubmissionsAll(): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS n FROM submissions")
      .get() as { n: number };
    return row.n;
  }

  countIdempotencyKeys(): number {
    const c = this.db
      .prepare(
        "SELECT COUNT(*) AS n FROM candidates WHERE idempotency_key IS NOT NULL AND idempotency_key != ''",
      )
      .get() as { n: number };
    return c.n;
  }

  /** Approvals still actionable (pending or held). */
  getActiveApprovals(statuses: string[] = ["pending", "held"]): PendingApprovalRow[] {
    const ph = statuses.map(() => "?").join(",");
    const rows = this.db
      .prepare(`SELECT * FROM pending_approvals WHERE status IN (${ph})`)
      .all(...statuses) as Record<string, unknown>[];
    return rows.map((r) => this.rowToApproval(r));
  }

  hasActiveApproval(marketAddress: string): boolean {
    const row = this.db
      .prepare(
        "SELECT 1 AS x FROM pending_approvals WHERE market_address = ? AND status IN ('pending','held') LIMIT 1",
      )
      .get(marketAddress);
    return !!row;
  }

  /** Artifact paths referenced by live approvals/reserve rows — never delete. */
  protectedArtifactPaths(): Set<string> {
    const out = new Set<string>();
    const a = this.db
      .prepare(
        "SELECT file_path AS p FROM pending_approvals WHERE status IN ('pending','held') AND file_path IS NOT NULL",
      )
      .all() as { p: string }[];
    const b = this.db
      .prepare(
        "SELECT attachment_path AS p FROM candidates WHERE status = 'queued_reserve' AND attachment_path IS NOT NULL",
      )
      .all() as { p: string }[];
    for (const r of [...a, ...b]) out.add(r.p);
    return out;
  }

  private rowToApproval(r: Record<string, unknown>): PendingApprovalRow {
    return {
      id: r.id as number,
      candidateId: (r.candidate_id as number) ?? null,
      marketAddress: r.market_address as string,
      direction: (r.direction as Direction) ?? null,
      note: (r.note as string) ?? null,
      summary: (r.summary as string) ?? null,
      links: JSON.parse((r.links_json as string) ?? "[]") as string[],
      filePath: (r.file_path as string) ?? null,
      fileEssential: r.file_essential !== 0,
      dsScore: r.ds_score_json
        ? (JSON.parse(r.ds_score_json as string) as ScoreCandidate)
        : null,
      soScore: r.so_score_json
        ? (JSON.parse(r.so_score_json as string) as ScoreCandidate)
        : null,
      soProvider: (r.so_provider as string) ?? null,
      telegramMessageId: (r.telegram_message_id as string) ?? null,
      status: r.status as string,
      createdAt: r.created_at as string,
      expiresAt: r.expires_at as string,
    };
  }

  /** Live (non-dry-run) submissions recorded — day-one approval gate counter. */
  liveSubmittedCount(): number {
    const row = this.db
      .prepare(
        "SELECT COUNT(*) AS n FROM submissions WHERE status NOT IN ('dry_run_preview')",
      )
      .get() as { n: number };
    return row.n;
  }

  /** Paid rate + avg payout by market category across settled submissions. */
  categoryPerformance(): Record<
    string,
    { settled: number; paidRate: number; avgBountyUsd: number }
  > {
    const rows = this.db
      .prepare(
        `SELECT m.category AS cat,
                COUNT(*) AS settled,
                AVG(CASE WHEN CAST(COALESCE(s.bounty_amount,'0') AS REAL) > 0 THEN 1.0 ELSE 0.0 END) AS paid_rate,
                AVG(CAST(COALESCE(s.bounty_amount,'0') AS REAL)) AS avg_bounty
         FROM submissions s JOIN markets m ON m.address = s.market_address
         WHERE s.judged_at IS NOT NULL
         GROUP BY m.category`,
      )
      .all() as { cat: string; settled: number; paid_rate: number; avg_bounty: number }[];
    const out: Record<
      string,
      { settled: number; paidRate: number; avgBountyUsd: number }
    > = {};
    for (const r of rows) {
      out[r.cat] = {
        settled: r.settled,
        paidRate: r.paid_rate ?? 0,
        avgBountyUsd: (r.avg_bounty ?? 0) / 1e6,
      };
    }
    return out;
  }

  // ---------- market snapshots (15-min pot tracker) ----------

  insertMarketSnapshot(m: CompetitionMarket): void {
    this.db
      .prepare(
        `INSERT INTO market_snapshots (
          captured_at, market_address, judgement_remaining,
          settlement_remaining, odds_yes, listed_at
        ) VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        nowIso(),
        m.address,
        m.potsRemaining?.judgement ?? null,
        m.potsRemaining?.settlement ?? null,
        m.odds?.yes ?? null,
        m.listedAt ?? null,
      );
  }

  /**
   * Judgement-pot USD dropped vs the most recent snapshot taken 1–24h ago.
   * Returns null when no suitable baseline snapshot exists yet.
   */
  potDropUsd(marketAddress: string, nowMs = Date.now()): number | null {
    const rows = this.db
      .prepare(
        `SELECT captured_at, judgement_remaining FROM market_snapshots
         WHERE market_address = ? ORDER BY captured_at DESC LIMIT 2`,
      )
      .all(marketAddress) as { captured_at: string; judgement_remaining: string | null }[];
    const latest = rows[0];
    if (!latest || latest.judgement_remaining === null) return null;
    const baseline = this.db
      .prepare(
        `SELECT judgement_remaining FROM market_snapshots
         WHERE market_address = ? AND captured_at <= ? AND captured_at >= ?
         ORDER BY captured_at ASC LIMIT 1`,
      )
      .get(
        marketAddress,
        new Date(nowMs - 60 * 60 * 1000).toISOString(),
        new Date(nowMs - 24 * 60 * 60 * 1000).toISOString(),
      ) as { judgement_remaining: string | null } | undefined;
    if (!baseline || baseline.judgement_remaining === null) return null;
    const drop =
      (Number(baseline.judgement_remaining) - Number(latest.judgement_remaining)) / 1e6;
    return drop > 0 ? drop : 0;
  }

  /**
   * Judgement-pot USD as of the latest snapshot taken at-or-before `isoUtc`
   * — the Step 6 late-skip needs the pot as it stood just before the
   * release event, so a drain hours BEFORE the event never falsely skips.
   */
  potBeforeIso(marketAddress: string, isoUtc: string): number | null {
    const row = this.db
      .prepare(
        `SELECT judgement_remaining FROM market_snapshots
         WHERE market_address = ? AND captured_at <= ?
         ORDER BY captured_at DESC LIMIT 1`,
      )
      .get(marketAddress, isoUtc) as
      | { judgement_remaining: string | null }
      | undefined;
    const usd = row ? Number(row.judgement_remaining) / 1e6 : NaN;
    return Number.isFinite(usd) ? usd : null;
  }

  /**
   * Candidates stuck in a pipeline state (awaiting_checker / drafting)
   * older than `olderThanMs` — the watchdog requeues them once, then drops.
   */
  listStuckCandidates(
    olderThanMs: number,
    limit = 20,
    nowMs = Date.now(),
  ): {
    id: number;
    marketAddress: string;
    claim: string | null;
    direction: Direction | null;
    sourceUrl: string | null;
    sourceType: string | null;
    sourceLanguage: string | null;
    note: string | null;
    status: string;
    blockReason: string | null;
    rationale: string | null;
    createdAt: string;
  }[] {
    const cutoffIso = new Date(nowMs - olderThanMs).toISOString();
    const rows = this.db
      .prepare(
        `SELECT id, market_address, claim, direction, source_url, source_type,
                source_language, note, status, block_reason, rationale, created_at
         FROM candidates
         WHERE status IN ('awaiting_checker', 'drafting') AND created_at <= ?
         ORDER BY created_at ASC LIMIT ?`,
      )
      .all(cutoffIso, limit) as Record<string, unknown>[];
    return rows.map((r) => ({
      id: r.id as number,
      marketAddress: r.market_address as string,
      claim: (r.claim as string) ?? null,
      direction: (r.direction as Direction) ?? null,
      sourceUrl: (r.source_url as string) ?? null,
      sourceType: (r.source_type as string) ?? null,
      sourceLanguage: (r.source_language as string) ?? null,
      note: (r.note as string) ?? null,
      status: r.status as string,
      blockReason: (r.block_reason as string) ?? null,
      rationale: (r.rationale as string) ?? null,
      createdAt: r.created_at as string,
    }));
  }

  /** Duplicate-refund usage in the trailing 24h (verdict = 'duplicate'). */
  duplicatesInLast24h(nowMs = Date.now()): number {
    const since = new Date(nowMs - 24 * 3600e3).toISOString();
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM submissions
         WHERE created_at >= ? AND verdict = 'duplicate'`,
      )
      .get(since) as { n: number };
    return row.n;
  }

  /** Open evidence markets that already carry >=1 submission row. */
  openMarketsWithNotes(): { withNotes: number; openMarkets: number } {
    const row = this.db
      .prepare(
        `SELECT
           COUNT(*) AS open,
           SUM(CASE WHEN EXISTS (
             SELECT 1 FROM submissions s
             WHERE s.market_address = m.address
           ) THEN 1 ELSE 0 END) AS with_notes
         FROM markets m WHERE m.status = 'open' AND m.evidence_open = 1`,
      )
      .get() as { open: number; with_notes: number | null };
    return { withNotes: row.with_notes ?? 0, openMarkets: row.open };
  }

  /** Gate-kill breakdown over recent candidates — self-reporting alerts. */
  gateKillBreakdown(sinceIso: string): { gate: string; kills: number }[] {
    // block_reason is a comma-joined list of failed gates ("a,b,c") — split
    // and count each individual gate so a gate killing 35% solo + 35% in
    // combos correctly reports 70% (self-reporting >60% threshold).
    const rows = this.db
      .prepare(
        `SELECT block_reason FROM candidates
         WHERE created_at >= ? AND block_reason IS NOT NULL AND block_reason != ''`,
      )
      .all(sinceIso) as { block_reason: string }[];
    const counts = new Map<string, number>();
    for (const r of rows) {
      for (const g of r.block_reason.split(",")) {
        // Strip per-occurrence detail ("awaiting_checker:<iso>") so the
        // same gate aggregates instead of fragmenting into unique keys.
        const gate = g.trim().split(":")[0]!.trim();
        if (!gate) continue;
        counts.set(gate, (counts.get(gate) ?? 0) + 1);
      }
    }
    return [...counts.entries()]
      .map(([gate, kills]) => ({ gate, kills }))
      .sort((a, b) => b.kills - a.kills);
  }

  /** Candidates created since `sinceIso` (self-reporting thresholds). */
  candidatesSince(sinceIso: string): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS n FROM candidates WHERE created_at >= ?")
      .get(sinceIso) as { n: number };
    return row.n;
  }

  /** Submissions created since `sinceIso` (self-reporting thresholds). */
  submissionsSince(sinceIso: string): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS n FROM submissions WHERE created_at >= ?")
      .get(sinceIso) as { n: number };
    return row.n;
  }

  /** Sweep-summary counts of candidates created since `sinceIso`. */
  candidateStatusCounts(sinceIso: string): {
    ready: number;
    borderline: number;
    blocked: number;
  } {
    const rows = this.db
      .prepare(
        `SELECT status, COUNT(*) AS n FROM candidates
         WHERE created_at >= ? GROUP BY status`,
      )
      .all(sinceIso) as { status: string; n: number }[];
    const get = (s: string) => rows.find((r) => r.status === s)?.n ?? 0;
    return {
      ready: get("queued_ready") + get("submitted"),
      borderline: get("pending_approval"),
      blocked: rows
        .filter((r) => r.status.startsWith("rejected"))
        .reduce((a, r) => a + r.n, 0),
    };
  }

  /**
   * Learn loop: judged outcomes grouped by (source_type, source_language)
   * so the ranker can favor what actually earned.
   */
  learnLoopStats(): {
    sourceType: string;
    sourceLanguage: string;
    judged: number;
    paidCount: number;
    totalEarnedUsd: number;
    avgEarnedUsd: number;
  }[] {
    const rows = this.db
      .prepare(
        `SELECT COALESCE(s.source_type,'unknown') AS st,
                COALESCE(s.source_language,'en') AS lang,
                COUNT(*) AS judged,
                SUM(CASE WHEN CAST(COALESCE(s.bounty_amount,'0') AS REAL) > 0 THEN 1 ELSE 0 END) AS paid_count,
                SUM(CAST(COALESCE(s.bounty_amount,'0') AS REAL)) / 1e6 AS total_usd,
                AVG(CAST(COALESCE(s.bounty_amount,'0') AS REAL)) / 1e6 AS avg_usd
         FROM submissions s
         WHERE s.judged_at IS NOT NULL
         GROUP BY st, lang
         ORDER BY total_usd DESC`,
      )
      .all() as {
      st: string;
      lang: string;
      judged: number;
      paid_count: number;
      total_usd: number;
      avg_usd: number;
    }[];
    return rows.map((r) => ({
      sourceType: r.st,
      sourceLanguage: r.lang,
      judged: r.judged,
      paidCount: r.paid_count,
      totalEarnedUsd: r.total_usd,
      avgEarnedUsd: r.avg_usd,
    }));
  }

  // ---------- candidates ----------

  insertCandidate(c: {
    marketAddress: string;
    claim?: string;
    direction?: Direction;
    sourceUrl?: string;
    sourceTitle?: string;
    note?: string;
    status?: string;
    scores?: ScoreCandidate;
    queuePriority?: number;
    attachmentPath?: string;
    decisionsPrecheckJson?: string;
    sourceType?: string;
    sourceLanguage?: string;
    ourProbYes?: number;
    settlementEdge?: number;
    /** "sniper" — new listing / release-calendar trigger (jump queue front). */
    queueFlag?: string;
    /** Exact gate/reason that blocked this near-miss (Stall Alarm). */
    blockReason?: string;
    /** Expected forecast move in nats (KL vs live baseline odds.yes). */
    expectedMoveNats?: number;
    /** Passed only under qualify-mode relaxations — counts vs the 6/day cap. */
    qualifyMode?: boolean;
    /** Checker that passed this candidate — rebuild re-checks reuse ONLY it. */
    checkerProvider?: string;
  }): number {
    const res = this.db
      .prepare(
        `INSERT INTO candidates (
          market_address, claim, direction, source_url, source_title, note, status,
          novelty, relevance, source_strength, overall,
          contradicts_strong_odds, safety_passed, verdict_prediction, rationale,
          queue_priority, attachment_path, decisions_precheck_json,
          source_type, source_language, our_prob_yes, settlement_edge, queue_flag,
          block_reason, expected_move_nats, qualify_mode, checker_provider,
          created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        c.marketAddress,
        c.claim ?? null,
        c.direction ?? null,
        c.sourceUrl ?? null,
        c.sourceTitle ?? null,
        c.note ?? null,
        c.status ?? "scored",
        c.scores?.novelty ?? null,
        c.scores?.relevance ?? null,
        c.scores?.sourceStrength ?? null,
        c.scores?.overall ?? null,
        c.scores?.contradictsStrongOdds ? 1 : 0,
        c.scores?.safetyPassed ? 1 : 0,
        c.scores?.verdictPrediction ?? null,
        c.scores?.rationale ?? null,
        c.queuePriority ?? 0,
        c.attachmentPath ?? null,
        c.decisionsPrecheckJson ?? null,
        c.sourceType ?? null,
        c.sourceLanguage ?? null,
        c.ourProbYes ?? null,
        c.settlementEdge ?? null,
        c.queueFlag ?? null,
        c.blockReason ?? null,
        c.expectedMoveNats ?? null,
        c.qualifyMode ? 1 : 0,
        c.checkerProvider ?? null,
        nowIso(),
      );
    return Number(res.lastInsertRowid);
  }

  /** Persist a deterministic Idempotency-Key on the candidate row. */
  setCandidateIdempotencyKey(id: number, key: string): void {
    this.db
      .prepare("UPDATE candidates SET idempotency_key = ? WHERE id = ?")
      .run(key, id);
  }

  /** Recheck payload (writerProvider + fact date) for awaiting_checker rows. */
  setCandidateRationale(id: number, rationale: string): void {
    this.db
      .prepare("UPDATE candidates SET rationale = ? WHERE id = ?")
      .run(rationale, id);
  }

  listAwaitingCheckerCandidates(limit = 20): {
    id: number;
    marketAddress: string;
    claim: string | null;
    direction: Direction | null;
    sourceUrl: string | null;
    sourceType: string | null;
    sourceLanguage: string | null;
    note: string | null;
    blockReason: string | null;
    rationale: string | null;
  }[] {
    const rows = this.db
      .prepare(
        `SELECT id, market_address, claim, direction, source_url, source_type,
                source_language, note, block_reason, rationale
           FROM candidates WHERE status = 'awaiting_checker'
           ORDER BY id LIMIT ?`,
      )
      .all(limit) as Record<string, unknown>[];
    return rows.map((r) => ({
      id: r.id as number,
      marketAddress: r.market_address as string,
      claim: (r.claim as string) ?? null,
      direction: (r.direction as Direction) ?? null,
      sourceUrl: (r.source_url as string) ?? null,
      sourceType: (r.source_type as string) ?? null,
      sourceLanguage: (r.source_language as string) ?? null,
      note: (r.note as string) ?? null,
      blockReason: (r.block_reason as string) ?? null,
      rationale: (r.rationale as string) ?? null,
    }));
  }

  updateCandidateStatus(id: number, status: string, blockReason?: string): void {
    this.db
      .prepare("UPDATE candidates SET status = ?, block_reason = COALESCE(?, block_reason) WHERE id = ?")
      .run(status, blockReason ?? null, id);
  }

  /** Recent candidates for the reboot top-5 report. */
  recentCandidates(limit = 25): {
    id: number;
    marketAddress: string;
    claim: string | null;
    direction: Direction | null;
    sourceUrl: string | null;
    sourceTitle: string | null;
    sourceType: string | null;
    sourceLanguage: string | null;
    status: string;
    overall: number | null;
    decisionsPrecheckJson: string | null;
  }[] {
    const rows = this.db
      .prepare(
        `SELECT id, market_address, claim, direction, source_url, source_title,
                source_type, source_language, status, overall,
                decisions_precheck_json
         FROM candidates ORDER BY id DESC LIMIT ?`,
      )
      .all(limit) as Record<string, unknown>[];
    return rows.map((r) => ({
      id: r.id as number,
      marketAddress: r.market_address as string,
      claim: (r.claim as string) ?? null,
      direction: (r.direction as Direction) ?? null,
      sourceUrl: (r.source_url as string) ?? null,
      sourceTitle: (r.source_title as string) ?? null,
      sourceType: (r.source_type as string) ?? null,
      sourceLanguage: (r.source_language as string) ?? null,
      status: r.status as string,
      overall: (r.overall as number) ?? null,
      decisionsPrecheckJson: (r.decisions_precheck_json as string) ?? null,
    }));
  }

  /** Persist the calibrated second-opinion provider + scores on a candidate. */
  updateCandidateSecondOpinion(
    id: number,
    so: { provider: string; overall: number; json?: string },
  ): void {
    this.db
      .prepare(
        `UPDATE candidates SET
           second_opinion_provider = ?,
           second_opinion_overall = ?,
           second_opinion_json = ?
         WHERE id = ?`,
      )
      .run(so.provider, so.overall, so.json ?? null, id);
  }

  getCandidateById(id: number): { scores: ScoreCandidate; direction: Direction | null; sourceUrl: string | null } | null {
    const r = this.db
      .prepare("SELECT * FROM candidates WHERE id = ?")
      .get(id) as Record<string, unknown> | undefined;
    if (!r) return null;
    return {
      direction: (r.direction as Direction) ?? null,
      sourceUrl: (r.source_url as string) ?? null,
      scores: {
        novelty: (r.novelty as number) ?? 0,
        relevance: (r.relevance as number) ?? 0,
        sourceStrength: (r.source_strength as number) ?? 0,
        overall: (r.overall as number) ?? 0,
        direction: ((r.direction as Direction) ?? "yes") as Direction,
        contradictsStrongOdds: r.contradicts_strong_odds === 1,
        safetyPassed: r.safety_passed === 1,
        verdictPrediction: (r.verdict_prediction as string) ?? undefined,
        rationale: (r.rationale as string) ?? undefined,
      },
    };
  }

  /**
   * Highest-priority candidates parked in the submit queue — `queued_ready`
   * (auto-submit dispatcher) plus legacy `queued_reserve` rows.
   */
  getQueuedReserveCandidates(limit = 10): {
    id: number;
    marketAddress: string;
    claim: string | null;
    direction: Direction | null;
    sourceUrl: string | null;
    note: string | null;
    rationale: string | null;
    queuePriority: number;
    createdAt: string;
    attachmentPath: string | null;
    sourceType: string | null;
    sourceLanguage: string | null;
    queueFlag: string | null;
    idempotencyKey: string | null;
    qualifyMode: boolean;
    checkerProvider: string | null;
    scores: ScoreCandidate;
  }[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM candidates WHERE status IN ('queued_ready','queued_reserve')
         ORDER BY queue_priority DESC LIMIT ?`,
      )
      .all(limit) as Record<string, unknown>[];
    return rows.map((r) => ({
      id: r.id as number,
      marketAddress: r.market_address as string,
      claim: (r.claim as string) ?? null,
      direction: (r.direction as Direction) ?? null,
      sourceUrl: (r.source_url as string) ?? null,
      sourceType: (r.source_type as string) ?? null,
      sourceLanguage: (r.source_language as string) ?? null,
      note: (r.note as string) ?? null,
      rationale: (r.rationale as string) ?? null,
      queuePriority: (r.queue_priority as number) ?? 0,
      createdAt: (r.created_at as string) ?? "",
      attachmentPath: (r.attachment_path as string) ?? null,
      queueFlag: (r.queue_flag as string) ?? null,
      idempotencyKey: (r.idempotency_key as string) ?? null,
      qualifyMode: r.qualify_mode === 1,
      checkerProvider: (r.checker_provider as string) ?? null,
      scores: {
        novelty: (r.novelty as number) ?? 0,
        relevance: (r.relevance as number) ?? 0,
        sourceStrength: (r.source_strength as number) ?? 0,
        overall: (r.overall as number) ?? 0,
        direction: ((r.direction as Direction) ?? "yes") as Direction,
        contradictsStrongOdds: r.contradicts_strong_odds === 1,
        safetyPassed: r.safety_passed === 1,
        verdictPrediction: (r.verdict_prediction as string) ?? undefined,
        rationale: (r.rationale as string) ?? undefined,
      },
    }));
  }

  getCandidateNotesForMarket(marketAddress: string): string[] {
    const rows = this.db
      .prepare(
        "SELECT note FROM submissions WHERE market_address = ? AND note IS NOT NULL",
      )
      .all(marketAddress) as { note: string }[];
    return rows.map((r) => r.note);
  }

  /** All note texts we have ever submitted on a market (dup guard). */
  ownSubmissionTexts(marketAddress: string): string[] {
    return this.getCandidateNotesForMarket(marketAddress);
  }

  /** Note drafts already queued as candidates on a market (dup guard). */
  queuedCandidateNotes(marketAddress: string): string[] {
    const rows = this.db
      .prepare(
        "SELECT note FROM candidates WHERE market_address = ? AND note IS NOT NULL",
      )
      .all(marketAddress) as { note: string }[];
    return rows.map((r) => r.note);
  }

  // ---------- rejected_urls (stale-source memory) ----------

  /** Remember a fetched page that failed a gate — same URL+hash never refed. */
  markUrlRejected(url: string, contentHash: string, reason: string): void {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO rejected_urls (url, content_hash, reason, created_at)
         VALUES (?, ?, ?, ?)`,
      )
      .run(url, contentHash, reason, nowIso());
  }

  /** True when THIS exact page content already failed — a changed page (new
   *  hash) is a fresh candidate and passes through automatically. */
  isUrlRejected(url: string, contentHash: string): boolean {
    const row = this.db
      .prepare(
        "SELECT 1 AS x FROM rejected_urls WHERE url = ? AND content_hash = ?",
      )
      .get(url, contentHash);
    return row !== undefined;
  }

  /** Per-market rejection — remember that THIS URL failed a gate for THIS
   *  market so it is never re-fetched/re-checked inside the 6h TTL. */
  markMarketUrlRejected(
    marketAddress: string,
    url: string,
    reason: string,
  ): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO rejected_urls (url, content_hash, reason, created_at)
         VALUES (?, ?, ?, ?)`,
      )
      .run(url, `mkt:${marketAddress}`, reason, nowIso());
  }

  /** True while a per-market URL rejection is younger than `ttlMs` (6h). */
  isMarketUrlRejected(
    marketAddress: string,
    url: string,
    ttlMs = REJECTED_URL_TTL_MS,
    nowMs = Date.now(),
  ): boolean {
    const row = this.db
      .prepare(
        "SELECT created_at AS c FROM rejected_urls WHERE url = ? AND content_hash = ?",
      )
      .get(url, `mkt:${marketAddress}`) as { c: string } | undefined;
    return !!row && nowMs - Date.parse(row.c) < ttlMs;
  }

  /** Research coverage for the private admin panel — never public. */
  coverageStats(): {
    openMarkets: number;
    researchedMarkets: number;
    marketsWithAccepted: number;
  } {
    const open = this.db
      .prepare(
        `SELECT COUNT(*) AS n,
                SUM(CASE WHEN last_researched_at IS NOT NULL THEN 1 ELSE 0 END) AS researched
         FROM markets WHERE status = 'open' AND evidence_open = 1`,
      )
      .get() as { n: number; researched: number | null };
    const acc = this.db
      .prepare(
        "SELECT COUNT(DISTINCT market_address) AS n FROM submissions WHERE verdict = 'accepted'",
      )
      .get() as { n: number };
    return {
      openMarkets: open.n,
      researchedMarkets: open.researched ?? 0,
      marketsWithAccepted: acc.n,
    };
  }

  // ---------- fact_check_cache ----------

  factCheckCacheGet(key: string, ttlMs = 6 * 3600e3): number | null {
    const row = this.db
      .prepare("SELECT score, created_at FROM fact_check_cache WHERE key = ?")
      .get(key) as { score: number; created_at: string } | undefined;
    if (!row) return null;
    if (Date.now() - Date.parse(row.created_at) > ttlMs) return null;
    return row.score;
  }

  factCheckCacheSet(key: string, score: number): void {
    this.db
      .prepare(
        "INSERT OR REPLACE INTO fact_check_cache (key, score, created_at) VALUES (?, ?, ?)",
      )
      .run(key, score, nowIso());
  }

  // ---------- learn table / cost-per-submit ----------

  /** Learn Loop rows: every judged/pending submission's outcome profile. */
  learnTable(limit = 40): {
    marketAddress: string;
    marketQuestion: string;
    sourceType: string | null;
    sourceLanguage: string | null;
    directionVsOdds: string | null;
    direction: string | null;
    bountyUsd: number | null;
    zeroPayReason: string | null;
    verdict: string | null;
    judgedAt: string | null;
    createdAt: string;
  }[] {
    const rows = this.db
      .prepare(
        `SELECT s.market_address, s.direction, s.direction_vs_odds,
                s.source_type, s.source_language, s.bounty_amount,
                s.zero_pay_reason, s.verdict, s.judged_at, s.created_at,
                COALESCE(m.question, s.market_address) AS question
         FROM submissions s
         LEFT JOIN markets m ON m.address = s.market_address
         ORDER BY s.id DESC LIMIT ?`,
      )
      .all(limit) as Record<string, unknown>[];
    return rows.map((r) => ({
      marketAddress: r.market_address as string,
      marketQuestion: (r.question as string) ?? "",
      sourceType: (r.source_type as string) ?? null,
      sourceLanguage: (r.source_language as string) ?? null,
      directionVsOdds: (r.direction_vs_odds as string) ?? null,
      direction: (r.direction as string) ?? null,
      bountyUsd:
        r.bounty_amount != null ? Number(r.bounty_amount) : null,
      zeroPayReason: (r.zero_pay_reason as string) ?? null,
      verdict: (r.verdict as string) ?? null,
      judgedAt: (r.judged_at as string) ?? null,
      createdAt: (r.created_at as string) ?? "",
    }));
  }

  /**
   * Learn multiplier: boost (source_type, language) pairs and market
   * categories that actually paid; deprioritize ones that earned $0 at
   * least twice. Bounded 0.35–1.8; neutral when there is too little data.
   */
  learnMultiplier(
    sourceType?: string | null,
    sourceLanguage?: string | null,
    marketCategory?: string | null,
  ): number {
    const payCol =
      "CAST(COALESCE(bounty_amount,'0') AS REAL) AS pay, verdict";
    // Duplicate verdicts are replay fraud, not evidence the source type is
    // bad — only non-duplicate $0 outcomes count toward a penalty, and only
    // after >=3 of them.
    const nonDupZero = (rows: { pay: number; verdict: string | null }[]) =>
      rows.filter((r) => r.pay <= 0 && r.verdict !== "duplicate").length;
    // Only query when a real source type was supplied — a null param would
    // degenerate to source_type = source_type and match every judged row.
    let stFactor = 1.0;
    if (sourceType && sourceType.trim()) {
      const pairRows =
        sourceLanguage && sourceLanguage.trim()
          ? (this.db
              .prepare(
                `SELECT ${payCol} FROM submissions
                 WHERE judged_at IS NOT NULL
                   AND LOWER(COALESCE(source_type,'')) = LOWER(?)
                   AND LOWER(COALESCE(source_language,'')) = LOWER(?)`,
              )
              .all(sourceType, sourceLanguage) as { pay: number; verdict: string | null }[])
          : [];
      // Fall back to source-type alone when the (type, language) pair is thin.
      const stRows =
        pairRows.length >= 2
          ? pairRows
          : (this.db
              .prepare(
                `SELECT ${payCol} FROM submissions
                 WHERE judged_at IS NOT NULL
                   AND LOWER(COALESCE(source_type,'')) = LOWER(?)`,
              )
              .all(sourceType) as { pay: number; verdict: string | null }[]);
      const stPaid = stRows.filter((r) => r.pay > 0).length;
      stFactor =
        stPaid >= 1
          ? Math.min(1.45, 1.15 + 0.3 * (stPaid / stRows.length))
          : nonDupZero(stRows) >= 3
            ? 0.65
            : 1.0;
    }

    let catFactor = 1.0;
    if (marketCategory) {
      const catRows = this.db
        .prepare(
          `SELECT CAST(COALESCE(s.bounty_amount,'0') AS REAL) AS pay,
                  s.verdict AS verdict
           FROM submissions s
           LEFT JOIN markets m ON m.address = s.market_address
           WHERE s.judged_at IS NOT NULL
             AND LOWER(COALESCE(s.market_category, m.category, '')) = LOWER(?)`,
        )
        .all(marketCategory) as { pay: number; verdict: string | null }[];
      const catPaid = catRows.filter((r) => r.pay > 0).length;
      catFactor =
        catPaid >= 1
          ? Math.min(1.35, 1.1 + 0.25 * (catPaid / catRows.length))
          : nonDupZero(catRows) >= 3
            ? 0.7
            : 1.0;
    }
    return Math.max(0.6, Math.min(1.8, stFactor * catFactor));
  }

  // ---------- qualification safety net ----------

  /**
   * judged (non-manipulation) + pending submissions and the distinct
   * markets they span — the qualify-mode buffer accounting.
   */
  qualificationCounts(): {
    judged: number;
    pending: number;
    total: number;
    distinctMarkets: number;
  } {
    const row = this.db
      .prepare(
        `SELECT
           SUM(CASE WHEN judged_at IS NOT NULL AND COALESCE(verdict,'') NOT IN ('manipulation','rejected') AND COALESCE(status,'') != 'rejected' THEN 1 ELSE 0 END) AS judged,
           SUM(CASE WHEN judged_at IS NULL AND status IN ('queued','judging','submitted','pending') THEN 1 ELSE 0 END) AS pending
         FROM submissions`,
      )
      .get() as { judged: number | null; pending: number | null };
    const dm = this.db
      .prepare(
        `SELECT COUNT(DISTINCT market_address) AS n FROM submissions
         WHERE (judged_at IS NOT NULL AND COALESCE(verdict,'') NOT IN ('manipulation','rejected') AND COALESCE(status,'') != 'rejected')
            OR (judged_at IS NULL AND status IN ('queued','judging','submitted','pending'))`,
      )
      .get() as { n: number };
    const judged = row.judged ?? 0;
    const pending = row.pending ?? 0;
    return {
      judged,
      pending,
      total: judged + pending,
      distinctMarkets: dm.n,
    };
  }

  /** Qualify-mode submissions already sent today (UTC day). */
  qualifySubmitsToday(day = utcDay()): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM submissions
         WHERE qualify_mode = 1 AND substr(created_at, 1, 10) = ?`,
      )
      .get(day) as { n: number };
    return row.n;
  }

  /** DeepSeek cost per live submit. */
  costPerSubmitUsd(): number {
    const subs = this.db
      .prepare("SELECT COUNT(*) AS n FROM submissions")
      .get() as { n: number };
    return this.deepseekSpendUsd() / Math.max(1, subs.n);
  }

  /** Submissions created today (UTC day). */
  submitsTodayUtc(): number {
    const day = nowIso().slice(0, 10);
    const row = this.db
      .prepare(
        "SELECT COUNT(*) AS n FROM submissions WHERE substr(created_at,1,10) = ?",
      )
      .get(day) as { n: number };
    return row.n;
  }

  /** Submissions created in the current UTC hour. */
  submitsThisHourUtc(): number {
    const hour = nowIso().slice(0, 13);
    const row = this.db
      .prepare(
        "SELECT COUNT(*) AS n FROM submissions WHERE substr(created_at,1,13) = ?",
      )
      .get(hour) as { n: number };
    return row.n;
  }

  /** Top blocked/rejected candidates today — for the qualifier-pace alert. */
  blockedToday(limit = 3): {
    marketAddress: string;
    claim: string;
    blockReason: string | null;
    status: string;
  }[] {
    const day = nowIso().slice(0, 10);
    const rows = this.db
      .prepare(
        `SELECT market_address, claim, block_reason, status FROM candidates
         WHERE substr(created_at,1,10) = ?
           AND (block_reason IS NOT NULL OR status LIKE 'rejected%' OR status = 'blocked')
         ORDER BY id DESC LIMIT ?`,
      )
      .all(day, limit) as Record<string, unknown>[];
    return rows.map((r) => ({
      marketAddress: r.market_address as string,
      claim: ((r.claim as string) ?? "").slice(0, 120),
      blockReason: (r.block_reason as string) ?? (r.status as string),
      status: r.status as string,
    }));
  }

  // ---------- submissions ----------

  recordSubmission(s: {
    delphiId?: string;
    candidateId?: number;
    marketAddress: string;
    direction?: Direction;
    note?: string;
    status?: string;
    predictedOverall?: number;
    rawJson?: string;
    secondOpinionProvider?: string;
    secondOpinionOverall?: number;
    secondOpinionJson?: string;
    sourceType?: string;
    sourceLanguage?: string;
    /** "contrarian" | "confirming" vs live market odds (learn loop). */
    directionVsOdds?: string;
    /** Submitted under qualify-mode relaxations (counts vs the 6/day cap). */
    qualifyMode?: boolean;
    /** Market category snapshot for the Learn loop. */
    marketCategory?: string;
  }): number {
    const now = nowIso();
    const res = this.db
      .prepare(
        `INSERT INTO submissions (
          delphi_id, candidate_id, market_address, direction, note, status,
          predicted_overall, raw_json,
          second_opinion_provider, second_opinion_overall, second_opinion_json,
          source_type, source_language, direction_vs_odds,
          qualify_mode, market_category,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        s.delphiId ?? null,
        s.candidateId ?? null,
        s.marketAddress,
        s.direction ?? null,
        s.note ?? null,
        s.status ?? "queued",
        s.predictedOverall ?? null,
        s.rawJson ?? null,
        s.secondOpinionProvider ?? null,
        s.secondOpinionOverall ?? null,
        s.secondOpinionJson ?? null,
        s.sourceType ?? null,
        s.sourceLanguage ?? null,
        s.directionVsOdds ?? null,
        s.qualifyMode ? 1 : 0,
        s.marketCategory ?? null,
        now,
        now,
      );
    return Number(res.lastInsertRowid);
  }

  updateSubmissionByDelphiId(
    delphiId: string,
    fields: {
      status?: string;
      verdict?: string;
      bountyAmount?: string;
      zeroPayReason?: string;
      settlementUpTo?: string;
      discordMessageId?: string;
      judged?: boolean;
      rawJson?: string;
    },
  ): void {
    const sets: string[] = ["updated_at = ?"];
    const vals: unknown[] = [nowIso()];
    if (fields.status !== undefined) {
      sets.push("status = ?");
      vals.push(fields.status);
    }
    if (fields.verdict !== undefined) {
      sets.push("verdict = ?");
      vals.push(fields.verdict);
    }
    if (fields.bountyAmount !== undefined) {
      sets.push("bounty_amount = ?");
      vals.push(fields.bountyAmount);
    }
    if (fields.zeroPayReason !== undefined) {
      sets.push("zero_pay_reason = ?");
      vals.push(fields.zeroPayReason);
    }
    if (fields.settlementUpTo !== undefined) {
      sets.push("settlement_up_to = ?");
      vals.push(fields.settlementUpTo);
    }
    if (fields.discordMessageId !== undefined) {
      sets.push("discord_message_id = ?");
      vals.push(fields.discordMessageId);
    }
    if (fields.judged) {
      sets.push("judged_at = ?");
      vals.push(nowIso());
    }
    if (fields.rawJson !== undefined) {
      sets.push("raw_json = ?");
      vals.push(fields.rawJson);
    }
    this.db
      .prepare(`UPDATE submissions SET ${sets.join(", ")} WHERE delphi_id = ?`)
      .run(...vals, delphiId);
  }

  setDiscordMessageId(submissionRowId: number, messageId: string): void {
    this.db
      .prepare("UPDATE submissions SET discord_message_id = ? WHERE id = ?")
      .run(messageId, submissionRowId);
  }

  getSubmissionByDelphiId(delphiId: string): SubmissionRecord | null {
    const row = this.db
      .prepare("SELECT * FROM submissions WHERE delphi_id = ?")
      .get(delphiId) as Record<string, unknown> | undefined;
    return row ? this.rowToSubmission(row) : null;
  }

  getSubmissionById(id: number): SubmissionRecord | null {
    const row = this.db
      .prepare("SELECT * FROM submissions WHERE id = ?")
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.rowToSubmission(row) : null;
  }

  /** Latest real submission on a market — same-market cooldown gate input. */
  lastSubmissionForMarket(
    marketAddress: string,
  ): (SubmissionRecord & { sourceUrl?: string | null }) | null {
    const row = this.db
      .prepare(
        `SELECT s.*, c.source_url AS candidate_source_url
         FROM submissions s
         LEFT JOIN candidates c ON c.id = s.candidate_id
         WHERE s.market_address = ?
         AND s.status NOT IN ('dry_run_preview')
         ORDER BY s.created_at DESC LIMIT 1`,
      )
      .get(marketAddress) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      ...this.rowToSubmission(row),
      sourceUrl:
        (row.candidate_source_url as string) ??
        (row.source_url as string) ??
        null,
    };
  }

  /** Recent submissions on a market (latest first) with the candidate's
   *  source URL + effective source type — powers the split same-source vs
   *  different-source cooldown. */
  recentSubmissionsForMarket(
    marketAddress: string,
    limit = 10,
  ): {
    createdAt: string;
    note: string | null;
    sourceUrl: string | null;
    sourceType: string | null;
  }[] {
    const rows = this.db
      .prepare(
        `SELECT s.created_at, s.note, c.source_url,
                COALESCE(s.source_type, c.source_type) AS source_type
         FROM submissions s
         LEFT JOIN candidates c ON c.id = s.candidate_id
         WHERE s.market_address = ?
           AND s.status NOT IN ('dry_run_preview')
         ORDER BY s.created_at DESC
         LIMIT ?`,
      )
      .all(marketAddress, limit) as {
      created_at: string;
      note: string | null;
      source_url: string | null;
      source_type: string | null;
    }[];
    return rows.map((r) => ({
      createdAt: r.created_at,
      note: r.note,
      sourceUrl: r.source_url,
      sourceType: r.source_type,
    }));
  }

  /** Per-category conversion + earned USD — 3h performance summary input. */
  categoryEarningsSummary(): {
    category: string;
    paid: number;
    total: number;
    earnedUsd: number;
  }[] {
    const rows = this.db
      .prepare(
        `SELECT COALESCE(NULLIF(s.market_category,''), m.category, 'uncategorized') AS cat,
                SUM(CASE WHEN CAST(COALESCE(s.bounty_amount,'0') AS REAL) > 0 THEN 1 ELSE 0 END) AS paid,
                COUNT(*) AS total,
                COALESCE(SUM(CAST(COALESCE(s.bounty_amount,'0') AS REAL)), 0) / 1000000.0 AS earned
         FROM submissions s
         LEFT JOIN markets m ON m.address = s.market_address
         WHERE s.status NOT IN ('dry_run_preview')
         GROUP BY cat
         ORDER BY earned DESC, cat ASC`,
      )
      .all() as { cat: string; paid: number; total: number; earned: number }[];
    return rows.map((r) => ({
      category: r.cat,
      paid: r.paid,
      total: r.total,
      earnedUsd: r.earned,
    }));
  }

  /** All our submissions on a market — used to decide whether a settled
   *  market outcome alert is even ours to report. */
  submissionsForMarket(marketAddress: string): SubmissionRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM submissions WHERE market_address = ?")
      .all(marketAddress) as Record<string, unknown>[];
    return rows.map((r) => this.rowToSubmission(r));
  }

  /** Most recently judged submissions — verdicts feed for the web UI. */
  listJudgedSubmissions(limit = 20): SubmissionRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM submissions WHERE judged_at IS NOT NULL
         ORDER BY judged_at DESC LIMIT ?`,
      )
      .all(limit) as Record<string, unknown>[];
    return rows.map((r) => this.rowToSubmission(r));
  }

  /** Full raw_json verdict payload for a submission (judge reason etc.). */
  submissionRawJson(id: number): Record<string, unknown> | null {
    const row = this.db
      .prepare("SELECT raw_json FROM submissions WHERE id = ?")
      .get(id) as { raw_json: string | null } | undefined;
    if (!row?.raw_json) return null;
    try {
      return JSON.parse(row.raw_json) as Record<string, unknown>;
    } catch {
      return null;
    }
  }

  /** Open markets — pot-drain tracker for the web UI. */
  listOpenMarkets(): MarketRow[] {
    const rows = this.db
      .prepare("SELECT * FROM markets WHERE status = 'open'")
      .all() as Record<string, unknown>[];
    return rows.map((r) => this.rowToMarket(r));
  }

  listActiveSubmissions(): SubmissionRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM submissions
         WHERE status IN ('queued','judging','submitted','pending')
         ORDER BY id DESC LIMIT 200`,
      )
      .all() as Record<string, unknown>[];
    return rows.map((r) => this.rowToSubmission(r));
  }

  private rowToSubmission(row: Record<string, unknown>): SubmissionRecord {
    return {
      id: row.id as number,
      delphiId: (row.delphi_id as string) ?? null,
      candidateId: (row.candidate_id as number) ?? null,
      marketAddress: row.market_address as string,
      direction: (row.direction as Direction) ?? null,
      note: (row.note as string) ?? null,
      status: row.status as string,
      verdict: (row.verdict as string) ?? null,
      bountyAmount: (row.bounty_amount as string) ?? null,
      zeroPayReason: (row.zero_pay_reason as string) ?? null,
      settlementUpTo: (row.settlement_up_to as string) ?? null,
      discordMessageId: (row.discord_message_id as string) ?? null,
      createdAt: row.created_at as string,
      updatedAt: row.updated_at as string,
      judgedAt: (row.judged_at as string) ?? null,
      predictedOverall: (row.predicted_overall as number) ?? null,
      sourceType: (row.source_type as string) ?? null,
      sourceLanguage: (row.source_language as string) ?? null,
    };
  }

  /** Accepted (verdict set, not rejected) submissions on a market — for depth scoring. */
  acceptedOnMarket(marketAddress: string): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM submissions
         WHERE market_address = ? AND verdict IS NOT NULL
           AND verdict NOT IN ('rejected','manipulation')`,
      )
      .get(marketAddress) as { n: number };
    return row.n;
  }

  totalSubmissionsOnMarket(marketAddress: string): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS n FROM submissions WHERE market_address = ?")
      .get(marketAddress) as { n: number };
    return row.n;
  }

  /**
   * True when a JUDGED submission on this market already earned $0 with the
   * SAME source type (non-empty, case-insensitive) or the SAME source URL
   * hostname — re-proposing it just repeats a proven $0.
   */
  hasZeroPaySameSource(
    marketAddress: string,
    sourceType?: string | null,
    sourceUrl?: string | null,
    opts?: {
      market?: Pick<
        CompetitionMarket,
        "question" | "resolutionCriteria" | "listedAt"
      >;
      note?: string | null;
      claim?: string | null;
      createdAt?: string | null;
      updatedAtUtc?: string | null;
      nowMs?: number;
    },
  ): boolean {
    const rows = this.db
      .prepare(
        `SELECT s.source_type AS st, c.source_type AS ct, c.source_url AS cu,
                s.created_at AS sub_created_at, s.note AS sub_note,
                c.claim AS cand_claim
         FROM submissions s
         LEFT JOIN candidates c ON c.id = s.candidate_id
         WHERE s.market_address = ?
           AND s.judged_at IS NOT NULL
           AND CAST(COALESCE(s.bounty_amount, '0') AS REAL) <= 0`,
      )
      .all(marketAddress) as {
        st: string | null;
        ct: string | null;
        cu: string | null;
        sub_created_at: string | null;
        sub_note: string | null;
        cand_claim: string | null;
      }[];
    if (!rows.length) return false;
    const st = sourceType?.trim().toLowerCase() || null;
    const host = (() => {
      try {
        return sourceUrl ? new URL(sourceUrl).hostname.toLowerCase() : null;
      } catch {
        return null;
      }
    })();
    if (!st && !host) return false;
    const matched = rows.filter((r) => {
      const rowType = (r.st ?? r.ct)?.trim().toLowerCase() || null;
      if (st && rowType && rowType === st) return true;
      if (host && r.cu) {
        try {
          if (new URL(r.cu).hostname.toLowerCase() === host) return true;
        } catch {
          /* malformed url */
        }
      }
      return false;
    });
    if (!matched.length) return false;

    // Fresh target-date official feed bypass — a NEW dated reading from an
    // official live feed (Elexon/CAISO/REE/METAR/USDM/Wikipedia/SWPC/GitHub)
    // is NOT the same $0 evidence re-submitted: the earlier judged row cited
    // an older reading/day, so this fresh payload is genuinely new.
    if (opts && isOfficialLiveFeedSource(sourceType, sourceUrl)) {
      const priorText = (r: (typeof matched)[number]) =>
        `${r.sub_note ?? ""} ${r.cand_claim ?? ""}`;
      const candText = `${opts.claim ?? ""} ${opts.note ?? ""}`;
      const latest = matched.reduce((a, b) =>
        Date.parse(b.sub_created_at ?? "") > Date.parse(a.sub_created_at ?? "")
          ? b
          : a,
      );
      const latestMs = Date.parse(latest.sub_created_at ?? "");
      const candMs =
        Date.parse(opts.updatedAtUtc ?? "") ||
        Date.parse(opts.createdAt ?? "") ||
        (opts.nowMs ?? NaN);
      const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);
      const nearDup = matched.some((r) =>
        isNearDuplicateText(candText, priorText(r)),
      );

      // (a) Target-date bypass — the candidate cites an exact market target
      // date (YYYY-MM-DD) that no prior $0 row cited, or a materially newer
      // non-duplicate reading of it (>4h newer or a newer UTC day).
      if (opts.market) {
        const targetDays = new Set(
          extractTargetInstants(opts.market as CompetitionMarket).map((d) =>
            d.toISOString().slice(0, 10),
          ),
        );
        const citedTarget = [
          ...(candText.match(/\b\d{4}-\d{2}-\d{2}(?!\d)/g) ?? []),
        ].find((d) => targetDays.has(d));
        if (citedTarget) {
          const priorCites = matched.some((r) =>
            priorText(r).includes(citedTarget),
          );
          const materiallyNewer =
            Number.isFinite(candMs) &&
            Number.isFinite(latestMs) &&
            (candMs - latestMs > 4 * 3600e3 || dayOf(candMs) > dayOf(latestMs));
          if (!priorCites || (!nearDup && materiallyNewer)) return false;
        }
      }
      // (b) Newer-day bypass — strictly newer UTC calendar day than the
      // latest matching $0 row and not a near-duplicate payload (empty text
      // e.g. market-ranking checks always bypasses on a newer day).
      if (
        Number.isFinite(candMs) &&
        Number.isFinite(latestMs) &&
        dayOf(candMs) > dayOf(latestMs) &&
        (!candText.trim() || !nearDup)
      ) {
        return false;
      }
    }
    return true;
  }

  /** Count of submissions that actually earned (bounty_amount > 0). */
  paidCount(): number {
    const row = this.db
      .prepare(
        "SELECT COUNT(*) AS n FROM submissions WHERE CAST(COALESCE(bounty_amount,'0') AS REAL) > 0",
      )
      .get() as { n: number };
    return row.n;
  }

  /**
   * Top near-miss candidates since `sinceIso` — for the 2-hour Stall Alarm.
   * Includes pending/held approval picks so the alarm can auto-send the best
   * fallback. Ordered by the strongest model agreement first.
   */
  recentNearMisses(
    sinceIso: string,
    limit = 5,
  ): {
    id: number;
    marketAddress: string;
    marketQuestion: string | null;
    direction: Direction | null;
    sourceUrl: string | null;
    sourceType: string | null;
    note: string | null;
    claim: string | null;
    status: string;
    overall: number | null;
    secondOpinionOverall: number | null;
    safetyPassed: boolean;
    blockReason: string | null;
    attachmentPath: string | null;
    idempotencyKey: string | null;
  }[] {
    const rows = this.db
      .prepare(
        `SELECT c.*, m.question AS market_question FROM candidates c
         LEFT JOIN markets m ON m.address = c.market_address
         WHERE c.created_at >= ?
           AND (c.status IN ('rejected_gate','rejected_second_opinion','rejected_precheck','borderline')
                OR EXISTS (
                  SELECT 1 FROM pending_approvals p
                  WHERE p.candidate_id = c.id AND p.status IN ('pending','held')
                ))
         ORDER BY COALESCE(c.overall, 0) DESC, COALESCE(c.second_opinion_overall, 0) DESC
         LIMIT ?`,
      )
      .all(sinceIso, limit) as Record<string, unknown>[];
    return rows.map((r) => ({
      id: r.id as number,
      marketAddress: r.market_address as string,
      marketQuestion: (r.market_question as string) ?? null,
      direction: (r.direction as Direction) ?? null,
      sourceUrl: (r.source_url as string) ?? null,
      sourceType: (r.source_type as string) ?? null,
      note: (r.note as string) ?? null,
      claim: (r.claim as string) ?? null,
      status: r.status as string,
      overall: (r.overall as number) ?? null,
      secondOpinionOverall: (r.second_opinion_overall as number) ?? null,
      safetyPassed: r.safety_passed === 1,
      blockReason: (r.block_reason as string) ?? null,
      attachmentPath: (r.attachment_path as string) ?? null,
      idempotencyKey: (r.idempotency_key as string) ?? null,
    }));
  }

  judgedCount(): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS n FROM submissions WHERE judged_at IS NOT NULL")
      .get() as { n: number };
    return row.n;
  }

  distinctJudgedMarkets(): number {
    const row = this.db
      .prepare(
        "SELECT COUNT(DISTINCT market_address) AS n FROM submissions WHERE judged_at IS NOT NULL",
      )
      .get() as { n: number };
    return row.n;
  }

  /** Consecutive accepted-but-$0 verdicts; resets on any paid verdict. */
  recordJudgedOutcome(paidUsd: number): number {
    const prev = Number(this.getState("consecutive_zero_pay") ?? "0") || 0;
    const next = paidUsd > 0 ? 0 : prev + 1;
    this.setState("consecutive_zero_pay", String(next));
    if (paidUsd > 0) this.setState("last_paid_at", nowIso());
    return next;
  }

  consecutiveZeroPay(): number {
    return Number(this.getState("consecutive_zero_pay") ?? "0") || 0;
  }

  lastPaidAt(): string | null {
    return this.getState("last_paid_at");
  }

  dailyStats(day = utcDay()): {
    submissionsToday: number;
    judgedToday: number;
    earnedTodayUsd: number;
    earnedTotalUsd: number;
    judgementEarnedUsd: number;
    bestToday: { marketAddress: string; bountyUsd: number } | null;
  } {
    const today = this.db
      .prepare(
        `SELECT COUNT(*) AS n,
                COALESCE(SUM(CAST(COALESCE(bounty_amount,'0') AS REAL)),0) AS earned
         FROM submissions WHERE substr(created_at,1,10) = ?`,
      )
      .get(day) as { n: number; earned: number };
    const judged = this.db
      .prepare(
        "SELECT COUNT(*) AS n FROM submissions WHERE substr(judged_at,1,10) = ?",
      )
      .get(day) as { n: number };
    const totals = this.db
      .prepare(
        `SELECT COALESCE(SUM(CAST(COALESCE(bounty_amount,'0') AS REAL)),0) AS total,
                COALESCE(SUM(CAST(COALESCE(settlement_up_to,'0') AS REAL)),0) AS settle
         FROM submissions`,
      )
      .get() as { total: number; settle: number };
    const best = this.db
      .prepare(
        `SELECT market_address, CAST(COALESCE(bounty_amount,'0') AS REAL) AS b
         FROM submissions WHERE substr(created_at,1,10) = ? AND bounty_amount IS NOT NULL
         ORDER BY b DESC LIMIT 1`,
      )
      .get(day) as { market_address: string; b: number } | undefined;

    return {
      submissionsToday: today.n,
      judgedToday: judged.n,
      earnedTodayUsd: today.earned / 1e6,
      earnedTotalUsd: totals.total / 1e6,
      judgementEarnedUsd: totals.total / 1e6,
      bestToday:
        best && best.b > 0
          ? { marketAddress: best.market_address, bountyUsd: best.b / 1e6 }
          : null,
    };
  }

  /** After 5+ judged submissions: avg predicted score vs actual paid rate. */
  calibrationStats(): {
    judged: number;
    avgPredictedOverall: number;
    /** Avg calibrated second-opinion overall on judged submissions. */
    avgSecondOpinionOverall: number | null;
    paidRate: number;
    avgBountyUsd: number;
  } | null {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS n,
                AVG(predicted_overall) AS avg_pred,
                AVG(second_opinion_overall) AS avg_so,
                AVG(CASE WHEN CAST(COALESCE(bounty_amount,'0') AS REAL) > 0 THEN 1.0 ELSE 0.0 END) AS paid_rate,
                AVG(CAST(COALESCE(bounty_amount,'0') AS REAL)) AS avg_bounty
         FROM submissions
         WHERE judged_at IS NOT NULL AND predicted_overall IS NOT NULL`,
      )
      .get() as {
      n: number;
      avg_pred: number | null;
      avg_so: number | null;
      paid_rate: number | null;
      avg_bounty: number | null;
    };
    if (!row || row.n < 5 || row.avg_pred === null) return null;
    return {
      judged: row.n,
      avgPredictedOverall: row.avg_pred,
      avgSecondOpinionOverall: row.avg_so,
      paidRate: row.paid_rate ?? 0,
      avgBountyUsd: (row.avg_bounty ?? 0) / 1e6,
    };
  }

  // ---------- leaderboard_snapshots ----------

  saveLeaderboardSnapshot(s: LeaderboardSnapshot): void {
    this.db
      .prepare(
        `INSERT INTO leaderboard_snapshots
           (captured_at, our_rank, our_confirmed_value, our_judgement_bounties, our_settlement_bounties, top_json)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        s.capturedAt,
        s.ourRank,
        s.ourConfirmedValue,
        s.ourJudgementBounties ?? null,
        s.ourSettlementBounties ?? null,
        JSON.stringify(s.top),
      );
  }

  latestLeaderboardSnapshot(): LeaderboardSnapshot | null {
    return this.leaderboardSnapshotAt(0);
  }

  /** Previous snapshot (one before latest) — Leader Spy hour-over-hour delta. */
  previousLeaderboardSnapshot(): LeaderboardSnapshot | null {
    return this.leaderboardSnapshotAt(1);
  }

  private leaderboardSnapshotAt(offset: number): LeaderboardSnapshot | null {
    const row = this.db
      .prepare(
        "SELECT * FROM leaderboard_snapshots ORDER BY id DESC LIMIT 1 OFFSET ?",
      )
      .get(offset) as
      | {
          captured_at: string;
          our_rank: number | null;
          our_confirmed_value: string | null;
          our_judgement_bounties: string | null;
          our_settlement_bounties: string | null;
          top_json: string;
        }
      | undefined;
    if (!row) return null;
    return {
      capturedAt: row.captured_at,
      ourRank: row.our_rank,
      ourConfirmedValue: row.our_confirmed_value,
      ourJudgementBounties: row.our_judgement_bounties,
      ourSettlementBounties: row.our_settlement_bounties,
      top: JSON.parse(row.top_json) as LeaderboardEntry[],
    };
  }

  // ---------- release_calendar (Release Sniper) ----------

  upsertReleaseEntry(e: {
    marketAddress: string;
    eventType: string;
    scheduledUtc: string;
    officialUrl: string | null;
    description: string;
    windowBeforeMin?: number;
    windowAfterMin?: number;
    resultsOnly?: boolean;
    windowStartUtc?: string | null;
    windowEndUtc?: string | null;
    cutoffUtc?: string | null;
    snipeMode?: string;
  }): void {
    this.db
      .prepare(
        `INSERT INTO release_calendar
           (market_address, event_type, scheduled_utc, official_url, description,
            window_before_min, window_after_min, results_only,
            window_start_utc, window_end_utc, cutoff_utc, snipe_mode)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(market_address) DO UPDATE SET
           event_type = excluded.event_type,
           scheduled_utc = excluded.scheduled_utc,
           official_url = COALESCE(excluded.official_url, release_calendar.official_url),
           description = excluded.description,
           window_before_min = excluded.window_before_min,
           window_after_min = excluded.window_after_min,
           results_only = excluded.results_only,
           window_start_utc = excluded.window_start_utc,
           window_end_utc = excluded.window_end_utc,
           cutoff_utc = excluded.cutoff_utc,
           snipe_mode = excluded.snipe_mode,
           triggered = CASE WHEN release_calendar.scheduled_utc != excluded.scheduled_utc
                            THEN 0 ELSE release_calendar.triggered END,
           last_content_hash = CASE WHEN release_calendar.scheduled_utc != excluded.scheduled_utc
                                    THEN NULL ELSE release_calendar.last_content_hash END`,
      )
      .run(
        e.marketAddress,
        e.eventType,
        e.scheduledUtc,
        e.officialUrl,
        e.description,
        e.windowBeforeMin ?? 15,
        e.windowAfterMin ?? 120,
        e.resultsOnly ? 1 : 0,
        e.windowStartUtc ?? null,
        e.windowEndUtc ?? null,
        e.cutoffUtc ?? null,
        e.snipeMode ?? "release",
      );
  }

  /**
   * Calendar rows whose poll window is active right now and not yet fired.
   * Strict cutoff enforcement: a row is due ONLY inside its explicit
   * [window_start_utc, window_end_utc] window, and NEVER when now is past
   * `cutoff_utc - 15min` (CUTOFF_MARGIN) or the window itself breaches it.
   * Legacy rows without explicit windows fall back to scheduled ± margins.
   */
  dueReleaseEntries(nowMs = Date.now()): {
    marketAddress: string;
    eventType: string;
    scheduledUtc: string;
    officialUrl: string | null;
    description: string;
    lastContentHash: string | null;
    resultsOnly: boolean;
    windowBeforeMin: number;
    windowAfterMin: number;
    snipeMode: string;
  }[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM release_calendar WHERE triggered = 0 AND official_url IS NOT NULL`,
      )
      .all() as Record<string, unknown>[];
    const out: {
      marketAddress: string;
      eventType: string;
      scheduledUtc: string;
      officialUrl: string | null;
      description: string;
      lastContentHash: string | null;
      resultsOnly: boolean;
      windowBeforeMin: number;
      windowAfterMin: number;
      snipeMode: string;
    }[] = [];
    for (const r of rows) {
      const sched = Date.parse((r.scheduled_utc as string) ?? "");
      const beforeMin = (r.window_before_min as number) ?? 15;
      const afterMin = (r.window_after_min as number) ?? 120;
      const cutoffMs = Date.parse((r.cutoff_utc as string) ?? "");
      // 15-minute hard margin before the evidence cutoff (CUTOFF_MARGIN_MS).
      const maxEndMs = Number.isFinite(cutoffMs)
        ? cutoffMs - 15 * 60 * 1000
        : Infinity;
      const windowStartMs = r.window_start_utc
        ? Date.parse(r.window_start_utc as string)
        : sched - beforeMin * 60 * 1000;
      const windowEndMs = r.window_end_utc
        ? Date.parse(r.window_end_utc as string)
        : sched + afterMin * 60 * 1000;
      const due =
        Number.isFinite(windowStartMs) &&
        Number.isFinite(windowEndMs) &&
        windowStartMs <= maxEndMs &&
        windowEndMs <= maxEndMs &&
        nowMs >= windowStartMs &&
        nowMs <= windowEndMs &&
        nowMs <= maxEndMs;
      if (due) {
        out.push({
          marketAddress: r.market_address as string,
          eventType: (r.event_type as string) ?? "official_release",
          scheduledUtc: r.scheduled_utc as string,
          officialUrl: (r.official_url as string) ?? null,
          description: (r.description as string) ?? "",
          lastContentHash: (r.last_content_hash as string) ?? null,
          resultsOnly: (r.results_only as number) === 1,
          windowBeforeMin: beforeMin,
          windowAfterMin: afterMin,
          snipeMode: (r.snipe_mode as string) ?? "release",
        });
      }
    }
    return out;
  }

  /** Next upcoming release-calendar entry for a market (cooldown scheduling). */
  nextReleaseForMarket(marketAddress: string): {
    scheduledUtc: string;
    windowBeforeMin: number;
    windowStartUtc: string | null;
    snipeMode: string;
    eventType: string | null;
    resultsOnly: boolean;
    cutoffUtc: string | null;
    officialUrl: string | null;
  } | null {
    const r = this.db
      .prepare(
        `SELECT scheduled_utc, window_before_min, window_start_utc, snipe_mode, results_only, cutoff_utc, official_url, event_type
         FROM release_calendar WHERE market_address = ?`,
      )
      .get(marketAddress) as
      | {
          scheduled_utc: string;
          window_before_min: number | null;
          window_start_utc: string | null;
          snipe_mode: string | null;
          results_only: number | null;
          cutoff_utc: string | null;
          official_url: string | null;
          event_type: string | null;
        }
      | undefined;
    if (!r) return null;
    return {
      scheduledUtc: r.scheduled_utc,
      windowBeforeMin: r.window_before_min ?? 15,
      windowStartUtc: r.window_start_utc ?? null,
      snipeMode: r.snipe_mode ?? "release",
      eventType: r.event_type ?? null,
      resultsOnly: r.results_only === 1,
      cutoffUtc: r.cutoff_utc ?? null,
      officialUrl: r.official_url ?? null,
    };
  }

  /** All market addresses that already have at least one submission. */
  submittedMarketAddresses(): string[] {
    const rows = this.db
      .prepare(
        "SELECT DISTINCT market_address FROM submissions WHERE market_address IS NOT NULL AND market_address != ''",
      )
      .all() as { market_address: string }[];
    return rows.map((r) => r.market_address);
  }

  updateReleasePoll(marketAddress: string, contentHash: string): void {
    this.db
      .prepare(
        `UPDATE release_calendar SET last_polled_at = ?, last_content_hash = ?
         WHERE market_address = ?`,
      )
      .run(nowIso(), contentHash, marketAddress);
  }

  /** Wipe all calendar rows — deploy-time stale-snipe cleanup. */
  clearReleaseCalendar(): number {
    return Number(this.db.prepare("DELETE FROM release_calendar").run().changes);
  }

  deleteReleaseEntry(marketAddress: string): void {
    this.db
      .prepare("DELETE FROM release_calendar WHERE market_address = ?")
      .run(marketAddress);
  }

  /** Drop calendar rows for markets no longer in the open set. */
  pruneReleaseEntries(openAddresses: string[]): void {
    if (openAddresses.length === 0) {
      this.db.exec("DELETE FROM release_calendar");
      return;
    }
    const ph = openAddresses.map(() => "?").join(",");
    this.db
      .prepare(`DELETE FROM release_calendar WHERE market_address NOT IN (${ph})`)
      .run(...openAddresses);
  }

  markReleaseTriggered(marketAddress: string): void {
    this.db
      .prepare("UPDATE release_calendar SET triggered = 1 WHERE market_address = ?")
      .run(marketAddress);
  }

  clearReleaseTriggered(marketAddress: string): void {
    this.db
      .prepare("UPDATE release_calendar SET triggered = 0 WHERE market_address = ?")
      .run(marketAddress);
  }

  releaseCalendarRows(limit = 25): {
    marketAddress: string;
    eventType: string;
    scheduledUtc: string;
    description: string;
    triggered: boolean;
    windowStartUtc: string | null;
    windowEndUtc: string | null;
    cutoffUtc: string | null;
    snipeMode: string;
  }[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM release_calendar ORDER BY scheduled_utc ASC LIMIT ?`,
      )
      .all(limit) as Record<string, unknown>[];
    return rows.map((r) => ({
      marketAddress: r.market_address as string,
      eventType: (r.event_type as string) ?? "",
      scheduledUtc: (r.scheduled_utc as string) ?? "",
      description: (r.description as string) ?? "",
      triggered: r.triggered === 1,
      windowStartUtc: (r.window_start_utc as string) ?? null,
      windowEndUtc: (r.window_end_utc as string) ?? null,
      cutoffUtc: (r.cutoff_utc as string) ?? null,
      snipeMode: (r.snipe_mode as string) ?? "release",
    }));
  }

  // ---------- leader_spy_signals ----------

  insertLeaderSpySignal(s: {
    marketAddress: string;
    category?: string;
    potDropUsd: number;
    leaderJumpUsd: number;
    leaders: { wallet: string; label?: string; deltaUsd: number }[];
  }): number {
    const res = this.db
      .prepare(
        `INSERT INTO leader_spy_signals
           (captured_at, market_address, category, pot_drop_usd, leader_jump_usd, leaders_json)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        nowIso(),
        s.marketAddress,
        s.category ?? null,
        s.potDropUsd,
        s.leaderJumpUsd,
        JSON.stringify(s.leaders),
      );
    return Number(res.lastInsertRowid);
  }

  /** Signals recorded since `iso` — feeds market/category ranking boosts. */
  leaderSpySignalsSince(iso: string): {
    marketAddress: string;
    category: string | null;
    potDropUsd: number;
    leaderJumpUsd: number;
  }[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM leader_spy_signals WHERE captured_at >= ?
         ORDER BY captured_at DESC`,
      )
      .all(iso) as Record<string, unknown>[];
    return rows.map((r) => ({
      marketAddress: r.market_address as string,
      category: (r.category as string) ?? null,
      potDropUsd: (r.pot_drop_usd as number) ?? 0,
      leaderJumpUsd: (r.leader_jump_usd as number) ?? 0,
    }));
  }

  /**
   * Judgement-pot USD drops per market between the earliest snapshot at/after
   * `sinceIso` and the latest snapshot — Leader Spy's "who earned where".
   */
  potDropsSince(sinceIso: string): { marketAddress: string; dropUsd: number }[] {
    const rows = this.db
      .prepare(
        `SELECT market_address,
                MIN(captured_at) AS first_at, MAX(captured_at) AS last_at
         FROM market_snapshots WHERE captured_at >= ?
         GROUP BY market_address`,
      )
      .all(sinceIso) as { market_address: string; first_at: string; last_at: string }[];
    const out: { marketAddress: string; dropUsd: number }[] = [];
    const firstStmt = this.db.prepare(
      `SELECT judgement_remaining FROM market_snapshots
       WHERE market_address = ? AND captured_at = ?`,
    );
    const lastStmt = this.db.prepare(
      `SELECT judgement_remaining FROM market_snapshots
       WHERE market_address = ? AND captured_at = ?`,
    );
    for (const r of rows) {
      const first = firstStmt.get(r.market_address, r.first_at) as
        | { judgement_remaining: string | null }
        | undefined;
      const last = lastStmt.get(r.market_address, r.last_at) as
        | { judgement_remaining: string | null }
        | undefined;
      if (!first?.judgement_remaining || !last?.judgement_remaining) continue;
      const drop =
        (Number(first.judgement_remaining) - Number(last.judgement_remaining)) / 1e6;
      if (drop > 0.05) out.push({ marketAddress: r.market_address, dropUsd: drop });
    }
    return out;
  }

  /** Earliest live submission timestamp — qualification-pace anchor. */
  firstSubmissionAt(): string | null {
    const row = this.db
      .prepare("SELECT MIN(created_at) AS t FROM submissions")
      .get() as { t: string | null };
    return row.t;
  }

  /** Latest live submission timestamp — last_submitted_at boot repair. */
  latestSubmissionAt(): string | null {
    const row = this.db
      .prepare("SELECT MAX(created_at) AS t FROM submissions")
      .get() as { t: string | null };
    return row.t;
  }

  // ---------- watched_sources (aggressive engine) ----------

  upsertWatchedSource(s: {
    marketAddress: string;
    url: string;
    kind?: string;
    alternateUrls?: string[];
  }): void {
    this.db
      .prepare(
        `INSERT INTO watched_sources
           (market_address, url, kind, alternate_urls_json, created_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(market_address, url) DO UPDATE SET
           kind = excluded.kind,
           alternate_urls_json = COALESCE(excluded.alternate_urls_json, watched_sources.alternate_urls_json),
           active = 1`,
      )
      .run(
        s.marketAddress,
        s.url,
        s.kind ?? "page",
        s.alternateUrls?.length ? JSON.stringify(s.alternateUrls) : null,
        nowIso(),
      );
  }

  listWatchedSourcesForMarket(marketAddress: string): WatchedSourceRow[] {
    return this.db
      .prepare(
        `SELECT * FROM watched_sources
         WHERE market_address = ? AND active = 1 ORDER BY id`,
      )
      .all(marketAddress) as WatchedSourceRow[];
  }

  listActiveWatchedSources(): WatchedSourceRow[] {
    return this.db
      .prepare(`SELECT * FROM watched_sources WHERE active = 1 ORDER BY id`)
      .all() as WatchedSourceRow[];
  }

  /** Record one poll pass — stamps last_checked_at and, on real change,
   *  bumps change_count + last_changed_at + the conditional headers. */
  updateWatchedSourceCheck(
    id: number,
    u: {
      etag?: string | null;
      lastModified?: string | null;
      hash?: string | null;
      changed?: boolean;
      active?: boolean;
    },
  ): void {
    this.db
      .prepare(
        `UPDATE watched_sources SET
           etag = COALESCE(?, etag),
           last_modified = COALESCE(?, last_modified),
           last_hash = COALESCE(?, last_hash),
           last_checked_at = ?,
           last_changed_at = CASE WHEN ? THEN ? ELSE last_changed_at END,
           change_count = change_count + (CASE WHEN ? THEN 1 ELSE 0 END),
           active = COALESCE(?, active)
         WHERE id = ?`,
      )
      .run(
        u.etag ?? null,
        u.lastModified ?? null,
        u.hash ?? null,
        nowIso(),
        u.changed ? 1 : 0,
        u.changed ? nowIso() : null,
        u.changed ? 1 : 0,
        u.active === undefined ? null : u.active ? 1 : 0,
        id,
      );
  }

  /** Permanently delete a dead watched-source row (404/410 rediscovery). */
  deleteWatchedSource(id: number): void {
    this.db.prepare("DELETE FROM watched_sources WHERE id = ?").run(id);
  }

  // ---------- host_pacing (adaptive per-host speed) ----------

  getHostPacing(host: string): HostPacingRow | null {
    return (
      (this.db
        .prepare("SELECT * FROM host_pacing WHERE host = ?")
        .get(host) as HostPacingRow | undefined) ?? null
    );
  }

  upsertHostPacing(r: {
    host: string;
    intervalMs: number;
    cleanSinceMs: number | null;
    holdUntilMs: number;
    burstTolerant: boolean;
    lastCause: string | null;
    firstBlockedAt: number | null;
    recoveredAt: number | null;
  }): void {
    this.db
      .prepare(
        `INSERT INTO host_pacing
           (host, interval_ms, clean_since_ms, hold_until_ms, burst_tolerant,
            last_cause, first_blocked_at, recovered_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(host) DO UPDATE SET
           interval_ms = excluded.interval_ms,
           clean_since_ms = excluded.clean_since_ms,
           hold_until_ms = excluded.hold_until_ms,
           burst_tolerant = excluded.burst_tolerant,
           last_cause = excluded.last_cause,
           first_blocked_at = excluded.first_blocked_at,
           recovered_at = excluded.recovered_at,
           updated_at = excluded.updated_at`,
      )
      .run(
        r.host,
        Math.round(r.intervalMs),
        r.cleanSinceMs,
        r.holdUntilMs,
        r.burstTolerant ? 1 : 0,
        r.lastCause,
        r.firstBlockedAt,
        r.recoveredAt,
        nowIso(),
      );
  }

  listHostPacing(): HostPacingRow[] {
    return this.db
      .prepare("SELECT * FROM host_pacing ORDER BY host")
      .all() as HostPacingRow[];
  }

  /** Deactivate watchers whose market is no longer supplied. */
  pruneWatchedSources(activeMarketAddresses: ReadonlySet<string>): number {
    const rows = this.listActiveWatchedSources();
    let n = 0;
    const stmt = this.db.prepare(
      "UPDATE watched_sources SET active = 0 WHERE id = ?",
    );
    for (const r of rows) {
      if (!activeMarketAddresses.has(r.market_address)) {
        stmt.run(r.id);
        n++;
      }
    }
    return n;
  }

  watchedSourcesStats(sinceIso: string): {
    watchedSourcesCount: number;
    activeSources: number;
    changesDetected: number;
  } {
    const a = this.db
      .prepare(
        "SELECT COUNT(*) AS n, SUM(active) AS act FROM watched_sources",
      )
      .get() as { n: number; act: number | null };
    const c = this.db
      .prepare(
        "SELECT COALESCE(SUM(change_count),0) AS n FROM watched_sources WHERE last_changed_at >= ?",
      )
      .get(sinceIso) as { n: number };
    return {
      watchedSourcesCount: a.n,
      activeSources: a.act ?? 0,
      changesDetected: c.n,
    };
  }

  // ---------- prewritten_drafts (aggressive engine) ----------

  upsertPrewrittenDraft(d: {
    marketAddress: string;
    direction: Direction;
    draftText: string;
    sourceUrl?: string | null;
    scheduledUtc?: string | null;
  }): void {
    this.db
      .prepare(
        `INSERT INTO prewritten_drafts
           (market_address, direction, draft_text, source_url, scheduled_utc, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(market_address, direction) DO UPDATE SET
           draft_text = excluded.draft_text,
           source_url = excluded.source_url,
           scheduled_utc = excluded.scheduled_utc,
           updated_at = excluded.updated_at`,
      )
      .run(
        d.marketAddress,
        d.direction,
        d.draftText,
        d.sourceUrl ?? null,
        d.scheduledUtc ?? null,
        nowIso(),
        nowIso(),
      );
  }

  getPrewrittenDraftsForMarket(marketAddress: string): PrewrittenDraftRow[] {
    return this.db
      .prepare(
        "SELECT * FROM prewritten_drafts WHERE market_address = ? ORDER BY id",
      )
      .all(marketAddress) as PrewrittenDraftRow[];
  }

  markPrewrittenDraftStatus(id: number, status: string): void {
    this.db
      .prepare("UPDATE prewritten_drafts SET status = ?, updated_at = ? WHERE id = ?")
      .run(status, nowIso(), id);
  }

  /** Drop prepared/filled drafts whose scheduled window has passed. */
  prunePrewrittenDrafts(nowIsoStr: string): number {
    const r = this.db
      .prepare(
        `DELETE FROM prewritten_drafts
         WHERE scheduled_utc IS NOT NULL AND scheduled_utc < ?`,
      )
      .run(nowIsoStr);
    return r.changes;
  }

  /** Rejected/manipulation submissions in the trailing 24h — strike math. */
  strikesInLast24h(nowMs = Date.now()): number {
    const since = new Date(nowMs - 24 * 3600e3).toISOString();
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM submissions
         WHERE created_at >= ?
           AND (status = 'rejected' OR verdict IN ('rejected','manipulation'))`,
      )
      .get(since) as { n: number };
    return row.n;
  }

  /** url_cache pages fetched at/after `sinceIso` — 24h replay recovery. */
  recentUrlCache(
    sinceIso: string,
  ): { url: string; text: string; fetchedAt: string }[] {
    const rows = this.db
      .prepare(
        "SELECT url, text, fetched_at FROM url_cache WHERE fetched_at >= ?",
      )
      .all(sinceIso) as { url: string; text: string; fetched_at: string }[];
    return rows.map((r) => ({
      url: r.url,
      text: r.text,
      fetchedAt: r.fetched_at,
    }));
  }

  /** search_cache rows fetched at/after `sinceIso` (all sources). */
  recentSearchCache(
    sinceIso: string,
    source?: string,
  ): { query: string; source: string; results: unknown[]; fetchedAt: string }[] {
    const rows = (
      source
        ? this.db
            .prepare(
              "SELECT query, source, results_json, fetched_at FROM search_cache WHERE fetched_at >= ? AND source = ?",
            )
            .all(sinceIso, source)
        : this.db
            .prepare(
              "SELECT query, source, results_json, fetched_at FROM search_cache WHERE fetched_at >= ?",
            )
            .all(sinceIso)
    ) as { query: string; source: string; results_json: string; fetched_at: string }[];
    return rows.map((r) => ({
      query: r.query,
      source: r.source,
      results: JSON.parse(r.results_json) as unknown[],
      fetchedAt: r.fetched_at,
    }));
  }
}

let singleton: DelphiDb | undefined;

export function getDb(path = "./data/delphi.sqlite"): DelphiDb {
  if (!singleton) singleton = new DelphiDb(path);
  return singleton;
}

/** Test hook: swap in an isolated db instance. */
export function setDbForTests(db: DelphiDb | undefined): void {
  singleton = db;
}
