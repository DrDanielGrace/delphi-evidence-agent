import { describe, expect, it } from "vitest";
import {
  failsNoteIntegrityCheck,
  failsUngroundedNumberCheck,
} from "../src/utils/sanitize.js";
import { HEDGE_DELAY_MS } from "../src/llm/providerRouter.js";

describe("anti-hallucination number lock & prompt-leak guard (Strike #51)", () => {
  it("blocks Strike #51 fabricated 200 seats when Korean source says 180", () => {
    const koreanSource =
      "앞서 민주당과 조국혁신당 등 범여권 5당 의원 180명은 오늘 오전 조 대법원장 탄핵소추안을 제출했고, 국회는 오후 3시 6분쯤 본회의에 이를 보고했습니다.";
    const marketCtx =
      "Will South Korea's National Assembly pass a motion to impeach Chief Justice Jo Hee-de by Dec 11, 2026? Simple majority of 300 members = 151 votes.";
    const badNote =
      "On December 9, 2026, iMBC reported that the Democratic Party announced it has secured 200 seats required to pass the impeachment motion against Chief Justice Jo Hee-de (49 above 151).";
    expect(failsUngroundedNumberCheck(badNote, koreanSource, marketCtx)).toBe(
      "ungrounded_number:200",
    );
  });

  it("passes when note cites exact 180 lawmakers from source and valid 180-151=29 margin", () => {
    const koreanSource =
      "앞서 민주당과 조국혁신당 등 범여권 5당 의원 180명은 오늘 오전 조 대법원장 탄핵소추안을 제출했고, 국회는 오후 3시 6분쯤 본회의에 이를 보고했습니다.";
    const marketCtx =
      "Will South Korea's National Assembly pass a motion to impeach Chief Justice Jo Hee-de? Majority of 300 members = 151 votes.";
    const goodNote =
      "On December 9, 2026, iMBC reported that 180 lawmakers from 5 parties formally submitted the impeachment motion against Chief Justice Jo Hee-de (29 votes above the 151-seat majority in the 300-member National Assembly).";
    expect(failsUngroundedNumberCheck(goodNote, koreanSource, marketCtx)).toBeNull();
  });

  it("passes arithmetic difference and percentage from grounded numbers (Elexon 40,820 vs 39,700 = +1,120 / +2.8%)", () => {
    const source = "Elexon BMRS day-ahead forecast peak 40,820 MW at 17:00Z.";
    const marketCtx = "Will Elexon GB INDO reach 39,700 MW or higher?";
    const goodNote =
      "Elexon forecasts a 40,820 MW peak vs the 39,700 MW threshold, a +1,120 MW (+2.8%) margin.";
    expect(failsUngroundedNumberCheck(goodNote, source, marketCtx)).toBeNull();
  });

  it("blocks leaked internal prompt wording from Strike #51", () => {
    const leaked =
      "This whip count is a concrete directional driver that shifts the YES probability.";
    expect(failsNoteIntegrityCheck(leaked)).toBe("internal_prompt_leak");
  });

  it("blocks self-undercutting weak notes like #52 ('was neutral for' / 'small YES-side demand driver')", () => {
    const weakNote =
      'The DOE outlook "was neutral for nat-gas prices." This dated sub-component revision is a small YES-side demand driver.';
    expect(failsNoteIntegrityCheck(weakNote)).toBe("self_undercutting_weak_note");
  });

  it("blocks invented P(Yes) / assumed 0.60 probability formulas like #53", () => {
    const fakeProb =
      "Working: P(Yes)=P(tabled)xP(15-0|tabled). P(15-0|tabled) is unchanged at an assumed 0.60.";
    expect(failsNoteIntegrityCheck(fakeProb)).toBe("invented_probability_math");
  });

  it("blocks writer refusal notes like #57 ('No qualifying evidence note can be written')", () => {
    const refusal =
      "No qualifying evidence note can be written from the supplied material: the Game 12 result is reported by The Guardian.";
    expect(failsNoteIntegrityCheck(refusal)).toBe("writer_refusal");
  });

  it("raises default SubQ→Groq hedge delay to 10s", () => {
    expect(HEDGE_DELAY_MS).toBe(10_000);
  });
});
