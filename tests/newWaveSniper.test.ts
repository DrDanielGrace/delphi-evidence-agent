/**
 * New-Wave Sniper Mode — 4 invariants:
 * 1. Slots 3–5 of the hourly 5 are STRICTLY reserved for Tier-1 Alpha —
 *    old-market candidates hold at left<=3 at EVERY minute (:10/:48/:54/:59).
 * 2. Tier-1 Alpha (fresh <2h market even with a partially-spent pot, or a
 *    sniper/rss/pot_shock/settlement_sniper/pdf lane) fires ALL 5 slots.
 * 3. BLITZ_MAX_CONCURRENCY === 8 while MAX_WORKER_CONCURRENCY stays 4 —
 *    an entire 8-market drop launches at t=0s.
 * 4. new_market_blitz (and the 15m–2h catch-up) enables useSerperNews.
 */
import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Config } from "../src/config/env.js";
import { NEW_WAVE_RESERVE_SLOTS } from "../src/config/scoring.js";
import { DelphiDb } from "../src/db/sqlite.js";
import type { DelphiEvidenceClient } from "../src/delphi/client.js";
import {
  drainSubmitQueue,
  isTier1AlphaCandidate,
} from "../src/pipeline/researcher.js";
import {
  BLITZ_MAX_CONCURRENCY,
  MAX_WORKER_CONCURRENCY,
} from "../src/scheduler.js";
import { makeMarket } from "./helpers.js";
import type { CompetitionMarket, ScoreCandidate } from "../src/types.js";

const cfg = {
  dryRun: true,
  artifactsDir: "./artifacts",
  dataDir: "./data",
} as Config;
const liveCfg = { ...cfg, dryRun: false } as Config;

const score = (): ScoreCandidate => ({
  novelty: 8,
  relevance: 8,
  sourceStrength: 8,
  overall: 8,
  direction: "yes",
  contradictsStrongOdds: false,
  safetyPassed: true,
});

const delphi = (left: number) =>
  ({
    getLimits: vi.fn(async () => ({
      data: {
        submitsLeftThisHour: left,
        submitsPerHour: 5,
        standing: { tier: "standard" },
      },
    })),
    getEntryState: vi.fn(async () => ({
      data: {
        canSubmit: true,
        remainingOnMarket: 3,
        judgementPotRemainingBaseUnits: "5000000",
      },
    })),
    submitEvidence: vi.fn(async () => ({
      submission: { id: "sub-1", status: "queued" },
    })),
  }) as unknown as DelphiEvidenceClient & {
    submitEvidence: ReturnType<typeof vi.fn>;
  };

const seedQueued = (
  db: DelphiDb,
  over: {
    market?: Partial<CompetitionMarket>;
    queueFlag?: string;
    sourceUrl?: string;
  } = {},
) => {
  const m = makeMarket({
    listedAt: new Date(Date.now() - 72 * 3600e3).toISOString(), // OLD market
    evidenceCutoffAt: new Date(Date.now() + 24 * 3600e3).toISOString(),
    ...over.market,
  });
  db.upsertMarket(m);
  db.insertCandidate({
    marketAddress: m.address,
    direction: "yes",
    note: "Verified official figure published.",
    claim: "c",
    status: "queued_ready",
    scores: score(),
    queuePriority: 10,
    queueFlag: over.queueFlag,
    sourceUrl: over.sourceUrl,
  });
  return m;
};

// ---------------------------------------------------------------------------
// 1. Strict 3-slot Tier-1 reserve — old markets can ONLY burn slots 1-2
// ---------------------------------------------------------------------------
describe("strict Tier-1 reserve", () => {
  it("NEW_WAVE_RESERVE_SLOTS is 3", () => {
    expect(NEW_WAVE_RESERVE_SLOTS).toBe(3);
  });

  it("old-market candidate fires at left 5 and 4, held at <=3 any minute", async () => {
    for (const left of [5, 4]) {
      const db = new DelphiDb(":memory:");
      seedQueued(db);
      const d = delphi(left);
      expect(
        await drainSubmitQueue(
          { db, cfg: liveCfg, delphi: d },
          { utcMinute: 10 },
        ),
      ).toBe(1);
      db.close();
    }
    // The :48 release is GONE — slots 3-5 never burn on old markets.
    for (const minute of [48, 54, 59]) {
      for (const left of [3, 2, 1]) {
        const db = new DelphiDb(":memory:");
        seedQueued(db);
        const d = delphi(left);
        expect(
          await drainSubmitQueue(
            { db, cfg: liveCfg, delphi: d },
            { utcMinute: minute },
          ),
        ).toBe(0);
        expect(d.submitEvidence).not.toHaveBeenCalled();
        db.close();
      }
    }
  });

  it("Tier-1 candidates fire all 5 slots (left 3/2/1) immediately", async () => {
    // sniper flag on an OLD market.
    for (const left of [3, 2, 1]) {
      const db = new DelphiDb(":memory:");
      seedQueued(db, { queueFlag: "sniper" });
      const d = delphi(left);
      expect(
        await drainSubmitQueue(
          { db, cfg: liveCfg, delphi: d },
          { utcMinute: 54 },
        ),
      ).toBe(1);
      db.close();
    }
    // Fresh <2h market with a PARTIALLY spent pot is still Tier-1.
    const db = new DelphiDb(":memory:");
    seedQueued(db, {
      market: {
        listedAt: new Date(Date.now() - 90 * 60e3).toISOString(),
        potsRemaining: { judgement: "5000000", settlement: "30000000" },
      },
    });
    const d = delphi(1);
    expect(
      await drainSubmitQueue(
        { db, cfg: liveCfg, delphi: d },
        { utcMinute: 59 },
      ),
    ).toBe(1);
    db.close();
  });

  it("isTier1AlphaCandidate: <2h+pot>0 true; >2h or drained pot false", () => {
    expect(
      isTier1AlphaCandidate(
        {},
        makeMarket({
          listedAt: new Date(Date.now() - 119 * 60e3).toISOString(),
          potsRemaining: { judgement: "1", settlement: "0" },
        }),
      ),
    ).toBe(true);
    expect(
      isTier1AlphaCandidate(
        {},
        makeMarket({
          listedAt: new Date(Date.now() - 121 * 60e3).toISOString(),
        }),
      ),
    ).toBe(false);
    expect(
      isTier1AlphaCandidate(
        {},
        makeMarket({
          listedAt: new Date(Date.now() - 30 * 60e3).toISOString(),
          potsRemaining: { judgement: "0", settlement: "30000000" },
        }),
      ),
    ).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 2. Blitz concurrency + Serper-news wiring
// ---------------------------------------------------------------------------
describe("blitz concurrency", () => {
  it("BLITZ_MAX_CONCURRENCY = 8, MAX_WORKER_CONCURRENCY = 4", () => {
    expect(BLITZ_MAX_CONCURRENCY).toBe(8);
    expect(MAX_WORKER_CONCURRENCY).toBe(4);
  });

  it("new_market_blitz + new_market_2h enable useSerperNews + sniper flag", () => {
    const src = readFileSync(
      join(__dirname, "../src/scheduler.ts"),
      "utf8",
    );
    // useSerperNews covers both fresh-market trigger kinds.
    const serper = /useSerperNews:\s*([^;]+);/.exec(src)?.[1] ?? "";
    expect(serper).toContain('"new_market_blitz"');
    expect(serper).toContain('"new_market_2h"');
    // Both fresh lanes carry the "sniper" tier-1 queue flag.
    const flag = /tier1QueueFlag:\s*([^;]+);/.exec(src)?.[1] ?? "";
    expect(flag).toContain('"new_market_blitz"');
    expect(flag).toContain('"new_market_2h"');
    // The catch-up window is 2 hours, blitz fires under 15 minutes.
    expect(src).toContain("Date.now() - listedMs <= 120 * 60_000");
    expect(src).toContain("Date.now() - listedMs <= 15 * 60_000");
  });
});
