import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  extractTargetInstants,
  fetchOfficialStats,
  matchGithub,
  matchOfficialStats,
} from "../src/sources/officialApis.js";
import { makeMarket } from "./helpers.js";

describe("matchGithub", () => {
  it("matches github.com/{owner}/{repo} URLs", () => {
    const m = makeMarket({
      dataSources: ["https://github.com/oven-sh/bun/releases"],
    });
    expect(matchGithub(m)).toEqual({ owner: "oven-sh", repo: "bun" });
  });

  it("auto-detects repos from market text — zero hardcoded tables", () => {
    // github.com/<owner>/<repo> URL.
    expect(
      matchGithub(
        makeMarket({
          question: "Will Kubernetes publish v1.38.0-rc.1 as a GitHub release?",
          dataSources: ["https://github.com/kubernetes/kubernetes"],
        }),
      ),
    ).toEqual({ owner: "kubernetes", repo: "kubernetes" });
    // api.github.com/repos/<owner>/<repo> URL.
    expect(
      matchGithub(
        makeMarket({
          question: "Will Go 1.25 ship by Dec 10?",
          dataSources: ["https://api.github.com/repos/golang/go/releases"],
        }),
      ),
    ).toEqual({ owner: "golang", repo: "go" });
    // Explicit <owner>/<repo> slug alongside "GitHub" in text.
    expect(
      matchGithub(
        makeMarket({
          question: "Will oven-sh/bun publish bun-v1.4.6 on GitHub by Dec 10?",
        }),
      ),
    ).toEqual({ owner: "oven-sh", repo: "bun" });
    // Name-only questions with NO repo URL/slug → null (no repo tables).
    expect(
      matchGithub(makeMarket({ question: "Will Go 1.25 ship by Dec 10?" })),
    ).toBeNull();
    expect(
      matchGithub(makeMarket({ question: "Kubernetes v1.34 release by X?" })),
    ).toBeNull();
    expect(
      matchGithub(makeMarket({ question: "Node.js v25 release before X?" })),
    ).toBeNull();
  });

  it("does NOT match 'go' inside 'government'", () => {
    const m = makeMarket({
      question: "Will the UK government announce the budget date by Dec 10, 2026?",
      resolutionCriteria: "Yes if the government announces.",
    });
    expect(matchGithub(m)).toBeNull();
  });

  it("does NOT match generic 'node' or 'bun' words", () => {
    expect(
      matchGithub(makeMarket({ question: "Will the node approve the fork?" })),
    ).toBeNull();
  });
});


describe("matchOfficialStats", () => {
  it("matches UK ONS monthly GDP markets", () => {
    const m = makeMarket({
      question:
        "Will UK ONS report monthly GDP growth ≥0.1% for Oct 2026 (first estimate, MoM) in its Dec 11 release?",
    });
    expect(matchOfficialStats(m)).toEqual({ source: "ons" });
  });

  it("does NOT route Japan ESRI GDP to ons-gdp", () => {
    const m = makeMarket({
      question:
        "Will Japan's ESRI second preliminary Jul-Sep 2026 real GDP (released 2026-12-08 08:50 JST) show q/q annualized growth ≥ 0.0%?",
      resolutionCriteria:
        "Resolves YES if Japan's ESRI reports annualized quarterly real GDP growth ≥ 0.0%.",
    });
    expect(matchOfficialStats(m)).toBeNull();
  });
});

describe("extractTargetInstants", () => {
  it("parses 'HH:MM UTC on Mon D, YYYY' before ISO settlement stamps", () => {
    const m = makeMarket({
      question: "Will the gauge read above 5 ft at 12:00 UTC on Dec 8, 2026?",
      resolutionCriteria:
        'Yes if above at or before 2026-12-10T09:30:00.000Z.',
    });
    const instants = extractTargetInstants(m);
    expect(instants[0].toISOString()).toBe("2026-12-08T12:00:00.000Z");
  });

  it("parses 'December 10, 2026' (no time) to midday UTC", () => {
    const m = makeMarket({ question: "Will X be released on December 10, 2026?" });
    const instants = extractTargetInstants(m);
    expect(instants[0].toISOString()).toBe("2026-12-10T12:00:00.000Z");
  });

  it("parses '8 December 2026' day-first", () => {
    const m = makeMarket({ question: "Will Y happen on 8 December 2026?" });
    expect(extractTargetInstants(m)[0].toISOString()).toBe("2026-12-08T12:00:00.000Z");
  });

  it("falls back to ISO timestamps when no human date", () => {
    const m = makeMarket({
      question: "Will Z?",
      resolutionCriteria: "Settles at 2026-12-11T00:00:00.000Z.",
    });
    expect(extractTargetInstants(m)[0].toISOString()).toBe("2026-12-11T00:00:00.000Z");
  });
});


function onsObs(label: string, v: number) {
  return {
    dimensions: { Time: { id: label, label } },
    observation: String(v),
  };
}

describe("fetchOfficialStats — ONS", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("sorts mmm-yy labels across centuries (Sep-26 > Dec-99), CSV newest-first", async () => {
    vi.stubGlobal("fetch", (async (u: string | URL) => {
      const url = String(u);
      if (url.includes("/observations")) {
        return new Response(
          JSON.stringify({
            observations: [
              onsObs("Sep-26", 101),
              onsObs("Dec-99", 68),
              onsObs("Oct-26", 102.02),
              onsObs("Jan-90", 50),
            ],
          }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          links: {
            latest_version: {
              href: "https://api.beta.ons.gov.uk/v1/datasets/gdp-to-four-decimal-places/editions/time-series/versions/69",
            },
          },
        }),
        { status: 200 },
      );
    }) as typeof fetch);
    const dir = mkdtempSync(join(tmpdir(), "ons-"));
    const m = makeMarket({
      question:
        "Will UK ONS report monthly GDP growth ≥0.1% for Oct 2026 in its Dec release?",
    });
    const [r] = await fetchOfficialStats(m, { source: "ons" }, dir);
    expect(r.sourceUrl).toMatch(/^https:\/\/\S+$/);
    const csv = readFileSync(r.csvPath!, "utf8").trim().split("\n");
    expect(csv[0]).toContain("month");
    // Base-rate summary rows at the very top of the file.
    expect(csv[1]).toContain("base_rate_all_history");
    // Newest observations first after summary; MoM = (102.02/101-1)*100.
    const octRow = csv.find((l) => l.includes("Oct-26,102.02"));
    expect(octRow).toBeDefined();
    expect(octRow).toContain("1.01");
    // Jan-90 (1990) must sort BELOW Sep-26 — i.e. appear later in the file.
    expect(csv.findIndex((l) => l.includes("Jan-90"))).toBeGreaterThan(
      csv.findIndex((l) => l.includes("Sep-26")),
    );
    // Base-rate summary for October present.
    expect(r.summary).toContain("October");
    expect(r.summary).toMatch(/base rate/i);
  });
});

describe("fetchOfficialStats — BCB", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("returns a space-free API sourceUrl and newest-first CSV", async () => {
    const mk = (d: string, v: string) => ({ data: d, valor: v });
    vi.stubGlobal("fetch", (async () => {
      return new Response(
        JSON.stringify([
          mk("01/10/2026", "0.60"),
          mk("01/11/2026", "0.44"),
          mk("01/12/2026", "0.32"),
          mk("01/01/2027", "0.21"),
        ]),
        { status: 200 },
      );
    }) as typeof fetch);
    const dir = mkdtempSync(join(tmpdir(), "bcb-"));
    const m = makeMarket({
      question:
        "Will Fipe's São Paulo IPC rise 0.50% or more in the December 2026 reading?",
      resolutionCriteria: "Yes if ≥0.50%.",
    });
    const [r] = await fetchOfficialStats(
      m,
      { source: "bcb", code: 193, label: "IPC-Fipe" },
      dir,
    );
    expect(r.sourceUrl).toMatch(/^https:\/\/\S+$/);
    expect(r.sourceUrl).toContain("bcdata.sgs.193");
    const csv = readFileSync(r.csvPath!, "utf8").trim().split("\n");
    expect(csv[1]).toMatch(/^2027-01-01,0\.21/); // newest first
    expect(csv[csv.length - 1]).toMatch(/^2026-10-01/); // oldest last
    expect(r.summary).toContain("3-month avg");
    expect(r.summary).toContain("≥0.5");
  });
});

