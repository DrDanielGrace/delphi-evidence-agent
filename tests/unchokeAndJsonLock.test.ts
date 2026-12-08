/**
 * Truncation-Strike Lock + Unchoke-Volume fixes — deterministic coverage:
 * 1. Raw-JSON API links are stripped from submit payloads; oversized CSVs
 *    are compacted so the verified peak rows sit inside the judge's
 *    truncated read window (<3 KB); a verified_summary.csv is synthesized
 *    when a stripped JSON link left no attachment.
 * 2. sameMarketCooldown split: 6h same-source vs 30m different-source.
 * 3. Untouched-market blitz: 72h freshness + lowered 0.45/0.55 checker bar
 *    on 0-submission open markets (source_supports_fact stays a HARD gate),
 *    plus drained-judgement + live-settlement eligibility in scoring.
 * 4. gatherPrimaryContent widened `since listedAt` fallback pass when a
 *    0-submission open market produced zero usable pages.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DelphiDb } from "../src/db/sqlite.js";
import {
  compactCsvText,
  isLargeRawJsonApiUrl,
  MAX_COMPACT_CSV_BYTES,
  sanitizeSubmitLinksAndFiles,
  type SubmitFile,
} from "../src/sources/judgeReadability.js";
import {
  DIFFERENT_SOURCE_COOLDOWN_MS,
  failsFreshnessGate,
  failsSameMarketCooldown,
  runFactChecks,
  SAME_SOURCE_COOLDOWN_MS,
  type FactCheckCandidate,
} from "../src/pipeline/factChecks.js";
import { scoreMarketForRanking } from "../src/config/scoring.js";
import { makeMarket } from "./helpers.js";

// --- gather-level mock: search/fetch can never leak out ----------------------
vi.mock("../src/sources/search.js", async (importOriginal) => {
  const orig =
    await importOriginal<typeof import("../src/sources/search.js")>();
  return {
    ...orig,
    searchWeb: vi.fn(
      async (
        _q: string,
        _db: unknown,
        _cfg: unknown,
        o?: { forceSinceListedAt?: boolean },
      ) =>
        o?.forceSinceListedAt
          ? [
              {
                title: "Rescued post-listing report",
                url: "https://example.com/rescued",
                snippet: "s",
                source: "searxng",
              },
            ]
          : [],
    ),
    fetchSanitizedPage: vi.fn(
      async (url: string) =>
        `[UPDATED_UTC: 2026-12-08T10:00:00Z] ${url} ` +
        "Official body text with the verified figure. " +
        "x".repeat(300),
    ),
    searchBreakingNews: vi.fn(async () => []),
  };
});

import { gatherPrimaryContent } from "../src/pipeline/researcher.js";
import {
  fetchSanitizedPage,
  searchWeb,
} from "../src/sources/search.js";
import type { Config } from "../src/config/env.js";

const cfg = {
  dryRun: true,
  artifactsDir: "./artifacts",
  dataDir: "./data",
  competitionSiteUrl: "https://competition.example",
} as Config;

type QueryPlan = Parameters<typeof gatherPrimaryContent>[1];

const csvFile = (text: string, name = "grid_tso_elexon.csv"): SubmitFile => ({
  name,
  blob: new Blob([text], { type: "text/csv" }),
});

// ---------------------------------------------------------------------------
// 1. Raw-JSON truncation lock + compact <3 KB CSV
// ---------------------------------------------------------------------------
describe("raw-JSON link lock + compact CSV", () => {
  it("flags raw JSON API URLs but never human HTML/PDF pages", () => {
    // ?format=json endpoints
    expect(
      isLargeRawJsonApiUrl(
        "https://data.elexon.co.uk/bmrs/api/v1/forecast/demand/day-ahead?format=json",
      ),
    ).toBe(true);
    expect(
      isLargeRawJsonApiUrl(
        "https://aviationweather.gov/api/data/metar?ids=EPWA&format=json",
      ),
    ).toBe(true);
    expect(
      isLargeRawJsonApiUrl(
        "https://en.wikipedia.org/w/api.php?action=parse&format=json",
      ),
    ).toBe(true);
    // .json path + known raw hosts
    expect(
      isLargeRawJsonApiUrl("https://services.swpc.noaa.gov/json/goes.json"),
    ).toBe(true);
    // >8 KB application/json body
    expect(
      isLargeRawJsonApiUrl("https://example.com/data", {
        contentType: "application/json",
        bodyBytes: 20_000,
      }),
    ).toBe(true);
    // Human pages pass through untouched.
    expect(
      isLargeRawJsonApiUrl("https://www.bundestag.de/dokumente/21/886"),
    ).toBe(false);
    expect(
      isLargeRawJsonApiUrl("https://www.ons.gov.uk/releases/report.pdf"),
    ).toBe(false);
    expect(isLargeRawJsonApiUrl("https://example.com/a.html")).toBe(false);
    expect(isLargeRawJsonApiUrl(null)).toBe(false);
  });

  it("strips the raw JSON link and compacts a >3 KB CSV to header + top rows", async () => {
    const header =
      "metric,time_utc,demand_mw,threshold_mw,delta_mw,publish_time";
    const rows = [
      "day_peak,2026-12-09T17:30Z,40820,39700,1120,2026-12-08T12:00Z",
      "latest,2026-12-09T08:00Z,36100,39700,-3600,2026-12-08T12:00Z",
      ...Array.from(
        { length: 200 },
        (_, i) =>
          `window_row,2026-12-09T${String(Math.floor(i / 12)).padStart(2, "0")}:${String((i * 5) % 60).padStart(2, "0")}Z,${38000 + i},39700,${-1700 + i},2026-12-08T12:00Z`,
      ),
    ];
    const bigCsv = `${header}\n${rows.join("\n")}\n`;
    expect(Buffer.byteLength(bigCsv, "utf8")).toBeGreaterThan(
      MAX_COMPACT_CSV_BYTES,
    );

    const res = await sanitizeSubmitLinksAndFiles({
      links: [
        "https://data.elexon.co.uk/bmrs/api/v1/forecast/demand/day-ahead?format=json",
        "https://www.bundestag.de/dokumente/21/886",
      ],
      files: [csvFile(bigCsv)],
      note: "verified note",
    });
    expect(res.strippedJsonLinks).toEqual([
      "https://data.elexon.co.uk/bmrs/api/v1/forecast/demand/day-ahead?format=json",
    ]);
    expect(res.links).toEqual(["https://www.bundestag.de/dokumente/21/886"]);
    expect(res.files).toHaveLength(1);
    const text = await res.files[0]!.blob.text();
    expect(Buffer.byteLength(text, "utf8")).toBeLessThan(
      MAX_COMPACT_CSV_BYTES,
    );
    // Header + day_peak + latest survive inside the first bytes.
    expect(text.startsWith(header)).toBe(true);
    expect(text.slice(0, 500)).toContain("40820");
    expect(text.slice(0, 500)).toContain("day_peak");
    expect(text.slice(0, 500)).toContain("latest");
  });

  it("synthesizes verified_summary.csv when a stripped JSON link had no file", async () => {
    const res = await sanitizeSubmitLinksAndFiles({
      links: [
        "https://data.elexon.co.uk/bmrs/api/v1/forecast/demand/day-ahead?format=json",
      ],
      files: [],
      note: "Elexon day-ahead peak 40,820 MW vs 39,700 MW threshold",
    });
    expect(res.links).toEqual([]);
    expect(res.files).toHaveLength(1);
    expect(res.files[0]!.name).toBe("verified_summary.csv");
    const text = await res.files[0]!.blob.text();
    expect(Buffer.byteLength(text, "utf8")).toBeLessThan(1024);
    expect(text).toContain("source_endpoint");
    expect(text).toContain("40,820 MW");
  });

  it("compactCsvText keeps header + leading rows strictly under the cap", () => {
    const header = "a,b,c";
    const csv = `${header}\n${Array.from({ length: 100 }, (_, i) => `r${i},x,y`).join("\n")}\n`;
    const out = compactCsvText(csv, 200);
    expect(out.startsWith(`${header}\n`)).toBe(true);
    expect(Buffer.byteLength(out, "utf8")).toBeLessThanOrEqual(200);
    expect(out.endsWith("\n")).toBe(true);
    // Under the cap already -> untouched.
    const small = `${header}\nr0,x,y\n`;
    expect(compactCsvText(small, 3000)).toBe(small);
  });
});

// ---------------------------------------------------------------------------
// 2. Cooldown split: 6h same-source vs 30m different-source
// ---------------------------------------------------------------------------
describe("same-source vs different-source cooldown split", () => {
  const market = () => makeMarket();
  const cand = (sourceUrl: string): FactCheckCandidate => ({
    // Deliberately free of PROCEDURAL_STEP_RE words ("second", "final",
    // "reading", "committee"…) so the distinct-step bypass stays quiet.
    claim: "Independent survey pegs the margin at 3 points",
    dateUtc: new Date().toISOString(),
    direction: "yes",
    sourceUrl,
  });
  const stubDb = (subs: {
    createdAt: string;
    note?: string | null;
    sourceUrl?: string | null;
    sourceType?: string | null;
  }[]) =>
    ({
      lastSubmissionForMarket: () => subs[0] ?? null,
      recentSubmissionsForMarket: () => subs,
    }) as never;

  const subAt = (msAgo: number, sourceUrl: string) => ({
    createdAt: new Date(Date.now() - msAgo).toISOString(),
    note: "earlier verified note",
    sourceUrl,
  });

  it("same host within 6h is BLOCKED; past 6h PASSES", () => {
    const db = stubDb([
      subAt(2 * 3600e3, "https://data.elexon.co.uk/bmrs/api/v1/old"),
    ]);
    const c = cand("https://data.elexon.co.uk/bmrs/api/v1/new");
    expect(failsSameMarketCooldown(db, market(), c)).toBe(true);
    const later = Date.now() + 4.5 * 3600e3; // sub age becomes 6.5h
    expect(failsSameMarketCooldown(db, market(), c, later)).toBe(false);
  });

  it("exact same URL blocked for the full 6h window", () => {
    const url = "https://www.bundestag.de/dokumente/21/886";
    const db = stubDb([subAt(SAME_SOURCE_COOLDOWN_MS - 60e3, url)]);
    expect(failsSameMarketCooldown(db, market(), cand(url))).toBe(true);
    const dbOld = stubDb([subAt(SAME_SOURCE_COOLDOWN_MS + 60e3, url)]);
    expect(failsSameMarketCooldown(dbOld, market(), cand(url))).toBe(false);
  });

  it("different verified host blocked only 30m; past 35m PASSES", () => {
    const db = stubDb([
      subAt(15 * 60e3, "https://www.bundestag.de/dokumente/21/886"),
    ]);
    const c = cand("https://www.handelsblatt.com/politik/pnog-report");
    expect(failsSameMarketCooldown(db, market(), c)).toBe(true);
    const later = Date.now() + 25 * 60e3; // sub age becomes 40m
    expect(failsSameMarketCooldown(db, market(), c, later)).toBe(false);
    // Sanity: 30m boundary — 29m still blocked, 31m free.
    const dbEdge = stubDb([
      subAt(DIFFERENT_SOURCE_COOLDOWN_MS + 60e3, "https://www.bundestag.de/x"),
    ]);
    expect(failsSameMarketCooldown(dbEdge, market(), c)).toBe(false);
  });

  it("no-URL stubs fall back to sourceType / both-empty => same source", () => {
    const db = stubDb([
      { createdAt: new Date(Date.now() - 3600e3).toISOString(), note: "" },
    ]);
    // Legacy stub rows carry no URL — treated as same-source (6h).
    expect(failsSameMarketCooldown(db, market(), cand(""))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 3. Untouched-market blitz: 72h freshness + 0.45/0.55 bar + eligibility
// ---------------------------------------------------------------------------
describe("untouched-market blitz", () => {
  it("72h freshness on a 0-sub open market; 80h fails; 1-sub market stays on standard caps", () => {
    const listedAt = new Date(Date.now() - 72 * 3600e3).toISOString();
    // Judgement pot partially consumed — the pre-existing "untouched
    // FULL-pot is always fresh" escape stays quiet so the 72h cap bites.
    const m = makeMarket({
      listedAt,
      potsRemaining: { judgement: "10000000", settlement: "30000000" },
    });
    const c = (hoursAgo: number): FactCheckCandidate => ({
      claim: "post-listing verified figure",
      dateUtc: new Date(Date.now() - hoursAgo * 3600e3).toISOString(),
      direction: "yes",
      sourceUrl: "https://www.bundestag.de/x",
    });
    // 60h-old post-listing fact on a 0-sub open market -> fresh.
    expect(
      failsFreshnessGate(m, c(60), { marketSubmissionsCount: 0 }),
    ).toBe(false);
    // 80h -> beyond the 72h blitz window -> stale.
    expect(
      failsFreshnessGate(m, c(80), { marketSubmissionsCount: 0 }),
    ).toBe(true);
    // Same 60h fact on a market we already covered -> standard cap fails.
    expect(
      failsFreshnessGate(m, c(60), { marketSubmissionsCount: 1 }),
    ).toBe(true);
  });

  const passCand = (): FactCheckCandidate => ({
    claim: "Bundestag health committee voted 22 for 14 to recommend PNOG passage on Dec 8.",
    dateUtc: new Date(Date.now() - 3600e3).toISOString(),
    direction: "yes",
    sourceUrl: "https://www.bundestag.de/dokumente/21/886",
    sourceType: "swiss_parlament",
    note: "The official Bundestag docket BT-Drs. 21/886 records the health committee voting 22 for 14 on Dec 8, 2026 to recommend passage; the third reading follows on Dec 9, 2026 at 14:00 UTC.",
  });
  const mBundestag = () =>
    makeMarket({
      question:
        "Will the German Bundestag pass the Pflege neuordnungsgesetz (PNOG, BT-Drs. 21/886) by Dec 11, 2026?",
    });
  const consolidated = (criteria: number, confidence: number) => ({
    source_supports_fact: true,
    exact_entity_match: true,
    exact_event_match: true,
    matches_resolution_criteria: criteria,
    adds_new_fact: true,
    likely_duplicate: false,
    adds_material_value: true,
    expected_verdict: "paid",
    confidence,
    reason: "ok",
  });
  const deps = (
    db: DelphiDb,
    data: ReturnType<typeof consolidated>,
    extra: Record<string, unknown> = {},
  ) =>
    ({
      db,
      router: {
        checkGateJson: vi.fn(async () => ({
          data,
          provider: "gemini_lite",
        })),
      } as never,
      mainstreamHeadlines: async () => [] as string[],
      ...extra,
    }) as never;

  it("0.48 criteria / 0.58 confidence PASSES on a 0-sub open market", async () => {
    const db = new DelphiDb(":memory:");
    const res = await runFactChecks(
      deps(db, consolidated(0.48, 0.58)),
      mBundestag(),
      passCand(),
    );
    expect(res.pass).toBe(true);
    db.close();
  });

  it("source_supports_fact: false still HARD-fails even at 0.95", async () => {
    const db = new DelphiDb(":memory:");
    const res = await runFactChecks(
      deps(db, {
        ...consolidated(0.95, 0.95),
        source_supports_fact: false,
      }),
      mBundestag(),
      passCand(),
    );
    expect(res.pass).toBe(false);
    db.close();
  });

  it("0.48 / 0.58 FAILS on a market that already has 1 submission", async () => {
    const db = new DelphiDb(":memory:");
    const res = await runFactChecks(
      deps(db, consolidated(0.48, 0.58), { ownSubmissionsOnMarket: 1 }),
      mBundestag(),
      passCand(),
    );
    expect(res.pass).toBe(false);
    db.close();
  });

  it("0-sub market with drained judgement + live settlement stays eligible and outranks covered markets", () => {
    const drained = makeMarket({
      potsRemaining: { judgement: "500000", settlement: "30000000" },
    });
    const ctx = {
      nowMs: Date.now(),
      isNewMarket: false,
      hasOfficialApi: false,
      existingAcceptedOnMarket: 0,
      remainingSlotsOnMarket: 3,
      potPriorityEnabled: true,
      existingSubmissionsOnMarket: 0,
    };
    const r0 = scoreMarketForRanking(drained, ctx);
    expect(r0.eligible).toBe(true);
    const covered = scoreMarketForRanking(drained, {
      ...ctx,
      existingSubmissionsOnMarket: 2,
      alreadySubmitted: true,
    });
    expect(covered.eligible).toBe(false); // drained judgement + no untouched/settlement blitz
    expect(r0.score).toBeGreaterThan(covered.score);
  });
});

// ---------------------------------------------------------------------------
// 4. 0-submission search fallback: widen `since listedAt` on empty pass
// ---------------------------------------------------------------------------
describe("0-submission widened search fallback", () => {
  beforeEach(() => {
    vi.mocked(searchWeb).mockClear();
    vi.mocked(fetchSanitizedPage).mockClear();
  });

  it("empty past-24h pass on a 0-sub open market triggers forceSinceListedAt", async () => {
    const db = new DelphiDb(":memory:");
    const market = makeMarket();
    const plan: QueryPlan = {
      keyEntity: "PNOG bill",
      englishQueries: ["pnog bundestag committee vote"],
    };
    const out = await gatherPrimaryContent(
      market,
      plan,
      [],
      { db, cfg } as never,
      null,
      null,
    );
    // The widened pass ran and its URL was fetched + included.
    const forcedCalls = vi
      .mocked(searchWeb)
      .mock.calls.filter(
        (c) => (c[3] as { forceSinceListedAt?: boolean })?.forceSinceListedAt,
      );
    expect(forcedCalls.length).toBeGreaterThan(0);
    const fetched = vi.mocked(fetchSanitizedPage).mock.calls.map((c) =>
      String(c[0]),
    );
    expect(fetched).toContain("https://example.com/rescued");
    expect(out).toContain("https://example.com/rescued");
    db.close();
  });
});
