/**
 * Final 56H Sprint gates — deterministic coverage:
 * 1. failsFreshnessGate/freshEnough deleted — a post-listing fact of ANY
 *    age passes runFactChecks; publishedAfterMarketOpened still hard-gates.
 * 2. sameDirectionOnly/getChosenDirection — only paid / settlement-paid /
 *    queued submissions lock a direction; $0 verdicts and stale
 *    estimated_direction_ keys never lock.
 * 3. hasZeroPaySameSource deleted — a $0-earning source can re-submit once
 *    outside the 6h same-source cooldown (cooldown itself intact).
 * 4. notExtremeOddsConfirming — confirming notes on >=0.88 YES / <=0.12 NO
 *    markets die deterministically (0 checker calls); contrarian notes and
 *    contested markets stay researchable.
 */
import { describe, expect, it, vi } from "vitest";
import { DelphiDb } from "../src/db/sqlite.js";
import {
  EXTREME_ODDS_NO_THRESHOLD,
  EXTREME_ODDS_YES_THRESHOLD,
  failsExtremeOddsConfirmingCheck,
  failsSameMarketCooldown,
  runFactChecks,
  sameDirectionOnly,
  SAME_SOURCE_COOLDOWN_MS,
  type FactCheckCandidate,
} from "../src/pipeline/factChecks.js";
import { makeMarket } from "./helpers.js";

const hrs = (h: number) => new Date(Date.now() + h * 3600e3).toISOString();
const addr = (c: string) => "0x" + c.repeat(40);

// ---------------------------------------------------------------------------
// Shared pass-path fixtures (same proven shape as unchokeAndJsonLock tests)
// ---------------------------------------------------------------------------
const passCand = (
  over: Partial<FactCheckCandidate> = {},
): FactCheckCandidate => ({
  claim:
    "Bundestag health committee voted 22 for 14 to recommend PNOG passage on Dec 8.",
  dateUtc: hrs(-1),
  direction: "yes",
  sourceUrl: "https://www.bundestag.de/dokumente/21/886",
  sourceType: "swiss_parlament",
  note: "The official Bundestag docket BT-Drs. 21/886 records the health committee voting 22 for 14 on Dec 8, 2026 to recommend passage; the third reading follows on Dec 9, 2026 at 14:00 UTC.",
  ...over,
});
const mBundestag = (over: Parameters<typeof makeMarket>[0] = {}) =>
  makeMarket({
    question:
      "Will the German Bundestag pass the Pflege neuordnungsgesetz (PNOG, BT-Drs. 21/886) by Dec 11, 2026?",
    ...over,
  });
const passVerdict = () => ({
  source_supports_fact: true,
  exact_entity_match: true,
  exact_event_match: true,
  matches_resolution_criteria: 0.9,
  adds_new_fact: true,
  likely_duplicate: false,
  adds_material_value: true,
  expected_verdict: "paid",
  confidence: 0.9,
  reason: "ok",
});
const deps = (db: DelphiDb, spy = vi.fn()) =>
  ({
    db,
    router: {
      checkGateJson: spy.mockImplementation(async () => ({
        data: passVerdict(),
        provider: "gemini_lite",
      })),
    } as never,
    mainstreamHeadlines: async () => [] as string[],
  }) as never;

// ---------------------------------------------------------------------------
// 1. failsFreshnessGate deleted — any post-listing age passes; pre-listing fails
// ---------------------------------------------------------------------------
describe("freshness gate removed — post-listing age no longer gated", () => {
  it("80h-old post-listing fact PASSES runFactChecks (no freshEnough)", async () => {
    const db = new DelphiDb(":memory:");
    const m = mBundestag({ listedAt: hrs(-96) });
    const res = await runFactChecks(
      deps(db),
      m,
      passCand({ dateUtc: hrs(-80) }),
    );
    expect(res.pass).toBe(true);
    expect(res.failed).not.toContain("publishedAfterMarketOpened");
    db.close();
  });

  it("pre-listing fact STILL fails publishedAfterMarketOpened", async () => {
    const db = new DelphiDb(":memory:");
    const m = mBundestag({ listedAt: hrs(-96) });
    const res = await runFactChecks(
      deps(db),
      m,
      passCand({ dateUtc: hrs(-120) }),
    );
    expect(res.pass).toBe(false);
    expect(res.failed).toContain("publishedAfterMarketOpened");
    db.close();
  });
});

// ---------------------------------------------------------------------------
// 2. getChosenDirection / sameDirectionOnly — only real value locks direction
// ---------------------------------------------------------------------------
describe("sameDirectionOnly — only paid/queued submissions lock direction", () => {
  it("$0 below_minimum/duplicate/no_information/rejected subs never lock", () => {
    const db = new DelphiDb(":memory:");
    const m = mBundestag();
    db.upsertMarket(m);
    db.setChosenDirection(m.address, "yes");
    db.setState(`estimated_direction_${m.address}`, "yes");
    for (const [i, status] of [
      "below_minimum",
      "duplicate",
      "no_information",
      "rejected",
      "failed",
    ].entries()) {
      db.recordSubmission({
        delphiId: `z${i}`,
        marketAddress: m.address,
        direction: "yes",
        status,
      });
      db.updateSubmissionByDelphiId(`z${i}`, { bountyAmount: "0" });
    }
    expect(db.getChosenDirection(m.address)).toBe(null);
    // 'no' allowed — neither markets.chosen_direction nor the stale
    // estimated_direction_ key may lock once submissions exist.
    expect(sameDirectionOnly(db, m, "no")).toBe(true);
    expect(sameDirectionOnly(db, m, "yes")).toBe(true);
    db.close();
  });

  it("bounty_amount > 0 LOCKS the direction", () => {
    const db = new DelphiDb(":memory:");
    const m = mBundestag();
    db.upsertMarket(m);
    db.recordSubmission({
      delphiId: "p1",
      marketAddress: m.address,
      direction: "yes",
      status: "paid",
    });
    db.updateSubmissionByDelphiId("p1", { bountyAmount: "1500000" });
    expect(db.getChosenDirection(m.address)).toBe("yes");
    expect(sameDirectionOnly(db, m, "no")).toBe(false);
    expect(sameDirectionOnly(db, m, "yes")).toBe(true);
    db.close();
  });

  it("settlement_up_to > 0 LOCKS the direction", () => {
    const db = new DelphiDb(":memory:");
    const m = mBundestag();
    db.upsertMarket(m);
    db.recordSubmission({
      delphiId: "s1",
      marketAddress: m.address,
      direction: "yes",
      status: "submitted",
    });
    db.updateSubmissionByDelphiId("s1", { settlementUpTo: "500000" });
    expect(db.getChosenDirection(m.address)).toBe("yes");
    expect(sameDirectionOnly(db, m, "no")).toBe(false);
    db.close();
  });

  it("status = 'queued' LOCKS the direction", () => {
    const db = new DelphiDb(":memory:");
    const m = mBundestag();
    db.upsertMarket(m);
    db.recordSubmission({
      delphiId: "q1",
      marketAddress: m.address,
      direction: "yes",
      status: "queued",
    });
    expect(db.getChosenDirection(m.address)).toBe("yes");
    expect(sameDirectionOnly(db, m, "no")).toBe(false);
    db.close();
  });

  it("0 submissions -> markets.chosen_direction + estimated_direction_ still lock", () => {
    const db = new DelphiDb(":memory:");
    const m = mBundestag();
    db.upsertMarket(m);
    db.setChosenDirection(m.address, "yes");
    expect(db.getChosenDirection(m.address)).toBe("yes");
    expect(sameDirectionOnly(db, m, "no")).toBe(false);

    const m2 = mBundestag({ address: addr("b") });
    db.setState(`estimated_direction_${m2.address}`, "yes");
    expect(sameDirectionOnly(db, m2, "no")).toBe(false);
    db.close();
  });
});

// ---------------------------------------------------------------------------
// 3. $0 same-source re-submit — free outside 6h cooldown, blocked inside it
// ---------------------------------------------------------------------------
describe("$0-earning source re-submit — only the 6h same-source cooldown applies", () => {
  const seedZeroPaySub = (db: DelphiDb, marketAddress: string) => {
    const cid = db.insertCandidate({
      marketAddress,
      claim: "Elexon demand reading 40,820 MW",
      direction: "yes",
      sourceUrl: "https://data.elexon.co.uk/bmrs/api/v1/old",
      sourceType: "grid-tso-elexon",
    });
    db.recordSubmission({
      delphiId: "zz0",
      candidateId: cid,
      marketAddress,
      direction: "yes",
      status: "below_minimum",
      sourceType: "grid-tso-elexon",
    });
    db.updateSubmissionByDelphiId("zz0", { bountyAmount: "0" });
  };

  it("same host blocked inside 6h, free once past it (zeroPay gate gone)", () => {
    const db = new DelphiDb(":memory:");
    const m = mBundestag();
    seedZeroPaySub(db, m.address);
    const c = passCand({
      sourceUrl: "https://data.elexon.co.uk/bmrs/api/v1/new",
      sourceType: "grid-tso-elexon",
    });
    // Inside the 6h same-source window -> still blocked.
    expect(failsSameMarketCooldown(db, m, c)).toBe(true);
    // Past it -> the deleted hasZeroPaySameSource gate no longer applies.
    expect(
      failsSameMarketCooldown(
        db,
        m,
        c,
        Date.now() + SAME_SOURCE_COOLDOWN_MS + 60e3,
      ),
    ).toBe(false);
    db.close();
  });
});

// ---------------------------------------------------------------------------
// 4. notExtremeOddsConfirming — deterministic skip, zero checker quota spent
// ---------------------------------------------------------------------------
describe("failsExtremeOddsConfirmingCheck", () => {
  const at = (yes: number) => ({ odds: { yes, no: 1 - yes } });

  it("confirming YES at >=0.88 and NO at <=0.12 are skipped", () => {
    expect(
      failsExtremeOddsConfirmingCheck(at(0.92), "yes"),
    ).toBe(true);
    expect(
      failsExtremeOddsConfirmingCheck(at(EXTREME_ODDS_YES_THRESHOLD), "yes"),
    ).toBe(true);
    expect(
      failsExtremeOddsConfirmingCheck(at(0.08), "no"),
    ).toBe(true);
    expect(
      failsExtremeOddsConfirmingCheck(at(EXTREME_ODDS_NO_THRESHOLD), "no"),
    ).toBe(true);
  });

  it("contrarian and contested-market notes stay researchable", () => {
    expect(failsExtremeOddsConfirmingCheck(at(0.92), "no")).toBe(false);
    expect(failsExtremeOddsConfirmingCheck(at(0.08), "yes")).toBe(false);
    expect(failsExtremeOddsConfirmingCheck(at(0.6), "yes")).toBe(false);
    expect(failsExtremeOddsConfirmingCheck(at(0.6), "no")).toBe(false);
  });

  it("runFactChecks fails notExtremeOddsConfirming with ZERO checker calls", async () => {
    const db = new DelphiDb(":memory:");
    const spy = vi.fn();
    const res = await runFactChecks(
      deps(db, spy),
      mBundestag({ odds: { yes: 0.92, no: 0.08 } }),
      passCand({ direction: "yes" }),
    );
    expect(res.pass).toBe(false);
    expect(res.failed).toContain("notExtremeOddsConfirming");
    expect(spy).not.toHaveBeenCalled();
    db.close();
  });
});
