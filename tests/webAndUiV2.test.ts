import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DelphiDb } from "../src/db/sqlite.js";
import {
  approvalCardKeyboard,
  dashKeyboard,
  formatApprovalCardV2,
  formatApprovalResolvedHtml,
  formatVerdictV2,
  renderDashboardHtml,
} from "../src/notify/uiV2.js";
import { formatHumanWat, formatHumanWatSmart } from "../src/utils/wat.js";

const dirs: string[] = [];
function tmpDb(): DelphiDb {
  const d = mkdtempSync(join(tmpdir(), "cg-web-test-"));
  dirs.push(d);
  return new DelphiDb(join(d, "t.sqlite"));
}
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("public hub leaks zero secrets", () => {
  it("hackathons.json contains no keys/wallets/notes", async () => {
    const { readFileSync } = await import("node:fs");
    const raw = readFileSync(join(__dirname, "..", "hackathons.json"), "utf8");
    expect(raw).not.toMatch(/0x[a-fA-F0-9]{40}/);
    expect(raw.toLowerCase()).not.toMatch(/api[_-]?key|token|secret|webhook|wallet|note/);
    const cards = JSON.parse(raw);
    expect(cards).toHaveLength(4);
    expect(cards[0].status).toBe("Live");
  });
});

describe("WAT formatter", () => {
  it("formats with WAT suffix and no ISO", () => {
    const s = formatHumanWat(new Date("2026-12-09T12:00:00Z")); // 13:00 WAT
    expect(s).toBe("Dec 9, 13:00 WAT");
    expect(s).not.toMatch(/Z|T\d{2}:\d{2}:\d{2}/);
  });
  it("smart format omits the date for today", () => {
    const now = new Date("2026-12-09T20:00:00Z");
    const sameDay = new Date("2026-12-09T22:52:00Z"); // 23:52 WAT
    const s = formatHumanWatSmart(sameDay, now);
    expect(s).toBe("23:52 WAT");
  });
});

describe("UI v2 dashboard + cards", () => {
  it("dashboard renders all tabs without crashing", () => {
    const db = tmpDb();
    for (const tab of ["overview", "queue", "verdicts", "pause"] as const) {
      const html = renderDashboardHtml(db, tab);
      expect(html).toContain("CG Research");
      expect(html).toContain("WAT");
    }
    const kb = dashKeyboard(false);
    expect(kb.flat().map((b) => b.callback_data)).toEqual([
      "dash:overview",
      "dash:queue",
      "dash:verdicts",
      "dash:toggle_pause",
    ]);
  });

  it("approval card title is ≤45 chars and expandable note works", () => {
    const longQ = "Will the Verfassungsgerichtshof NRW uphold the municipal constitutional complaint?";
    const html = formatApprovalCardV2({
      approvalId: 7,
      question: longQ,
      direction: "yes",
      oddsYes: 0.52,
      ourProbYes: 0.78,
      keyFact: "Hearing set for Dec 10.",
      sourceUrl: "https://www.parlament.ch/x",
      sourceLanguage: "de",
      quality: 8.4,
      moveNats: 0.09,
      potUsd: 18.7,
      note: "Full drafted note body.",
      expanded: true,
    });
    const title = /<b>([^<]+)<\/b>/.exec(html)![1];
    expect(title.length).toBeLessThanOrEqual(45);
    expect(html).toContain("52% → 78%");
    expect(html).toContain("blockquote expandable");
    expect(html).toContain("Quality 8.4");
    expect(html).toContain("Move High");
    const kb = approvalCardKeyboard(7);
    expect(kb.flat().map((b) => b.callback_data)).toContain("expand:7");
  });

  it("resolved card shows sent time and no buttons needed", () => {
    const html = formatApprovalResolvedHtml("approve", "Market question", new Date("2026-12-09T22:03:00Z"));
    expect(html).toContain("✅ Sent 23:03 WAT");
  });

  it("$0 verdict is silent, paid/void are not", () => {
    const zero = formatVerdictV2({ question: "Q", direction: "no", bountyUsd: 0, zeroPayReason: "below_minimum" });
    expect(zero.silent).toBe(true);
    expect(zero.html).toContain("⚪");
    const paid = formatVerdictV2({ question: "Q", direction: "yes", bountyUsd: 1.4 });
    expect(paid.silent).toBe(false);
    expect(paid.html).toContain("💰");
    const strike = formatVerdictV2({ question: "Q", direction: "yes", bountyUsd: 0, strike: true, verdict: "rejected" });
    expect(strike.silent).toBe(false);
    expect(strike.html).toContain("🚫");
  });
});
