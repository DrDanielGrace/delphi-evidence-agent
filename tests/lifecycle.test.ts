import { describe, expect, it, vi } from "vitest";
import { DelphiDb } from "../src/db/sqlite.js";
import {
  autoSubmitAllowed,
  currentGateState,
} from "../src/pipeline/researcher.js";
import {
  processNewlySettledMarkets,
  shouldPingRankChange,
  type SchedulerDeps,
} from "../src/scheduler.js";
import { parseSettledOutcome } from "../src/types.js";
import { makeMarket } from "./helpers.js";
import { readFileSync } from "node:fs";

vi.mock("../src/feedback/logger.js", () => ({ logFeedback: vi.fn() }));
import { logFeedback } from "../src/feedback/logger.js";

function makeDeps(db: DelphiDb) {
  const postAlert = vi.fn(async () => true);
  const sendUrgent = vi.fn(async () => true);
  const deps = {
    db,
    discord: { postAlert },
    telegram: { sendUrgent },
  } as unknown as SchedulerDeps;
  return { deps, postAlert, sendUrgent };
}

describe("currentGateState (static bar — safety via auto_submit_paused)", () => {
  it("defaults to minOverall 8", () => {
    const db = new DelphiDb(":memory:");
    expect(currentGateState(db, "0xabc").minOverall).toBe(8);
    db.close();
  });

  it("never tightens the bar — consecutive $0 verdicts keep minOverall 8", () => {
    const db = new DelphiDb(":memory:");
    db.recordJudgedOutcome(0);
    db.recordJudgedOutcome(0);
    expect(currentGateState(db, "0xabc").minOverall).toBe(8);
    db.recordJudgedOutcome(0);
    expect(currentGateState(db, "0xabc").minOverall).toBe(8);
    db.close();
  });

  it("tracks the $0 streak but keeps the gate at 8 after a paid verdict", () => {
    const db = new DelphiDb(":memory:");
    db.recordJudgedOutcome(0);
    db.recordJudgedOutcome(0);
    expect(db.getState("consecutive_zero_pay")).toBe("2");
    db.recordJudgedOutcome(2.5);
    expect(db.getState("consecutive_zero_pay")).toBe("0");
    expect(currentGateState(db, "0xabc").minOverall).toBe(8);
    db.close();
  });

  it("stays at 8 even when standing_tier is restricted", () => {
    const db = new DelphiDb(":memory:");
    db.setState("standing_tier", "restricted");
    expect(currentGateState(db, "0xabc").minOverall).toBe(8);
    db.close();
  });
});

describe("autoSubmitAllowed", () => {
  it("is true on a clean account", () => {
    const db = new DelphiDb(":memory:");
    expect(autoSubmitAllowed(db)).toBe(true);
    db.close();
  });

  it("is false when auto_submit_paused or tier is restricted", () => {
    const db = new DelphiDb(":memory:");
    db.setState("auto_submit_paused", "1");
    expect(autoSubmitAllowed(db)).toBe(false);
    db.setState("auto_submit_paused", "0");
    db.setState("standing_tier", "restricted");
    expect(autoSubmitAllowed(db)).toBe(false);
    db.close();
  });
});
describe("leaderboard judgement/settlement split", () => {
  it("stores judgement + settlement bounties on snapshots", () => {
    const db = new DelphiDb(":memory:");
    db.saveLeaderboardSnapshot({
      capturedAt: new Date().toISOString(),
      ourRank: 5,
      ourConfirmedValue: "14200000",
      ourJudgementBounties: "9100000",
      ourSettlementBounties: "5100000",
      top: [],
    });
    const snap = db.latestLeaderboardSnapshot();
    expect(snap?.ourJudgementBounties).toBe("9100000");
    expect(snap?.ourSettlementBounties).toBe("5100000");
    db.close();
  });
});

describe("$0 verdicts never pause auto-submit", () => {
  it("2+ consecutive $0 accepted verdicts leave auto-submit unpaused", () => {
    const db = new DelphiDb(":memory:");
    db.recordJudgedOutcome(0);
    db.recordJudgedOutcome(0);
    db.recordJudgedOutcome(0);
    // Learn stats still record the streak...
    expect(db.getState("consecutive_zero_pay")).toBe("3");
    // ...but NOTHING pauses auto-submit or re-arms approval mode.
    expect(db.getState("auto_submit_paused")).not.toBe("1");
    expect(db.getState("approval_mode")).not.toBe("1");
    expect(autoSubmitAllowed(db)).toBe(true);
    db.close();
  });

  it("scheduler.ts contains no $0-streak auto-pause re-arm", () => {
    const src = readFileSync(
      new URL("../src/scheduler.ts", import.meta.url),
      "utf8",
    );
    expect(src).not.toContain('setState("auto_submit_paused", "1")');
    expect(src).not.toContain('setState("approval_mode", "1")');
    expect(src).not.toContain("2x$0 streak");
  });

  it("a real restricted standing still pauses auto-submit", () => {
    const db = new DelphiDb(":memory:");
    db.setState("standing_tier", "restricted");
    expect(autoSubmitAllowed(db)).toBe(false);
    db.close();
  });
});

describe("parseSettledOutcome", () => {
  it("parses object, string, and null forms", () => {
    expect(
      parseSettledOutcome({
        outcome: "no",
        submissions: 1060,
        accepted: 288,
        judgementPaid: "1132429",
        settlementPaid: "1873874",
      }),
    ).toBe("no");
    expect(parseSettledOutcome("yes")).toBe("yes");
    expect(parseSettledOutcome("NO")).toBe("no");
    expect(parseSettledOutcome(null)).toBeNull();
    expect(parseSettledOutcome(undefined)).toBeNull();
    expect(parseSettledOutcome({ outcome: "pending" })).toBeNull();
    expect(parseSettledOutcome({})).toBeNull();
    expect(parseSettledOutcome(42)).toBeNull();
  });

  it("upsertMarket stores the parsed outcome string, never an object", () => {
    const db = new DelphiDb(":memory:");
    const m = makeMarket({
      status: "settled",
      settled: { outcome: "no", submissions: 1060 },
    });
    db.upsertMarket(m);
    expect(db.getMarket(m.address)?.settled).toBe("no");
    db.close();
  });
});

describe("processNewlySettledMarkets", () => {
  it("sends NO alert/log for markets we never submitted to", async () => {
    const db = new DelphiDb(":memory:");
    const queueNonUrgent = vi.fn();
    const deps = {
      db,
      telegram: { queueNonUrgent },
    } as unknown as SchedulerDeps;
    const m = makeMarket({
      status: "settled",
      settled: { outcome: "no", submissions: 100 },
    });
    db.upsertMarket(m);
    await processNewlySettledMarkets(deps, [m]);
    expect(queueNonUrgent).not.toHaveBeenCalled();
    expect(vi.mocked(logFeedback)).not.toHaveBeenCalled();
    db.close();
  });

  it("sends a clean alert (no [object Object]) when we did submit", async () => {
    const db = new DelphiDb(":memory:");
    const m = makeMarket({
      address: "0x" + "b".repeat(40),
      status: "settled",
      settled: { outcome: "no", submissions: 100 },
    });
    db.upsertMarket(m);
    db.setChosenDirection(m.address, "no");
    db.recordSubmission({
      delphiId: "d-paid-sub",
      marketAddress: m.address,
      direction: "no",
      status: "paid",
    });
    db.updateSubmissionByDelphiId("d-paid-sub", { bountyAmount: "1000000" });
    const queueNonUrgent = vi.fn();
    const deps = {
      db,
      telegram: { queueNonUrgent },
    } as unknown as SchedulerDeps;
    await processNewlySettledMarkets(deps, [m]);
    expect(queueNonUrgent).toHaveBeenCalledTimes(1);
    const msg = queueNonUrgent.mock.calls[0][0] as string;
    expect(msg).toContain('"NO"');
    expect(msg).toContain("our direction NO");
    expect(msg).toContain("WIN");
    expect(msg).toContain("$");
    expect(msg).not.toContain("[object Object]");
    expect(vi.mocked(logFeedback)).toHaveBeenCalledTimes(1);
    db.close();
  });
});

describe("shouldPingRankChange — ping only when earning or climbing", () => {
  it("false for rank drop", () => {
    expect(shouldPingRankChange({ rankDelta: -12, settlementDeltaUsd: 0 })).toBe(false);
  });
  it("false for flat $0 snapshot", () => {
    expect(shouldPingRankChange({ rankDelta: 0, settlementDeltaUsd: 0 })).toBe(false);
    expect(shouldPingRankChange({ rankDelta: null, settlementDeltaUsd: null })).toBe(false);
  });
  it("true for rank climb", () => {
    expect(shouldPingRankChange({ rankDelta: 50, settlementDeltaUsd: 0 })).toBe(true);
  });
  it("true for earning even with flat rank", () => {
    expect(shouldPingRankChange({ rankDelta: 0, settlementDeltaUsd: 1.25 })).toBe(true);
  });
});
