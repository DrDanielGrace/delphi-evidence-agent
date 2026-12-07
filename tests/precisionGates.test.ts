import { describe, it, expect, vi, afterEach } from "vitest";

const mockOfficial = vi.hoisted(() => ({ value: [] as unknown[] }));
vi.mock("../src/sources/officialApis.js", () => ({
  fetchOfficialEvidence: vi.fn(async () => mockOfficial.value),
  hasOfficialApiMatch: vi.fn(() => true),
  officialApiMatchName: vi.fn(() => "mock-official"),
}));

import {
  runFactChecks,
  failsAlreadyKnown,
  failsExactSubjectDeterministic,
  failsAbsenceAsProofCheck,
  failsReleaseMarketCheck,
  failsMinimumValueDeterministic,
  isReleaseMarket,
  namedReleaseSources,
  type FactCheckDeps,
} from "../src/pipeline/factChecks.js";
import { rebuildFreshBeforeSubmit } from "../src/pipeline/researcher.js";
import {
  evaluateQualifyMode,
  isPrecisionMode,
  QUALIFY_QUALIFIED_JUDGED,
} from "../src/pipeline/qualifyMode.js";
import { extractCleanSnippet } from "../src/sources/judgeReadability.js";
import {
  fetchSoftwareRelease,
  findVersionOnReleasePage,
  namedReleaseUrls,
} from "../src/sources/recipes/softwareReleases.js";
import { ProviderRouter } from "../src/llm/providerRouter.js";
import { DeepSeekClient } from "../src/llm/deepseek.js";
import { DelphiDb } from "../src/db/sqlite.js";
import { makeMarket } from "./helpers.js";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "../src/config/env.js";
import type { CompetitionMarket } from "../src/types.js";

// ---------------------------------------------------------------------------
// Regression — the REAL bad submissions the precision gates exist to kill.
// Each fixture must be blocked with the specific gate named.
// ---------------------------------------------------------------------------

/** LLM gates all pass — failures must come from the deterministic halves. */
const passGateDeps = (extra: Partial<FactCheckDeps> = {}): FactCheckDeps => ({
  matchCriteria: async () => 0.9,
  mainstreamHeadlines: async () => [] as string[],
  checkExactSubject: async () => ({
    exact_entity_match: true,
    exact_event_match: true,
    confidence: 0.95,
  }),
  checkMinimumValue: async () => ({
    adds_material_value: true,
    expected_verdict: "paid",
    confidence: 0.95,
  }),
  checkDuplicate: async () => ({
    adds_new_fact: true,
    likely_duplicate: false,
    confidence: 0.95,
  }),
  ...extra,
});

const hrs = (h: number) => new Date(Date.now() + h * 3600e3).toISOString();

describe("regression: real bad submissions are blocked", () => {
  it("FR Senate PLF 2027 — wrong scrutin + 'no qualifying fact' -> matchesExactSubject", async () => {
    const m = makeMarket({
      category: "votes_government",
      question:
        "Will the French Senate hold the final vote on the PLF 2027 budget bill by December 11, 2026?",
      resolutionCriteria:
        "Resolves YES if the French Senate votes on the PLF 2027 budget bill on or before December 11, 2026.",
      dataSources: ["https://www.senat.fr/scrutin-public"],
    });
    const res = await runFactChecks(passGateDeps(), m, {
      claim:
        "Scrutin n°145 on the légitime défense bill was recorded on senat.fr",
      dateUtc: hrs(-3),
      direction: "yes",
      sourceUrl: "https://www.senat.fr/scrutin-public/scr145.html",
      sourceType: "votes_gov_local",
      note:
        "No qualifying primary fact was found. Scrutin n°145 concerned a " +
        "légitime défense bill, a different measure; no PLF 2027 vote " +
        "record was retrieved from the official scrutiny page.",
    });
    expect(res.pass).toBe(false);
    expect(res.failed).toContain("matchesExactSubject");
  });

  it("USDA WASDE wheat — pot already dropped + 4-day-old generic report -> notAlreadyKnown", async () => {
    const m = makeMarket({
      category: "official_statistics",
      question:
        "Will the December WASDE report show Australia wheat production at or above 33.0 Mt?",
      resolutionCriteria:
        "Resolves YES if the December WASDE reports Australia wheat production >= 33.0 Mt.",
      dataSources: ["https://www.usda.gov/oce/commodity/wasde"],
      pots: { judgement: "20000000", settlement: "30000000" },
      potsRemaining: { judgement: "16650000", settlement: "30000000" },
    });
    const res = await runFactChecks(passGateDeps(), m, {
      claim:
        "ABARES December report estimates Australian wheat production at 32.0 Mt for the season",
      dateUtc: hrs(-96), // 4 days old — pot already dropped
      direction: "yes",
      sourceUrl: "https://www.abares.gov.au/research-report/wheat-dec",
      sourceType: "gov_stats",
      note:
        "The ABARES December crop report estimates Australian wheat " +
        "production at 32.0 Mt for the 2026-27 season, below the 33.0 Mt line.",
    });
    expect(res.pass).toBe(false);
    expect(res.failed).toContain("notAlreadyKnown");
  });

  it("Node.js v26.14.0 — GitHub tag + truncated note + no dist quote -> passesMinimumValue + releaseMarketProof", async () => {
    const m = makeMarket({
      category: "releases_standards",
      question:
        "Will Node.js publish release v26.14.0 on nodejs.org/dist/index.json by December 11, 2026?",
      resolutionCriteria:
        "Resolves YES if nodejs.org/dist/index.json lists v26.14.0 on or before December 11, 2026.",
      dataSources: ["https://nodejs.org/dist/index.json"],
    });
    const res = await runFactChecks(passGateDeps(), m, {
      claim:
        "GitHub release tag v26.14.0 was published on the nodejs/node repository on 2026-11-30",
      dateUtc: hrs(-24 * 7), // the tag is a week old
      direction: "yes",
      sourceUrl: "https://github.com/nodejs/node/releases/tag/v26.14.0",
      sourceType: "software-release-pipeline",
      note:
        "GitHub release tag v26.14.0 dated 2026-11-30 confirms the release " +
        "line on the nodejs/node repository, fetched 2026-12-07T05:0",
    });
    expect(res.pass).toBe(false);
    expect(res.failed).toContain("passesMinimumValue");
    expect(res.failed).toContain("releaseMarketProof");
  });

  it("Go 1.27.5 — 'no tag' absence pre-deadline + milestone page -> noAbsenceAsProof + releaseMarketProof", async () => {
    const m = makeMarket({
      category: "releases_standards",
      question:
        "Will Go publish go1.27.5 on go.dev/doc/devel/release by the market deadline?",
      resolutionCriteria:
        "Resolves YES if go.dev/doc/devel/release lists go1.27.5 before the deadline.",
      dataSources: ["https://go.dev/doc/devel/release"],
      closesAt: hrs(24),
      evidenceCutoffAt: hrs(24),
    });
    const res = await runFactChecks(passGateDeps(), m, {
      claim: "the golang/go repo has no go1.27.5 tag and no release listed yet",
      dateUtc: hrs(-1),
      direction: "no",
      sourceUrl: "https://github.com/golang/go/milestone/23",
      sourceType: "software-release-pipeline",
      note:
        'The milestone page lists no go1.27.5 tag; page footer reads ' +
        '"© 2026 GitHub, Inc. Footer navigation Manage cookies".',
    });
    expect(res.pass).toBe(false);
    expect(res.failed).toContain("noAbsenceAsProof");
    expect(res.failed).toContain("releaseMarketProof");
  });

  it("Swiss Federal Council — 'site-navigation only, names no candidate' note -> blocked", async () => {
    const m = makeMarket({
      category: "votes_government",
      question:
        "Will the Swiss Federal Council announce its new councillor election result at the December session?",
      resolutionCriteria:
        "Resolves YES if the Federal Council publishes the election result and tally before the deadline.",
      dataSources: ["https://www.admin.ch/gov/elections"],
      closesAt: hrs(24),
    });
    const res = await runFactChecks(passGateDeps(), m, {
      claim:
        "the Federal Council page contained only site-navigation text and names no candidate",
      dateUtc: hrs(-2),
      direction: "yes",
      sourceUrl: "https://www.admin.ch/gov/elections/council",
      sourceType: "votes_gov_local",
      note:
        "The official page contained only site-navigation text; it names " +
        "no candidate and publishes no tally for the election.",
    });
    expect(res.pass).toBe(false);
    expect(res.failed.length).toBeGreaterThan(0);
    expect(res.failed).toContain("matchesExactSubject");
  });
});

// ---------------------------------------------------------------------------
// Positive evidence — accepted-grade notes must pass in BOTH normal and
// precision mode with every LLM gate enabled.
// ---------------------------------------------------------------------------

describe("positive fixtures pass in normal AND precision mode", () => {
  const depsFor = (db: DelphiDb, precisionMode = false): FactCheckDeps =>
    passGateDeps({ db, precisionMode });

  const cases: { name: string; market: () => CompetitionMarket; cand: () => Parameters<typeof runFactChecks>[2] }[] = [
    {
      name: "official release index — exact version + qualifying date from nodejs.org",
      market: () =>
        makeMarket({
          category: "releases_standards",
          question:
            "Will Node.js publish release v26.14.0 on nodejs.org/dist/index.json by the market deadline?",
          resolutionCriteria:
            "Resolves YES if nodejs.org/dist/index.json lists v26.14.0 before the deadline.",
          dataSources: ["https://nodejs.org/dist/index.json"],
        }),
      cand: () => {
        const at = new Date(Date.now() - 5 * 60e3).toISOString();
        return {
          claim: `nodejs.org/dist/index.json lists v26.14.0 published at ${at}`,
          dateUtc: at,
          direction: "yes" as const,
          sourceUrl: "https://nodejs.org/dist/index.json",
          sourceType: "software-release-pipeline",
          note:
            `The official Node.js distribution index lists v26.14.0 released ` +
            `at ${at}. Direct quote: "v26.14.0 ${at} (lts: false)".`,
        };
      },
    },
    {
      name: "parliament roll-call — exact bill + seat math + verbatim quote",
      market: () =>
        makeMarket({
          category: "votes_government",
          question:
            "Will the Assemblée nationale hold the final vote on bill 2847/2026 (housing) by the deadline?",
          resolutionCriteria:
            "Resolves YES if the Assemblée nationale adopts bill 2847/2026 at final reading before the deadline.",
          dataSources: ["https://www.assemblee-nationale.fr/scrutins"],
        }),
      cand: () => ({
        claim:
          "The Assemblée adopted bill 2847/2026 at final reading with 312 votes in favor on the official roll-call page",
        dateUtc: hrs(-2),
        direction: "yes",
        sourceUrl: "https://www.assemblee-nationale.fr/scrutins/2847-2026",
        sourceType: "votes_gov_local",
        note:
          'The official scrutiny page records bill 2847/2026 adopted at ' +
          'final reading: "Scrutin — 312 pour, 189 contre — le projet de ' +
          'loi est adopté" published ' +
          new Date(Date.now() - 2 * 3600e3).toISOString().slice(0, 10) +
          ".",
      }),
    },
    {
      name: "statistics office — exact target observation period + delta math",
      market: () =>
        makeMarket({
          category: "official_statistics",
          question:
            "Will the national statistics office publish CPI for November 2026 at or above 0.3%?",
          resolutionCriteria:
            "Resolves YES if headline CPI for November 2026 is published at or above 0.3%.",
          dataSources: ["https://www.ons.gov.uk/economy"],
        }),
      cand: () => ({
        claim:
          "Headline CPI for November 2026 was published at 0.4% month-over-month on the statistics office portal",
        dateUtc: hrs(-2),
        direction: "yes",
        sourceUrl: "https://www.ons.gov.uk/economy/cpi-nov-2026",
        sourceType: "official_stats",
        note:
          'The statistics office published headline CPI for November 2026 ' +
          'at 0.4% month-over-month: "CPI November 2026: 0.4%" — 0.1 points ' +
          "above the 0.3% resolution threshold.",
      }),
    },
  ];

  for (const c of cases) {
    it(`${c.name} (normal)`, async () => {
      const db = new DelphiDb(":memory:");
      const res = await runFactChecks(depsFor(db), c.market(), c.cand());
      expect(res.failed).toEqual([]);
      expect(res.pass).toBe(true);
      db.close();
    });
    it(`${c.name} (precision mode)`, async () => {
      const db = new DelphiDb(":memory:");
      const res = await runFactChecks(depsFor(db, true), c.market(), c.cand());
      expect(res.failed).toEqual([]);
      expect(res.pass).toBe(true);
      db.close();
    });
  }
});

// ---------------------------------------------------------------------------
// Unit tests — thresholds, precision mode, chrome stripping, release pages.
// ---------------------------------------------------------------------------

describe("precision mode thresholds", () => {
  it("isPrecisionMode: >=10 judged across >=3 markets", () => {
    expect(
      isPrecisionMode({ judged: QUALIFY_QUALIFIED_JUDGED, pending: 0, distinctMarkets: 3 }),
    ).toBe(true);
    expect(
      isPrecisionMode({ judged: QUALIFY_QUALIFIED_JUDGED, pending: 0, distinctMarkets: 2 }),
    ).toBe(false);
    expect(
      isPrecisionMode({ judged: QUALIFY_QUALIFIED_JUDGED - 1, pending: 5, distinctMarkets: 5 }),
    ).toBe(false);
  });

  it("qualificationCounts excludes rejected AND manipulation verdicts", () => {
    const db = new DelphiDb(":memory:");
    const mk = (i: number) => `0x${String(i + 1).repeat(40)}`;
    const judged = (addr: string, verdict: string, status = "judged") => {
      const id = `d-${addr.slice(2, 10)}-${verdict}`;
      db.recordSubmission({
        delphiId: id,
        marketAddress: addr,
        direction: "yes",
        note: "n",
        status,
      });
      db.updateSubmissionByDelphiId(id, {
        status,
        verdict,
        bountyAmount: "0",
        judged: true,
      });
    };
    // 8 accepted + 2 rejected + 1 manipulation across 3 markets = 8 judged.
    for (let i = 0; i < 8; i++) judged(mk(i % 3), "accepted");
    judged(mk(0), "rejected", "rejected");
    judged(mk(1), "rejected", "rejected");
    judged(mk(2), "manipulation");
    const counts = db.qualificationCounts();
    expect(counts.judged).toBe(8);
    expect(isPrecisionMode(counts)).toBe(false);
    db.close();
  });

  it("evaluateQualifyMode: qualified miner stays OFF on Dec 9/Dec 10", () => {
    const counts = { judged: 10, pending: 0, distinctMarkets: 4 };
    for (const t of [QUALIFY_CHECKPOINT(9), QUALIFY_CHECKPOINT(10)]) {
      const r = evaluateQualifyMode(counts, t);
      expect(r.active).toBe(false);
      expect(r.reason).toBe("qualified_precision_mode");
      expect(r.precisionMode).toBe(true);
    }
  });

  it("precision mode raises LLM gate thresholds: exact-subject 0.80 < 0.85 fails", async () => {
    const m = makeMarket({
      question: "Will the council publish the harbor lease record by the deadline?",
    });
    const cand = {
      claim: "the council published the harbor lease record on 2026-12-06",
      dateUtc: hrs(-2),
      direction: "yes" as const,
      sourceUrl: "https://www.example.gov/council/record-1",
      note: "The council published the harbor lease record on the official site on 2026-12-06 at 14:00 UTC.",
    };
    // Normal mode: confidence 0.80 >= 0.75 threshold -> passes.
    const normal = await runFactChecks(
      passGateDeps({
        checkExactSubject: async () => ({
          exact_entity_match: true,
          exact_event_match: true,
          confidence: 0.8,
        }),
      }),
      m,
      cand,
    );
    expect(normal.failed).not.toContain("matchesExactSubject");
    // Precision mode: same 0.80 < 0.85 threshold -> fails closed.
    const precision = await runFactChecks(
      passGateDeps({
        precisionMode: true,
        checkExactSubject: async () => ({
          exact_entity_match: true,
          exact_event_match: true,
          confidence: 0.8,
        }),
      }),
      m,
      cand,
    );
    expect(precision.failed).toContain("matchesExactSubject");
  });

  it("precision mode raises criteria threshold: matchCriteria 0.7 < 0.80 fails", async () => {
    const m = makeMarket({
      question: "Will the council publish the harbor lease record by the deadline?",
    });
    const cand = {
      claim: "the council published the harbor lease record on 2026-12-06",
      dateUtc: hrs(-2),
      direction: "yes" as const,
      sourceUrl: "https://www.example.gov/council/record-1",
      note: "The council published the harbor lease record on the official site on 2026-12-06 at 14:00 UTC.",
    };
    const normal = await runFactChecks(
      passGateDeps({ matchCriteria: async () => 0.7 }),
      m,
      cand,
    );
    expect(normal.failed).not.toContain("hitsResolutionCriteria");
    const precision = await runFactChecks(
      passGateDeps({ precisionMode: true, matchCriteria: async () => 0.7 }),
      m,
      cand,
    );
    expect(precision.failed).toContain("hitsResolutionCriteria");
  });
});

function QUALIFY_CHECKPOINT(day: number): number {
  return Date.UTC(2026, 11, day, 18, 0, 0);
}

describe("edge-case regressions (diff review)", () => {
  it("raced minValue: fresh release note citing an old window-start date still passes", () => {
    const m = makeMarket({ listedAt: hrs(-24 * 14) });
    const fresh = new Date(Date.now() - 5 * 60e3).toISOString();
    expect(
      failsMinimumValueDeterministic(m, {
        claim: "the index lists v26.14.0 released today",
        dateUtc: fresh,
        sourceUrl: "https://nodejs.org/dist/index.json",
        sourceType: "software-release-pipeline",
        note: `v26.14.0 was released ${fresh} on the official distribution index; the market window opened ${hrs(-24 * 14).slice(0, 10)}.`,
      }),
    ).toBe(false);
  });

  it("raced minValue: a stale verb-dated release inside a fresh note fails", () => {
    const m = makeMarket();
    const fresh = new Date(Date.now() - 5 * 60e3).toISOString();
    const old = new Date(Date.now() - 7 * 24 * 60 * 60e3).toISOString();
    expect(
      failsMinimumValueDeterministic(m, {
        claim: "the feed shows v26.14.0 released last week",
        dateUtc: fresh, // fresh FETCH timestamp must not rescue a stale fact
        sourceUrl: "https://nodejs.org/dist/index.json",
        sourceType: "software-release-pipeline",
        note: `the distribution index shows v26.14.0 released ${old} and no newer entry appears.`,
      }),
    ).toBe(true);
  });

  it("failsAlreadyKnown: queued candidate notes don't self-duplicate; own submissions do", async () => {
    const db = new DelphiDb(":memory:");
    const m = makeMarket();
    const note =
      "The council published the harbor lease record on 2026-12-06 at 14:00 UTC on the official site.";
    // Queued candidate draft carrying the same note -> NOT a duplicate.
    db.insertCandidate({
      marketAddress: m.address,
      claim: "the council published the harbor lease record",
      note,
      status: "queued_ready",
    } as never);
    const draftFail = await failsAlreadyKnown({ db }, m, {
      claim: "the council published the harbor lease record on 2026-12-06",
      note,
    });
    expect(draftFail).toBe(false);
    // The same note as an actual prior submission -> blocked.
    db.recordSubmission({
      delphiId: "sub-self-1",
      marketAddress: m.address,
      direction: "yes",
      note,
      status: "submitted",
      txSignature: "t",
    } as never);
    const subFail = await failsAlreadyKnown({ db }, m, {
      claim: "the council published the harbor lease record on 2026-12-06",
      note,
    });
    expect(subFail).toBe(true);
  });

  it("rebuildFreshBeforeSubmit: a stale tag cannot masquerade as fresh on rebuild", async () => {
    const db = new DelphiDb(":memory:");
    const stale = new Date(Date.now() - 7 * 24 * 60 * 60e3).toISOString();
    const m = makeMarket({
      listedAt: hrs(-24 * 10),
      question:
        "Will Go publish version 1.27.5 on the official release page by the deadline?",
      dataSources: ["https://github.com/golang/go/releases"],
    });
    mockOfficial.value = [
      {
        fetcher: "software-release-pipeline",
        summary: "Go 1.27.5 is listed on the official releases feed",
        sourceUrl: "https://github.com/golang/go/releases/tag/go1.27.5",
        title: "releases",
        publisher: "GitHub",
        retrievedAtUtc: new Date().toISOString(), // fresh FETCH…
        sourceUpdatedAtUtc: stale, // …but the tag itself is 7 days old
        csvPath: undefined,
      },
    ];
    const writerRouter = {
      generateGateJson: vi.fn(async (_p: string, o?: { label?: string }) => {
        const l = o?.label ?? "";
        if (l.startsWith("fact-check:")) return { data: { score: 0.9, reason: "ok" } };
        if (l.startsWith("subj:")) return { data: { exact_entity_match: true, exact_event_match: true, confidence: 0.9 } };
        if (l.startsWith("dup:")) return { data: { adds_new_fact: true, likely_duplicate: false, confidence: 0.9 } };
        if (l.startsWith("val:")) return { data: { adds_material_value: true, expected_verdict: "paid", confidence: 0.9 } };
        return { data: { score: 0.9 } };
      }),
      writeNoteJson: vi.fn(async () => ({
        data: {
          note: `Go 1.27.5 is listed on the official releases page. Direct quote: "go1.27.5 released ${stale.slice(0, 10)}". Official release feed.`,
          summaryOneLine: "release",
        },
        provider: "deepseek",
      })),
    } as never;
    const res = await rebuildFreshBeforeSubmit(
      m,
      {
        direction: "yes",
        note: "stale note",
        sourceUrl: "https://github.com/golang/go/releases/tag/go1.27.5",
      } as never,
      {
        db,
        cfg: { dryRun: true, artifactsDir: "/tmp/precision-rebuild-test" } as never,
        router: writerRouter,
      } as never,
    );
    expect(res.ok).toBe(false);
    expect(res.reason).toContain("passesMinimumValue");
  });
});

describe("extractCleanSnippet strips inline chrome", () => {
  it("footer/nav strings inside a line are removed, never quoted", () => {
    const text =
      "Skip to content Navigation Menu\n" +
      "The council approved the harbor lease at its session with 8 votes in favor.\n" +
      "Footer navigation © 2026 GitHub Manage cookies Do not share my personal information\n" +
      "Travaux récents Vidéos Accueil Load more";
    const s = extractCleanSnippet(text, ["harbor lease"]);
    expect(s).toBeDefined();
    expect(s).toContain("harbor lease");
    expect(s).not.toMatch(/Footer navigation|© 2026|Manage cookies|Load more|Travaux/i);
  });

  it("page that is ONLY chrome returns undefined", () => {
    expect(
      extractCleanSnippet(
        "Skip to content Navigation Menu\nFooter navigation © 2026 AcmeCorp Manage cookies",
      ),
    ).toBeUndefined();
  });
});

describe("softwareReleases official-page verification", () => {
  it("findVersionOnReleasePage finds version + date on a JSON index", () => {
    const idx = JSON.stringify([
      { version: "v26.14.0", date: "2026-12-06", lts: false },
      { version: "v26.13.0", date: "2026-11-15", lts: false },
    ]);
    const hit = findVersionOnReleasePage(idx, "26.14.0", false);
    expect(hit?.version).toBe("v26.14.0");
    expect(hit?.dateIso).toBe("2026-12-06");
    expect(hit?.entry).toContain("v26.14.0");
    // Target absent -> null; "or later" -> higher version qualifies.
    expect(findVersionOnReleasePage(idx, "26.15.0", false)).toBeNull();
    expect(findVersionOnReleasePage(idx, "26.13.0", true)?.version).toBe(
      "v26.14.0",
    );
  });

  it("fetchSoftwareRelease uses the named official page: hit -> submittable, miss -> contextOnly", async () => {
    const dir = mkdtempSync(join(tmpdir(), "swrel-"));
    const market = (ds: string[]) =>
      makeMarket({
        category: "releases_standards",
        question:
          "Will Node.js publish release v26.14.0 on nodejs.org/dist/index.json by the deadline?",
        resolutionCriteria:
          "Resolves YES if nodejs.org/dist/index.json lists v26.14.0 before the deadline.",
        dataSources: ds,
      });
    const withIndex = (rows: unknown[]) => {
      vi.stubGlobal("fetch", async (input: unknown) => {
        const url = String(input);
        if (url.includes("nodejs.org")) {
          return new Response(JSON.stringify(rows), {
            headers: { "content-type": "application/json" },
          });
        }
        if (url.includes("/commits/")) {
          return new Response(
            JSON.stringify({ commit: { committer: { date: "" } } }),
          );
        }
        // api.github.com endpoints -> empty payloads.
        return new Response(JSON.stringify([]));
      });
    };

    // Version listed on the official index -> exact URL + real date, NOT contextOnly.
    withIndex([{ version: "v26.14.0", date: "2026-12-06", lts: false }]);
    const m1 = market(["https://nodejs.org/dist/index.json"]);
    const r1 = await fetchSoftwareRelease(
      m1,
      { owner: "nodejs", repo: "node", version: "26.14.0" },
      dir,
    );
    expect(r1[0].sourceUrl).toBe("https://nodejs.org/dist/index.json");
    expect(r1[0].sourceUpdatedAtUtc).toBe("2026-12-06T00:00:00.000Z");
    expect(r1[0].contextOnly).not.toBe(true);
    expect(r1[0].summary).toContain("v26.14.0");

    // Version NOT listed -> contextOnly: true (never an auto-injected absence).
    withIndex([{ version: "v26.13.0", date: "2026-11-15", lts: false }]);
    const r2 = await fetchSoftwareRelease(
      m1,
      { owner: "nodejs", repo: "node", version: "26.14.0" },
      dir,
    );
    expect(r2[0].contextOnly).toBe(true);
  });

  it("bare host/path tokens (no https://) are recognized as named release pages", () => {
    const m = makeMarket({
      category: "releases_standards",
      question:
        "Will Node.js publish release v26.14.0 on nodejs.org/dist/index.json by the deadline?",
      dataSources: ["go.dev/doc/devel/release"],
    });
    const named = namedReleaseSources(m);
    expect(
      named.some((n) => n.host === "nodejs.org" && n.path.startsWith("/dist")),
    ).toBe(true);
    expect(
      named.some((n) => n.host === "go.dev" && n.path.includes("devel")),
    ).toBe(true);
    // namedReleaseUrls prepends https:// for fetching.
    const m2 = makeMarket({
      question: "Will Node.js publish v26.14.0 on nodejs.org/dist/index.json?",
    });
    expect(namedReleaseUrls(m2)).toContain(
      "https://nodejs.org/dist/index.json",
    );
    // Decimal versions like "1.27.5/foo" are NOT mistaken for host/path.
    const m3 = makeMarket({
      question: "Will version 1.27.5/foo ship soon?",
      dataSources: [],
    });
    expect(namedReleaseUrls(m3)).toHaveLength(0);
  });

  it("namedReleaseUrls pulls URLs from question + dataSources only", () => {
    const urls = namedReleaseUrls(
      makeMarket({
        question: "Will the release land on https://releases.example.com/index ?",
        dataSources: ["https://releases.example.com/index", "https://wiki.example.com/notes"],
      }),
    );
    expect(urls).toContain("https://releases.example.com/index");
    expect(urls).toContain("https://wiki.example.com/notes");
  });
});

describe("SubQ is reader-only", () => {
  function res(body: unknown, status = 200): Response {
    const text = typeof body === "string" ? body : JSON.stringify(body);
    return {
      ok: status >= 200 && status < 300,
      status,
      text: async () => text,
      json: async () => JSON.parse(text),
    } as unknown as Response;
  }
  const chatOk = (payload: unknown) =>
    res({
      choices: [{ message: { content: JSON.stringify(payload) }, finish_reason: "stop" }],
      usage: { prompt_tokens: 1, completion_tokens: 1 },
    });
  const geminiOk = (payload: unknown) =>
    res({
      candidates: [{ content: { parts: [{ text: JSON.stringify(payload) }] } }],
      usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 },
    });
  const testCfg = (subqMode: "off" | "shadow" | "primary"): Config => ({
    delphiApiUrl: "https://delphi.test",
    delphiApiAccessKey: "k",
    delphiWallet: "0x" + "b".repeat(40),
    competitionSiteUrl: "https://c.test",
    geminiApiKey: "gk",
    geminiModel: "g",
    geminiHardModel: "g",
    groqApiKey: "k",
    groqModel: "g",
    openrouterApiKey: "k",
    deepseekApiKey: "dk",
    deepseekModel: "d",
    subqApiKey: "sk",
    subqMode,
    subqModel: "subq-savant-latest",
    agentId: "t",
    agentDisplayName: "t",
    agentHarness: "t",
    agentModel: "t",
    dryRun: true,
    dataDir: "./data",
    artifactsDir: "./artifacts",
    concordiumNetwork: "testnet",
    concordiumMcpUrl: "x",
    concordiumAgentUri: "x",
    concordiumX402PriceMicroCcd: "1",
    concordiumWalletProxyUrl: "x",
  });

  function makeRouter(subqMode: "off" | "shadow" | "primary") {
    const cfg = testCfg(subqMode);
    const calls: string[] = [];
    const fetchFn = (async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      calls.push(url);
      let body: Record<string, unknown> = {};
      try {
        body = JSON.parse(String(init?.body ?? "{}"));
      } catch {
        /* non-JSON */
      }
      if (url.includes("api.subq.ai")) return chatOk({ candidates: [] });
      if (url.includes("generativelanguage")) return geminiOk({ ok: true });
      if (url.includes("api.deepseek.com")) return chatOk({ note: "d" });
      void body;
      return chatOk({ ok: true });
    }) as typeof fetch;
    const db = new DelphiDb(":memory:");
    const router = new ProviderRouter(cfg, db, {
      fetchFn,
      deepseek: new DeepSeekClient(cfg, db, { fetchFn }),
      sleep: async () => {},
    });
    return { router, calls, db };
  }

  it("extract uses SubQ in primary; gates + writer NEVER do", async () => {
    const { router, calls } = makeRouter("primary");
    const ex = await router.generateReaderJson<{ candidates: unknown[] }>("p", {
      label: "extract",
      task: "extract",
    });
    expect(ex.provider).toBe("subq");
    const gate = await router.generateGateJson<{ ok: boolean }>("p", { label: "exact_subject" });
    expect(gate.provider).not.toBe("subq");
    const fc = await router.generateReaderJson<{ matches_resolution_criteria?: number }>("p", {
      label: "fact_check_criteria",
      task: "fact_check_criteria",
    });
    expect(fc.provider).not.toBe("subq");
    const w = await router.writeNoteJson<{ note: string }>("p", "note-writer");
    expect(w.provider).toBe("deepseek");
    expect(calls.filter((u) => u.includes("api.subq.ai")).length).toBe(1);
  });
});
