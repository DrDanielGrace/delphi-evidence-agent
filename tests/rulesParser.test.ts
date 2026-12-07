import { describe, expect, it } from "vitest";
import { parseMarketRules } from "../src/pipeline/rulesParser.js";
import { makeMarket } from "./helpers.js";

const parse = (question: string, resolutionCriteria = "") =>
  parseMarketRules(makeMarket({ question, resolutionCriteria }));

describe("parseMarketRules — real market wording", () => {
  it("NWS CIRI2: river, >=17.5 ft, station CIRI2, 12:00 UTC event time", () => {
    const r = parse(
      "Will NWS gauge CIRI2 (Ohio R. at Cairo, IL) read ≥17.5 ft at 12:00 UTC on Dec 8, 2026?",
    );
    expect(r.recipe).toBe("river");
    expect(r.threshold).toBe(17.5);
    expect(r.comparator).toBe(">=");
    expect(r.unit).toBe("ft");
    expect(r.stationOrSeries).toBe("CIRI2");
    expect(r.targetTimeUtc).toBe("2026-12-08T12:00:00.000Z");
  });

  it("Rhine Kaub: river, <90 cm ('below' is strict)", () => {
    const r = parse(
      "Will the Rhine gauge at Kaub read below 90 cm on Dec 8, 2026?",
    );
    expect(r.recipe).toBe("river");
    expect(r.threshold).toBe(90);
    expect(r.comparator).toBe("<");
    expect(r.unit).toBe("cm");
    expect(r.stationOrSeries).toBe("Kaub");
  });

  it("UUEE METAR: weather_metar, -1°C or lower -> <=, negative preserved", () => {
    const r = parse(
      "Will the 12:00 UTC METAR for Moscow Sheremetyevo (UUEE) on Dec 8, 2026 report -1°C or lower?",
    );
    expect(r.recipe).toBe("weather_metar");
    expect(r.threshold).toBe(-1);
    expect(r.comparator).toBe("<=");
    expect(r.unit).toBe("C");
    expect(r.stationOrSeries).toBe("UUEE");
    expect(r.targetTimeUtc).toBe("2026-12-08T12:00:00.000Z");
  });

  it("EPWA METAR: above 0°C -> >", () => {
    const r = parse(
      "Will the 12:00 UTC METAR for Warsaw Chopin (EPWA) on Dec 8, 2026 report above 0°C?",
    );
    expect(r.recipe).toBe("weather_metar");
    expect(r.threshold).toBe(0);
    expect(r.comparator).toBe(">");
    expect(r.unit).toBe("C");
    expect(r.stationOrSeries).toBe("EPWA");
  });

  it("Central Park: daily_min aggregation, KNYC, <38°F", () => {
    const r = parse(
      "Will Central Park's daily minimum temperature on Dec 8, 2026 be below 38°F?",
    );
    expect(r.recipe).toBe("weather_metar");
    expect(r.aggregation).toBe("daily_min");
    expect(r.stationOrSeries).toBe("KNYC");
    expect(r.threshold).toBe(38);
    expect(r.comparator).toBe("<");
    expect(r.unit).toBe("F");
  });

  it("Elexon GB demand: grid_energy, >42,500 MW (comma thousands)", () => {
    const r = parse(
      "Will GB day-ahead electricity demand forecast exceed 42,500 MW for Dec 8, 2026 (Elexon)?",
    );
    expect(r.recipe).toBe("grid_energy");
    expect(r.threshold).toBe(42500);
    expect(r.comparator).toBe(">");
    expect(r.unit).toBe("MW");
  });

  it("Spain REE 20:30 CET -> 19:30 UTC", () => {
    const r = parse(
      "Will Spain's electricity demand exceed 33,000 MW at 20:30 CET on Dec 8, 2026?",
    );
    expect(r.recipe).toBe("grid_energy");
    expect(r.threshold).toBe(33000);
    expect(r.unit).toBe("MW");
    expect(r.targetTimeUtc).toBe("2026-12-08T19:30:00.000Z");
  });

  it("CAISO 17:00 Pacific (PST=-8) -> 01:00 UTC next day", () => {
    const r = parse(
      "Will CAISO demand exceed 28,000 MW at 17:00 Pacific on Dec 8, 2026?",
    );
    expect(r.recipe).toBe("grid_energy");
    expect(r.threshold).toBe(28000);
    expect(r.targetTimeUtc).toBe("2026-12-09T01:00:00.000Z");
  });

  it("Fipe IPC: official_stats, >=0.50%, exact four-week series flagged", () => {
    const r = parse(
      "Will Fipe's São Paulo IPC rise 0.50% or more in the first four-week reading of December 2026 (Dec 9 release)?",
    );
    expect(r.recipe).toBe("official_stats");
    expect(r.threshold).toBe(0.5);
    expect(r.comparator).toBe(">=");
    expect(r.unit).toBe("%");
    expect(r.exactSeriesRequirement).toMatch(/quadrissemana/);
    expect(r.exactSeriesRequirement).toMatch(/December 2026/);
  });

  it.each([
    ["Will Go 1.27.5 be released by Dec 11, 2026?", "golang/go", "1.27.5"],
    [
      "Will Kubernetes v1.37.4 be released by Dec 11, 2026?",
      "kubernetes/kubernetes",
      "1.37.4",
    ],
    ["Will Bun v1.4.6 be released by Dec 11, 2026?", "oven-sh/bun", "1.4.6"],
    [
      "Will Node.js v26.14.0 be released by Dec 11, 2026?",
      "nodejs/node",
      "26.14.0",
    ],
  ])(
    "software release '%s' -> repo %s, version %s",
    (question, repo, version) => {
      const r = parse(question);
      expect(r.recipe).toBe("software_release");
      expect(r.stationOrSeries).toBe(repo);
      expect(r.exactSeriesRequirement).toBe(`release version ${version}`);
      expect(r.aggregation).toBe("release_by_deadline");
    },
  );
});

describe("parseMarketRules — noise rejection", () => {
  it("ignores years, clock times, dates, versions, bill/case numbers", () => {
    const r = parse(
      "Will case T-57/24 see a ruling by Dec 8, 2026 at 20:30 CET regarding bill 1591?",
    );
    // '1591' is a bare bill number (no unit/comparator word) -> no threshold.
    expect(r.threshold).toBeNull();
    expect(r.recipe).toBe("votes_gov_local");
  });

  it("threshold extraction survives question+resolutionCriteria noise", () => {
    const r = parse(
      "Will the gauge read high on Dec 8, 2026?",
      "Resolves YES if the official 12:00 UTC stage reading on 2026-12-08 is >= 20 ft. Settlement by 2026-12-11T17:00:00Z.",
    );
    expect(r.threshold).toBe(20);
    expect(r.comparator).toBe(">=");
    expect(r.unit).toBe("ft");
    expect(r.settlementDeadlineUtc).toBe("2026-12-11T17:00:00.000Z");
  });

  it("generic wording + boilerplate criteria -> generic, not votes_gov_local", () => {
    // 'resolution' lives in every Delphi criteria boilerplate; it must not
    // classify an art/auction market as votes_gov_local.
    const r = parseMarketRules(
      makeMarket({
        question:
          "Will Turner's Rome, from Mount Aventine sell for £55M or more at auction on Dec 9, 2026?",
        resolutionCriteria:
          "This market's resolution uses the official auction house result. Resolution follows the settlement rules.",
        category: "pop_culture",
      }),
    );
    expect(r.recipe).toBe("generic");
  });

  it("real votes/gov question still classifies as votes_gov_local", () => {
    const r = parseMarketRules(
      makeMarket({
        question:
          "Will Brighton & Hove City Council's Cabinet decide on the Dec 10 agenda item?",
        category: "cities_local",
      }),
    );
    expect(r.recipe).toBe("votes_gov_local");
  });
});
