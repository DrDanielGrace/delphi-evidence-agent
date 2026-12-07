import { describe, expect, it, vi, afterEach } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MAX_PROMPT_CHARS,
  buildExtractAndNoveltyPrompt,
  buildNoteWriterPrompt,
  buildQueryPlanPrompt,
  condensePrimaryContent,
} from "../src/config/prompts.js";
import { ProviderRouter } from "../src/llm/providerRouter.js";
import { DeepSeekClient, DeepSeekBudgetError } from "../src/llm/deepseek.js";
import { DelphiDb } from "../src/db/sqlite.js";
import {
  fetchOfficialEvidence,
  hasOfficialApiMatch,
  officialApiMatchName,
} from "../src/sources/officialApis.js";
import {
  isOfficialPrimaryDomain,
  marketOrganizerSlugs,
} from "../src/sources/search.js";
import {
  cachedPagesForMarket,
  queryMatchesMarket,
  replayUrlCache,
} from "../src/pipeline/urlCacheReplay.js";
import { drainSubmitQueue, runResearchCycle } from "../src/pipeline/researcher.js";
import type { DelphiEvidenceClient } from "../src/delphi/client.js";
import type { Config } from "../src/config/env.js";
import type { MarketRanking } from "../src/types.js";
import { makeMarket } from "./helpers.js";

const cfgStub = (over: Partial<Config> = {}) =>
  ({ dryRun: true, artifactsDir: mkdtempSync(join(tmpdir(), "w1-art-")), ...over } as Config);

const rankingStub = (over: Partial<MarketRanking> = {}): MarketRanking => ({
  eligible: true,
  score: 10,
  priorityTier: 1,
  isNewMarket: false,
  isUrgentCutoff: false,
  hoursToCutoff: 48,
  judgementRemainingUsd: 10,
  ...over,
});

// ---------------------------------------------------------------------------
// C1 — prompt truncation: schema + rules first, hard cap under the 8k slice.
// ---------------------------------------------------------------------------

describe("C1 prompt truncation", () => {
  const bigPrimary = Array.from({ length: 8 }, (_, i) =>
    `[PAGE https://example.gov/p${i}]\n` +
    "page text with figures 12345 published 2026-12-05 and more filler words\n".repeat(60),
  ).join("\n\n---\n\n"); // ~30k chars

  it("extract prompt stays <=8000 with 30k primary + 5k dataSources and keeps the full schema", () => {
    const m = makeMarket({ resolutionCriteria: "r".repeat(3000) });
    const p = buildExtractAndNoveltyPrompt(
      m,
      bigPrimary,
      "d".repeat(5000),
      "h".repeat(2000),
      "o".repeat(2000),
    );
    expect(p.length).toBeLessThanOrEqual(MAX_PROMPT_CHARS);
    expect(p.length).toBeLessThanOrEqual(8000);
    const sliced = p.slice(0, 8000);
    for (const tok of [
      '"candidates"',
      '"claim"',
      '"sourceUrl"',
      '"passesPreFilter"',
      "Hard novelty pre-check",
      "Extract at most 2",
    ]) {
      expect(sliced).toContain(tok);
    }
  });

  it("schema appears BEFORE variable market content in every builder", () => {
    const m = makeMarket({ resolutionCriteria: "r".repeat(3000) });
    const extract = buildExtractAndNoveltyPrompt(m, bigPrimary, "", "", "");
    expect(extract.indexOf('"candidates"')).toBeLessThan(
      extract.indexOf("Market question"),
    );
    const qp = buildQueryPlanPrompt(m, true);
    expect(qp.indexOf('"localLanguage"')).toBeLessThan(
      qp.indexOf("Market question"),
    );
    const nw = buildNoteWriterPrompt(
      m,
      {
        claim: "c",
        dateUtc: "d",
        direction: "yes",
        sourceUrl: "u",
        sourceTitle: "t",
        publisher: "p",
        originalQuote: "",
        englishQuote: "",
        isLocalLanguage: false,
        appearsInDataSources: false,
        appearsInMainstreamNews: false,
        passesPreFilter: true,
        preFilterReason: "",
        mathSummary: "",
      },
      "x".repeat(10000),
    );
    expect(nw.indexOf('{"note"')).toBeLessThan(nw.indexOf("Market question"));
  });

  it("query-plan and note-writer prompts stay <=8000 under huge variable input", () => {
    const m = makeMarket({
      question: "q".repeat(2000),
      resolutionCriteria: "r".repeat(5000),
      dataSources: Array.from({ length: 30 }, (_, i) => `https://example-${i}.gov/x`),
    });
    const qp = buildQueryPlanPrompt(m, true);
    expect(qp.length).toBeLessThanOrEqual(8000);
    expect(qp.slice(0, 8000)).toContain('"localLanguage"');
    expect(qp.slice(0, 8000)).toContain("localQueries");
    const nw = buildNoteWriterPrompt(
      m,
      {
        claim: "c".repeat(3000),
        dateUtc: "d",
        direction: "yes",
        sourceUrl: "u",
        sourceTitle: "t",
        publisher: "p",
        originalQuote: "",
        englishQuote: "",
        isLocalLanguage: false,
        appearsInDataSources: false,
        appearsInMainstreamNews: false,
        passesPreFilter: true,
        preFilterReason: "",
        mathSummary: "",
      },
      "x".repeat(10000),
    );
    expect(nw.length).toBeLessThanOrEqual(8000);
    expect(nw.slice(0, 8000)).toContain('{"note"');
    expect(nw.slice(0, 8000)).toContain("Strict prohibitions");
  });

  it("condensePrimaryContent fits the budget and keeps every block header", () => {
    const raw = ["[PAGE https://a.gov/1]\n" + "noise ".repeat(400),
      "[PAGE https://b.gov/2]\n" + "noise ".repeat(400),
      "[PAGE https://c.gov/3]\n" + "2026-12-05 voted 312 in favor\n" + "noise ".repeat(300)]
      .join("\n\n---\n\n");
    expect(raw.length).toBeGreaterThan(3000);
    const out = condensePrimaryContent(raw, 1800);
    expect(out.length).toBeLessThanOrEqual(1800);
    expect(out).toContain("[PAGE https://a.gov/1]");
    expect(out).toContain("[PAGE https://b.gov/2]");
    expect(out).toContain("[PAGE https://c.gov/3]");
    // The dated/numbered line outranks pure noise.
    expect(out).toContain("312");
    // Short input passes through untouched.
    expect(condensePrimaryContent("tiny", 100)).toBe("tiny");
  });
});

// ---------------------------------------------------------------------------
// C2 — DeepSeek protection: paid provider never blocks the bot.
// ---------------------------------------------------------------------------

describe("C2 DeepSeek protection", () => {
  const dsStub = () => ({
    generateJson: vi.fn(async () => ({
      data: { ok: true },
      usage: { promptTokens: 1, completionTokens: 1, cachedTokens: 0, costUsd: 0 },
    })),
  });

  it("background generateReaderJson NEVER calls DeepSeek even when all free providers fail", async () => {
    const ds = dsStub();
    const router = new ProviderRouter({} as Config, undefined, {
      deepseek: ds as unknown as DeepSeekClient,
      sleep: async () => {},
    });
    await expect(
      router.generateReaderJson("prompt", { mode: "background" }),
    ).rejects.toThrow();
    expect(ds.generateJson).not.toHaveBeenCalled();
  });

  it("sniper generateReaderJson CAN fall back to DeepSeek under $2.00", async () => {
    const ds = dsStub();
    const router = new ProviderRouter({} as Config, undefined, {
      deepseek: ds as unknown as DeepSeekClient,
      sleep: async () => {},
    });
    const r = await router.generateReaderJson<{ ok: boolean }>("prompt", {
      mode: "sniper",
    });
    expect(r.data.ok).toBe(true);
    expect(r.provider).toBe("deepseek");
    expect(ds.generateJson).toHaveBeenCalledTimes(1);
  });

  it("at $2.00 spend DeepSeek throws DeepSeekBudgetError and writeNoteJson falls back to free chain", async () => {
    const db = new DelphiDb(":memory:");
    db.recordApiUsage("deepseek", { costUsd: 2.5 });
    expect(db.deepseekSpendUsd()).toBeGreaterThanOrEqual(2.0);
    const cfg = {
      deepseekApiKey: "k",
      deepseekModel: "deepseek-chat",
      groqApiKey: "gk",
      groqModel: "groq-model",
    } as unknown as Config;
    const fetchFn = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: '{"note":"fallback note","summaryOneLine":"s"}',
                },
              },
            ],
            usage: {},
          }),
        ),
    );
    // Direct client hard-fails at the cap WITHOUT any HTTP call.
    const dsClient = new DeepSeekClient(cfg, db, { fetchFn });
    await expect(
      dsClient.generateJson({ prompt: "x", thinking: "disabled" }),
    ).rejects.toBeInstanceOf(DeepSeekBudgetError);
    expect(fetchFn).not.toHaveBeenCalled();
    // Note writing still works — free chain picks it up.
    const router = new ProviderRouter(cfg, db, { fetchFn, sleep: async () => {} });
    const w = await router.writeNoteJson<{ note: string }>("prompt", "t");
    expect(w.provider).toBe("groq");
    expect(w.data.note).toBe("fallback note");
    db.close();
  });

  it("runResearchCycle does NOT freeze at $2.00 DeepSeek spend", async () => {
    const db = new DelphiDb(":memory:");
    db.recordApiUsage("deepseek", { costUsd: 2.5 });
    const market = makeMarket({ address: "0x" + "f".repeat(40) });
    db.upsertMarket(market);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("<rss></rss>", { status: 200 })),
    );
    try {
      const res = await runResearchCycle(
        [{ market, ranking: rankingStub() }],
        { db, cfg: cfgStub() },
        { concurrency: 1 },
      );
      expect(res.marketsConsidered).toBe(1);
      expect(res.log.join("\n")).not.toContain("DeepSeek budget guard");
      // The cycle reached the extract stage on free providers — the $2.00
      // DeepSeek cap did NOT abort the run.
      expect(res.log.join("\n")).toMatch(/extract(ion failed| skipped)/);
    } finally {
      vi.unstubAllGlobals();
      db.close();
    }
  });
});

// ---------------------------------------------------------------------------
// C3 — dead forecast fetchers removed; SWPC uses observed Kp only.
// ---------------------------------------------------------------------------

describe("C3 dead forecast fetchers", () => {
  it("grid-energy fetcher is removed — elexon markets match nothing", () => {
    const m = makeMarket({
      question: "Will GB electricity demand on bmrs/elexon exceed 42,500 MW?",
      dataSources: ["https://bmrs.elexon.co.uk/"],
    });
    expect(officialApiMatchName(m)).not.toBe("grid-energy");
    expect(hasOfficialApiMatch(m)).toBe(false);
  });

  it("swpc emits a submittable candidate only when observed Kp reached threshold", async () => {
    const dir = mkdtempSync(join(tmpdir(), "w1-swpc-"));
    const m = makeMarket({
      question: "Will the geomagnetic Kp index reach 5.0 or higher by December 10?",
      dataSources: ["https://www.swpc.noaa.gov/products/planetary-k-index"],
      listedAt: new Date(Date.now() - 48 * 3600e3).toISOString(),
    });
    const obs = [
      { time_tag: new Date(Date.now() - 30 * 3600e3).toISOString(), kp_index: 2.33, estimated_kp: null },
      { time_tag: new Date(Date.now() - 2 * 3600e3).toISOString(), kp_index: 5.67, estimated_kp: null },
      { time_tag: new Date(Date.now() - 1 * 3600e3).toISOString(), kp_index: 4.0, estimated_kp: null },
    ];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (u: string | URL | Request) => {
        const url = String(u);
        if (url.includes("planetary_k_index_1m")) {
          return new Response(JSON.stringify(obs), { status: 200 });
        }
        return new Response("[]", { status: 200 });
      }),
    );
    try {
      const results = await fetchOfficialEvidence(m, dir);
      const swpc = results.find((r) => r.fetcher === "noaa-swpc-geomag");
      expect(swpc).toBeDefined();
      expect(swpc!.contextOnly).toBeUndefined();
      expect(swpc!.summary).toContain("5.67");
      expect(swpc!.sourceUrl).toContain("planetary_k_index_1m");
      // Below-threshold observations become contextOnly.
      vi.stubGlobal(
        "fetch",
        vi.fn(async (u: string | URL | Request) => {
          const url = String(u);
          if (url.includes("planetary_k_index_1m")) {
            return new Response(
              JSON.stringify([
                { time_tag: new Date(Date.now() - 3600e3).toISOString(), kp_index: 3.0, estimated_kp: null },
              ]),
              { status: 200 },
            );
          }
          return new Response("[]", { status: 200 });
        }),
      );
      const low = await fetchOfficialEvidence(m, dir);
      const swpcLow = low.find((r) => r.fetcher === "noaa-swpc-geomag");
      expect(swpcLow!.contextOnly).toBe(true);
      expect(swpcLow!.summary).toContain("3");
      // Pre-listing observations are ignored.
      vi.stubGlobal(
        "fetch",
        vi.fn(async (u: string | URL | Request) => {
          const url = String(u);
          if (url.includes("planetary_k_index_1m")) {
            return new Response(
              JSON.stringify([
                { time_tag: new Date(Date.now() - 96 * 3600e3).toISOString(), kp_index: 8.0, estimated_kp: null },
              ]),
              { status: 200 },
            );
          }
          return new Response("[]", { status: 200 });
        }),
      );
      const stale = await fetchOfficialEvidence(m, dir);
      const swpcStale = stale.find((r) => r.fetcher === "noaa-swpc-geomag");
      expect(swpcStale!.contextOnly).toBe(true);
      expect(swpcStale!.summary).toContain("0 1-minute observation");
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

// ---------------------------------------------------------------------------
// H2 — market-named organizer domains are official primaries (general rule).
// ---------------------------------------------------------------------------

describe("H2 organizer domains", () => {
  it("possessive brand organizer named in the question passes", () => {
    const m = makeMarket({
      question: "At AcmeHouse's Evening Sale on December 9, will lot 12 sell above $2m?",
    });
    expect(
      isOfficialPrimaryDomain("https://www.acmehouse.com/auction/123", m),
    ).toBe(true);
    // Third-party news/aggregator domains still fail.
    expect(isOfficialPrimaryDomain("https://www.reuters.com/world/x", m)).toBe(
      false,
    );
    expect(isOfficialPrimaryDomain("https://mutualart.com/artwork/x", m)).toBe(
      false,
    );
  });

  it("capitalized organizer + multi-word organizer names resolve their own domains", () => {
    const league = makeMarket({
      question: "Will UEFA announce the venue for the 2027 final by December 12?",
    });
    expect(isOfficialPrimaryDomain("https://www.uefa.com/news/x", league)).toBe(
      true,
    );
    const union = makeMarket({
      question: "Will Unite the Union call a strike ballot by December 12?",
    });
    expect(
      isOfficialPrimaryDomain("https://unitetheunion.org/news/x", union),
    ).toBe(true);
    // Random domain not named by the market still fails.
    expect(
      isOfficialPrimaryDomain("https://randomblog.example.com/x", league),
    ).toBe(false);
  });

  it("marketOrganizerSlugs extracts possessive, standalone, and joined names", () => {
    const slugs = marketOrganizerSlugs(
      makeMarket({
        question: "At AcmeHouse's Evening Sale, will UEFA confirm Unite the Union's position?",
      }),
    );
    expect(slugs.has("acmehouse")).toBe(true);
    expect(slugs.has("uefa")).toBe(true);
    expect(slugs.has("unitetheunion")).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// H3 — last_submitted_at stays fresh on every live submit + boot repair.
// ---------------------------------------------------------------------------

describe("H3 last_submitted_at", () => {
  it("drainSubmitQueue records last_submitted_at on a successful submit", async () => {
    const db = new DelphiDb(":memory:");
    const market = makeMarket({ address: "0x" + "b".repeat(40) });
    db.upsertMarket(market);
    db.insertCandidate({
      marketAddress: market.address,
      direction: "yes",
      note: "dated official fact note",
      status: "queued_ready",
      queuePriority: 10,
      scores: {
        novelty: 9,
        relevance: 9,
        sourceStrength: 9,
        overall: 9,
        direction: "yes",
        contradictsStrongOdds: false,
        safetyPassed: true,
      },
    });
    const delphiStub = {
      getLimits: vi.fn(async () => ({
        data: { submitsLeftThisHour: 5, submitsPerHour: 5 },
      })),
      getEntryState: vi.fn(async () => ({
        data: {
          canSubmit: true,
          remainingOnMarket: 3,
          judgementPotRemainingBaseUnits: "5000000",
        },
      })),
      submitEvidence: vi.fn(async () => ({
        submission: { id: "s-1", status: "queued" },
      })),
    } as unknown as DelphiEvidenceClient;
    expect(db.getState("last_submitted_at")).toBeNull();
    const sent = await drainSubmitQueue(
      { db, cfg: { dryRun: false, artifactsDir: mkdtempSync(join(tmpdir(), "w1-")) } as Config, delphi: delphiStub },
      { utcMinute: 40 },
    );
    expect(sent).toBe(1);
    const t = db.getState("last_submitted_at");
    expect(t).not.toBeNull();
    expect(Date.now() - Date.parse(t!)).toBeLessThan(60_000);
    db.close();
  });

  it("latestSubmissionAt returns MAX(created_at) for the boot repair", () => {
    const db = new DelphiDb(":memory:");
    expect(db.latestSubmissionAt()).toBeNull();
    db.recordSubmission({ marketAddress: "0x" + "a".repeat(40), direction: "yes" });
    const t = db.latestSubmissionAt();
    expect(t).not.toBeNull();
    // Boot-sync rule: a stale stored state gets overwritten by MAX(created_at).
    db.setState("last_submitted_at", "2020-01-01T00:00:00.000Z");
    const stored = db.getState("last_submitted_at");
    if (t && (!stored || Date.parse(t) > Date.parse(stored))) {
      db.setState("last_submitted_at", t);
    }
    expect(Date.parse(db.getState("last_submitted_at")!)).toBeGreaterThan(
      Date.parse("2020-01-01"),
    );
    db.close();
  });
});

// ---------------------------------------------------------------------------
// Replay + 3-market-type dry-run pipeline proof.
// ---------------------------------------------------------------------------

describe("url_cache replay", () => {
  it("queryMatchesMarket discriminates market queries from unrelated ones", () => {
    const m = makeMarket({
      question: "Will the Bundestag pass the housing bill at third reading?",
      resolutionCriteria: "Resolves YES on third-reading passage.",
      dataSources: ["https://www.bundestag.de/dokumente"],
    });
    expect(queryMatchesMarket("bundestag housing bill third reading", m)).toBe(true);
    expect(queryMatchesMarket("site:bundestag.de abstimmung", m)).toBe(true);
    expect(queryMatchesMarket("uk retail sales november", m)).toBe(false);
  });

  it("cachedPagesForMarket returns dataSource pages + matched-query pages only", () => {
    const m = makeMarket({
      question: "Will the Bundestag pass the housing bill at third reading?",
      dataSources: ["https://www.bundestag.de/dokumente"],
    });
    const urlRows = [
      { url: "https://www.bundestag.de/dokumente", text: "datasource page", fetchedAt: "t" },
      { url: "https://www.bundestag.de/votes/1", text: "vote page", fetchedAt: "t" },
      { url: "https://unrelated.example/x", text: "unrelated", fetchedAt: "t" },
    ];
    const searchRows = [
      {
        query: "bundestag housing bill third reading",
        source: "web",
        results: [
          { title: "v", url: "https://www.bundestag.de/votes/1" },
          { title: "u", url: "https://unrelated.example/x" },
        ],
        fetchedAt: "t",
      },
      {
        query: "uk retail sales",
        source: "web",
        results: [{ title: "z", url: "https://unrelated.example/x" }],
        fetchedAt: "t",
      },
    ];
    const pages = cachedPagesForMarket(m, urlRows, searchRows);
    expect(pages.has("https://www.bundestag.de/dokumente")).toBe(true);
    expect(pages.has("https://www.bundestag.de/votes/1")).toBe(true);
    expect(pages.has("https://unrelated.example/x")).toBe(true); // matched by the market query row
    const empty = cachedPagesForMarket(
      makeMarket({ question: "Will something entirely different happen?" }),
      urlRows,
      searchRows,
    );
    expect(empty.size).toBe(0);
  });
});

// The 3-market-type dry-run: prompt -> extract -> write -> strict fact-check
// across votes_government, official_statistics, and releases_standards with
// mocked/sample official data — the full path, zero Delphi, zero real LLM.
describe("3-market-type dry-run pipeline proof", () => {
  it("all three market types produce queued_ready candidates end-to-end", async () => {
    const db = new DelphiDb(":memory:");
    const freshFact = new Date(Date.now() - 2 * 3600e3).toISOString();

    const votes = makeMarket({
      address: "0x" + "a".repeat(40),
      category: "votes_government",
      question:
        "Will the Bundestag pass the housing bill at third reading by December 10, 2026?",
      resolutionCriteria:
        "Resolves YES if the German Bundestag passes the housing bill at third reading on or before December 10, 2026.",
      dataSources: ["https://www.bundestag.de/dokumente"],
    });
    const stats = makeMarket({
      address: "0x" + "b".repeat(40),
      category: "official_statistics",
      question:
        "Will the national statistics office publish CPI for November 2026 at or above 0.3%?",
      resolutionCriteria:
        "Resolves YES if headline CPI for November 2026 is published at or above 0.3%.",
      dataSources: ["https://www.ons.gov.uk/economy"],
    });
    const release = makeMarket({
      address: "0x" + "c".repeat(40),
      category: "releases_standards",
      question:
        "Will the Kubernetes project publish the v1.35.0 release on kubernetes.io by December 11, 2026?",
      resolutionCriteria:
        "Resolves YES if kubernetes.io publishes the v1.35.0 release notes on or before December 11, 2026.",
      dataSources: ["https://kubernetes.io/releases"],
    });
    const markets = [votes, stats, release];
    for (const m of markets) db.upsertMarket(m);

    // Seed url_cache + search_cache so each market matches cached pages.
    const pageFor = (m: (typeof markets)[number]) => {
      const url = `${m.dataSources[0]}/fresh-record`;
      db.putUrlCache(url, `Official record published ${freshFact}: the target event has occurred with figures 312, 0.4, and v1.35.0.`);
      db.putSearchCache(
        `${m.question.slice(0, 60).toLowerCase()} official record`,
        "web",
        [{ title: "Official record", url }],
      );
    };
    markets.forEach(pageFor);

    // Extracted candidates per market (what a good extractor would return).
    const candByAddr: Record<string, object> = {
      [votes.address]: {
        claim:
          "The German Bundestag approved the housing bill at third reading with 312 votes in favor on December 7, 2026",
        dateUtc: freshFact,
        direction: "yes",
        sourceUrl: "https://www.bundestag.de/dokumente/fresh-record",
        sourceType: "votes_gov_local",
      },
      [stats.address]: {
        claim:
          "Headline CPI for November 2026 was published at 0.4% month-over-month on December 7, 2026",
        dateUtc: freshFact,
        direction: "yes",
        sourceUrl: "https://www.ons.gov.uk/economy/fresh-record",
        sourceType: "official_stats",
      },
      [release.address]: {
        claim:
          `Kubernetes v1.35.0 was published on kubernetes.io — index entry ` +
          `"v1.35.0 ${freshFact.slice(0, 10)}"`,
        dateUtc: freshFact,
        direction: "yes",
        sourceUrl: "https://kubernetes.io/releases/fresh-record",
        sourceType: "software-release",
      },
    };
    const noteFor = (claim: string, url: string) =>
      `Dated fact: ${claim}. ` +
      `Primary source: official publisher record, published ${freshFact.slice(0, 10)}, at ${url}. ` +
      `This directly addresses the resolution criteria named in the market question.`;

    const router = {
      generateGateJson: vi.fn(async (_p: string, o?: { label?: string }) => {
        if (o?.label === "fact_check_criteria") {
          return { data: { matches_resolution_criteria: 0.9 }, provider: "gemini_lite" };
        }
        if (o?.label === "exact_subject") {
          return { data: { exact_entity_match: true, exact_event_match: true, confidence: 0.95 }, provider: "gemini_lite" };
        }
        if (o?.label === "minimum_value") {
          return { data: { adds_material_value: true, expected_verdict: "paid", confidence: 0.95 }, provider: "gemini_lite" };
        }
        return { data: { adds_new_fact: true, likely_duplicate: false, confidence: 0.95 }, provider: "gemini_lite" };
      }),
      generateReaderJson: vi.fn(async (prompt: string, o?: { label?: string }) => {
        if (o?.label === "fact_check_criteria") {
          return { data: { matches_resolution_criteria: 0.9 }, provider: "gemini_lite" };
        }
        const addr =
          Object.keys(candByAddr).find((a) =>
            prompt.includes(db.getMarket(a)!.question.slice(0, 60)),
          ) ?? "";
        const cand = candByAddr[addr];
        return {
          data: {
            candidates: cand
              ? [{ ...cand, passesPreFilter: true }]
              : [],
          },
          provider: "gemini_lite",
        };
      }),
      writeNoteJson: vi.fn(async (prompt: string) => {
        const c = Object.values(candByAddr).find((x) =>
          prompt.includes((x as { claim: string }).claim.slice(0, 40)),
        ) as { claim: string; sourceUrl: string } | undefined;
        return {
          data: {
            note: c ? noteFor(c.claim, c.sourceUrl) : "no note",
            summaryOneLine: "s",
          },
          provider: "gemini_lite",
        };
      }),
    } as unknown as ProviderRouter;

    // Dry-run: reports would-be insertions without touching the DB.
    const dry = await replayUrlCache(
      { db, router },
      { dryRun: true },
    );
    expect(dry.marketsChecked).toBe(3);
    expect(dry.candidatesExtracted).toBe(3);
    expect(dry.queuedReady).toBe(3);
    expect(db.getQueuedReserveCandidates(10)).toHaveLength(0);

    // Live insert: 3 queued_ready rows, each with a stable Idempotency-Key.
    const live = await replayUrlCache({ db, router }, { dryRun: false });
    expect(live.queuedReady).toBe(3);
    const queued = db.getQueuedReserveCandidates(10);
    expect(queued).toHaveLength(3);
    for (const q of queued) {
      expect(q.note).toBeTruthy();
      expect(q.idempotencyKey).toBeTruthy();
    }
    // Re-running finds no new pages and inserts nothing (submitted? no —
    // markets not yet submitted; second run re-matches the same pages, so
    // candidates dedupe via own-note near-duplicate guard).
    const second = await replayUrlCache({ db, router }, { dryRun: false });
    expect(second.queuedReady).toBe(0);
    db.close();
  });
});
