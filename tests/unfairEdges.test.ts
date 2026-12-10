/**
 * 7 Unfair Edges — deterministic unit coverage (zero network):
 *  1. Zero-second new-market blitz (predicate + queue priority upgrade)
 *  2. Serper /news breaking lane + 60s official RSS/Atom watcher
 *  3. Official PDF deep-reader (extraction + link lock)
 *  4. Cross-source threshold-gap math in the note writer prompt
 *  5. Live pot-drop / odds-shock radar
 *  6. Final-3h settlement-pot sniper
 *  7. Smart 4+1 hourly slot allocation
 */
import { describe, expect, it, vi } from "vitest";
import type { Config } from "../src/config/env.js";
import type { DelphiEvidenceClient } from "../src/delphi/client.js";
import { DelphiDb } from "../src/db/sqlite.js";
import {
  isBrandNewFullPotMarket,
  upsertWorkItem,
  type QueueableWorkItem,
} from "../src/scheduler.js";
import {
  searchBreakingNews,
  serperNewsSearch,
  SERPER_NEWS_CATEGORIES,
} from "../src/sources/search.js";
import {
  activeOfficialRssFeedsForMarkets,
  OFFICIAL_RSS_FEEDS,
  parseFeedItems,
  pollOfficialRssFeeds,
} from "../src/pipeline/sourceWatcher.js";
import {
  extractPdfTextFromBuffer,
  isPdfUrl,
  MAX_PDF_BYTES,
} from "../src/sources/pdfExtract.js";
import { fetchPageContent } from "../src/sources/playwrightFetch.js";
import { buildNoteWriterPrompt } from "../src/config/prompts.js";
import {
  detectPotDropOrOddsShock,
  fetchAndStoreMarkets,
} from "../src/delphi/markets.js";
import {
  isFinal3hSettlementSniper,
  RESERVE_RELEASE_MINUTE_UTC,
  scoreMarketForRanking,
} from "../src/config/scoring.js";
import {
  deadMarketBlockReason,
  drainSubmitQueue,
  isTier1AlphaCandidate,
} from "../src/pipeline/researcher.js";
import type {
  CompetitionMarket,
  EvidenceCandidate,
  ScoreCandidate,
} from "../src/types.js";
import { makeMarket } from "./helpers.js";

const cfg = {
  dryRun: true,
  artifactsDir: "./artifacts",
  dataDir: "./data",
  competitionSiteUrl: "https://competition.example",
  serperApiKey: "test-serper-key",
} as Config;

const score = (): ScoreCandidate => ({
  novelty: 8,
  relevance: 8,
  sourceStrength: 8,
  overall: 8,
  direction: "yes",
  contradictsStrongOdds: false,
  safetyPassed: true,
});

const candidate: EvidenceCandidate = {
  claim: "Official tally stands at 412 of 500 needed",
  dateUtc: "2026-12-08",
  direction: "yes",
  sourceUrl: "https://parlament.example/vote/1",
  sourceTitle: "Official tally",
  publisher: "Parliament",
  originalQuote: "",
  englishQuote: "",
  isLocalLanguage: false,
  appearsInDataSources: false,
  appearsInMainstreamNews: false,
  passesPreFilter: true,
  preFilterReason: "",
  mathSummary: "412/500, gap 88",
};

// ---------------------------------------------------------------------------
// Edge 1 — zero-second new-market blitz
// ---------------------------------------------------------------------------
describe("Edge 1: isBrandNewFullPotMarket + queue priority upgrade", () => {
  it("flags a fresh untouched $20 market; rejects spent/closed/dead", () => {
    const fresh = makeMarket({
      listedAt: new Date(Date.now() - 5 * 60e3).toISOString(),
    });
    expect(isBrandNewFullPotMarket(fresh)).toBe(true);
    expect(
      isBrandNewFullPotMarket(
        makeMarket({
          listedAt: fresh.listedAt,
          potsRemaining: { judgement: "19000000", settlement: "30000000" },
        }),
      ),
    ).toBe(false); // competitors already took judgement dollars
    expect(
      isBrandNewFullPotMarket(makeMarket({ status: "closed" })),
    ).toBe(false);
    expect(
      isBrandNewFullPotMarket(makeMarket({ evidenceOpen: false })),
    ).toBe(false);
    expect(
      isBrandNewFullPotMarket(
        makeMarket({
          pots: { judgement: "5000000", settlement: "5000000" },
          potsRemaining: { judgement: "5000000", settlement: "5000000" },
        }),
      ),
    ).toBe(false); // $5 pot, not $20
  });

  it("upgrades a lower-priority queued market in place and re-sorts", () => {
    const a = makeMarket();
    const b = makeMarket({ address: "0x" + "b".repeat(40) });
    const queue: QueueableWorkItem[] = [
      { market: a, priority: 10, reason: "periodic" },
      { market: b, priority: 10, reason: "periodic" },
    ];
    // Breaking blitz on market b: upgrades it to the head of the queue.
    expect(
      upsertWorkItem(queue, {
        market: b,
        priority: 200,
        reason: "new_market_blitz",
        triggerKind: "new_market_blitz",
      }),
    ).toBe("upgraded");
    expect(queue).toHaveLength(2); // upgraded in place — no dup row
    expect(queue[0]!.market.address).toBe(b.address);
    expect(queue[0]!.priority).toBe(200);
    expect(queue[0]!.triggerKind).toBe("new_market_blitz");
    // An equal/lower re-trigger keeps the existing entry untouched.
    expect(
      upsertWorkItem(queue, {
        market: b,
        priority: 160,
        reason: "pot_shock",
      }),
    ).toBe("kept");
    // A new market address enqueues and sorts by priority.
    const c = makeMarket({ address: "0x" + "c".repeat(40) });
    expect(
      upsertWorkItem(queue, {
        market: c,
        priority: 150,
        reason: "rss_trigger",
        triggerKind: "rss_trigger",
      }),
    ).toBe("enqueued");
    expect(queue[1]!.market.address).toBe(c.address);
  });

  it("clears the no-new-evidence marker so the blitz never waits", () => {
    const db = new DelphiDb(":memory:");
    const m = makeMarket();
    db.upsertMarket(m);
    db.markMarketNoNewEvidence(m.address);
    expect(db.lastNoNewAt(m.address)).not.toBeNull();
    db.clearMarketNoNewEvidence(m.address);
    expect(db.lastNoNewAt(m.address)).toBeNull();
    db.close();
  });
});

// ---------------------------------------------------------------------------
// Edge 2A — Serper /news breaking-speed endpoint
// ---------------------------------------------------------------------------
describe("Edge 2A: serperNewsSearch + searchBreakingNews", () => {
  it("posts to google.serper.dev/news with X-API-KEY and qdr window", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const fetchFn = (async (u: string, init?: RequestInit) => {
      calls.push({ url: u, init: init ?? {} });
      return new Response(
        JSON.stringify({
          news: [
            {
              title: "Bundestag passes bill",
              link: "https://example.de/a",
              snippet: "s",
              date: "2026-12-08",
              source: "Der Spiegel",
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as unknown as typeof fetch;
    const res = await serperNewsSearch("bundestag vote", "k-123", {
      tbs: "qdr:h",
      fetchFn,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://google.serper.dev/news");
    expect(
      (calls[0]!.init.headers as Record<string, string>)["X-API-KEY"],
    ).toBe("k-123");
    const body = JSON.parse(String(calls[0]!.init.body)) as {
      q: string;
      num: number;
      tbs: string;
    };
    expect(body).toMatchObject({ q: "bundestag vote", num: 6, tbs: "qdr:h" });
    expect(res).toHaveLength(1);
    expect(res[0]).toMatchObject({
      title: "Bundestag passes bill",
      url: "https://example.de/a",
      source: "serper_news",
      publishedDate: "2026-12-08",
    });
  });

  it("reserves serper quota atomically and caches under serper_news for 5min", async () => {
    const db = new DelphiDb(":memory:");
    let fetchCount = 0;
    const fetchFn = (async () => {
      fetchCount += 1;
      return new Response(
        JSON.stringify({
          news: [
            {
              title: "T",
              link: "https://example.de/b",
              snippet: "s",
              date: "2026-12-08",
              source: "AP",
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as unknown as typeof fetch;
    const q = "official vote tally";
    const r1 = await searchBreakingNews(q, db, cfg, { fetchFn });
    expect(r1).toHaveLength(1);
    expect(r1[0]!.source).toBe("serper_news");
    const usage = (
      db as unknown as { db: import("better-sqlite3").Database }
    ).db
      .prepare("SELECT service, meta FROM api_usage")
      .all() as { service: string; meta: string | null }[];
    expect(
      usage.some(
        (u) => u.service === "serper" && (u.meta ?? "").startsWith("news:"),
      ),
    ).toBe(true);
    // Second identical call -> 5-min cache hit, no new credit spent.
    const r2 = await searchBreakingNews(q, db, cfg, { fetchFn });
    expect(r2).toHaveLength(1);
    expect(fetchCount).toBe(1);
    // No API key -> never reserves quota.
    expect(
      await searchBreakingNews(
        q,
        db,
        { ...cfg, serperApiKey: undefined } as Config,
        { fetchFn },
      ),
    ).toEqual([]);
    db.close();
  });

  it("exposes the breaking-news fast categories", () => {
    for (const c of [
      "votes_government",
      "cities_local",
      "local_language",
      "niche_communities",
    ]) {
      expect(SERPER_NEWS_CATEGORIES.has(c)).toBe(true);
    }
    expect(SERPER_NEWS_CATEGORIES.has("sports")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Edge 2B — 60s official RSS/Atom watcher
// ---------------------------------------------------------------------------
describe("Edge 2B: official RSS/Atom watcher", () => {
  it("parses RSS 2.0 items, Atom entries, and RDF items", () => {
    const rss = `<?xml version="1.0"?>
<rss version="2.0"><channel>
  <item>
    <title><![CDATA[Drucksache 21/1234: Pflegeneuordnungsgesetz]]></title>
    <link>https://www.bundestag.de/drs/1</link>
    <pubDate>Mon, 08 Dec 2026 10:00:00 GMT</pubDate>
    <guid>bt-1</guid>
    <description>First reading &amp; committee referral</description>
  </item>
</channel></rss>`;
    const items = parseFeedItems(rss);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      title: "Drucksache 21/1234: Pflegeneuordnungsgesetz",
      link: "https://www.bundestag.de/drs/1",
      pubDate: "Mon, 08 Dec 2026 10:00:00 GMT",
      guid: "bt-1",
    });
    expect(items[0]!.summary).toContain("First reading & committee");

    const atom = `<?xml version="1.0"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <entry>
    <title>New UK government release</title>
    <link href="https://www.gov.uk/news/1" rel="alternate"/>
    <updated>2026-12-08T10:00:00Z</updated>
    <id>urn:govuk:1</id>
    <summary>release summary</summary>
  </entry>
</feed>`;
    const entries = parseFeedItems(atom);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      title: "New UK government release",
      link: "https://www.gov.uk/news/1",
      pubDate: "2026-12-08T10:00:00Z",
    });

    const rdf = `<?xml version="1.0"?>
<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:dc="http://purl.org/dc/elements/1.1/">
  <item rdf:about="https://www.bankofcanada.ca/pr/1">
    <title>Policy rate unchanged</title>
    <link>https://www.bankofcanada.ca/pr/1</link>
    <dc:date>2026-12-08T10:00:00Z</dc:date>
  </item>
</rdf:RDF>`;
    const rdfItems = parseFeedItems(rdf);
    expect(rdfItems).toHaveLength(1);
    expect(rdfItems[0]!.link).toBe("https://www.bankofcanada.ca/pr/1");
    expect(rdfItems[0]!.pubDate).toBe("2026-12-08T10:00:00Z");
  });

  it("activates only feeds with a matching open market", () => {
    const bundestag = makeMarket({
      dataSources: ["https://www.bundestag.de/drs/1"],
      question: "Will the Bundestag pass the bill?",
    });
    const active = activeOfficialRssFeedsForMarkets([bundestag]);
    expect(active.map((a) => a.feed.id).sort()).toEqual([
      "bundestag_aktuell",
      "bundestag_hib",
    ]);
    expect(active.every((a) => a.markets.length === 1)).toBe(true);
    // Closed markets never keep a feed alive.
    expect(
      activeOfficialRssFeedsForMarkets([
        makeMarket({ status: "closed", dataSources: bundestag.dataSources }),
      ]),
    ).toEqual([]);
    expect(activeOfficialRssFeedsForMarkets([makeMarket()])).toEqual([]);
  });

  it("seeds silently, fires on a brand-new item, dedupes repeats", async () => {
    const db = new DelphiDb(":memory:");
    const m = makeMarket({
      dataSources: ["https://www.bundestag.de/drs/1"],
      question: "Will the Bundestag pass the bill?",
    });
    const seedXml = `<?xml version="1.0"?><rss><channel>
      <item><title>Old agenda</title><link>https://bundestag.de/old</link></item>
    </channel></rss>`;
    const newItemXml = seedXml.replace(
      "</channel>",
      `<item><title>New Bundestag bill vote scheduled</title>
         <link>https://bundestag.de/new</link>
         <pubDate>Mon, 08 Dec 2026 11:00:00 GMT</pubDate>
       </item></channel>`,
    );
    let hibXml = seedXml;
    let fetchCount = 0;
    const fetchFn = (async (u: string) => {
      fetchCount += 1;
      const xml = u.includes("hib.rss") ? hibXml : seedXml;
      return new Response(xml, { status: 200 });
    }) as unknown as typeof fetch;

    // Poll 1: silent seed — 0 triggers, seed flag written.
    const r1 = await pollOfficialRssFeeds(db, [m], { fetchFn });
    expect(r1.triggers).toEqual([]);
    expect(db.getState("rss_seeded_bundestag_hib")).toBe("1");
    expect(r1.activeFeedCount).toBe(2); // hib + aktuell share bundestag.de

    // Poll 2: brand-new item on hib -> exactly one trigger for the market.
    hibXml = newItemXml;
    const r2 = await pollOfficialRssFeeds(db, [m], { fetchFn });
    expect(r2.triggers).toHaveLength(1);
    expect(r2.triggers[0]).toMatchObject({
      feedId: "bundestag_hib",
      marketAddress: m.address,
      url: "https://bundestag.de/new",
      title: "New Bundestag bill vote scheduled",
    });

    // Poll 3: unchanged feed -> seen items emit nothing.
    const r3 = await pollOfficialRssFeeds(db, [m], { fetchFn });
    expect(r3.triggers).toEqual([]);

    // No matching open market -> feeds stay inactive, zero fetches.
    fetchCount = 0;
    const r4 = await pollOfficialRssFeeds(
      db,
      [makeMarket({ question: "Will the sports team win?" })],
      { fetchFn },
    );
    expect(r4.activeFeedCount).toBe(0);
    expect(fetchCount).toBe(0);
    db.close();
  });

  it("ships all 15 live-verified official feeds", () => {
    expect(OFFICIAL_RSS_FEEDS).toHaveLength(15);
    expect(OFFICIAL_RSS_FEEDS.every((f) => f.url.startsWith("https://"))).toBe(
      true,
    );
  });
});

// ---------------------------------------------------------------------------
// Edge 3 — official PDF deep-reader
// ---------------------------------------------------------------------------
describe("Edge 3: PDF deep-reader", () => {
  const pdfBuf = Buffer.from("%PDF-1.4 fake pdf bytes");

  it("isPdfUrl matches .pdf with query/fragment variants", () => {
    expect(isPdfUrl("https://court.gov/order.pdf")).toBe(true);
    expect(isPdfUrl("https://court.gov/order.PDF?v=2")).toBe(true);
    expect(isPdfUrl("https://court.gov/order.pdf#page=3")).toBe(true);
    expect(isPdfUrl("https://court.gov/order.html")).toBe(false);
  });

  it("extracts text via the injected extractor on a real %PDF- buffer", async () => {
    const text = await extractPdfTextFromBuffer(pdfBuf, {
      extractPdfFn: async () => "  COURT   ORDER 123   signed  ",
    });
    expect(text).toBe("COURT ORDER 123 signed");
  });

  it("rejects empty/oversize/non-PDF buffers and extractor failures", async () => {
    expect(await extractPdfTextFromBuffer(Buffer.alloc(0))).toBe("");
    const tooBig = Buffer.alloc(MAX_PDF_BYTES + 1, 0x20);
    tooBig.write("%PDF-", 0);
    expect(await extractPdfTextFromBuffer(tooBig)).toBe("");
    expect(
      await extractPdfTextFromBuffer(Buffer.from("<html>not pdf</html>")),
    ).toBe("");
    expect(
      await extractPdfTextFromBuffer(pdfBuf, {
        extractPdfFn: async () => {
          throw new Error("extractor gone");
        },
      }),
    ).toBe("");
  });

  it("fetchPageContent extracts PDF text instead of raw binary or Chromium", async () => {
    const fetchFn = (async () =>
      new Response(pdfBuf, {
        status: 200,
        headers: {
          "content-type": "application/pdf",
          "last-modified": "Mon, 08 Dec 2026 10:00:00 GMT",
        },
      })) as unknown as typeof fetch;
    const page = await fetchPageContent("https://court.gov/order.pdf", {
      fetchFn,
      extractPdfFn: async () => "ORDER 123: injunction granted",
    });
    expect(page.rendered).toBe("http"); // never Chromium
    expect(page.contentType).toBe("application/pdf");
    expect(page.text).toContain("ORDER 123: injunction granted");
    // Link lock — the direct .pdf URL stays attached for source_supports_fact.
    expect(page.url).toBe("https://court.gov/order.pdf");
    expect(page.finalUrl).toBe("https://court.gov/order.pdf");
  });

  it("returns empty text for >15MB PDFs via Content-Length, no fetch body", async () => {
    let bodyRead = false;
    const fetchFn = (async () => {
      const res = new Response("%PDF-1.4", {
        status: 200,
        headers: {
          "content-type": "application/pdf",
          "content-length": String(MAX_PDF_BYTES + 1),
        },
      });
      return res;
    }) as unknown as typeof fetch;
    const page = await fetchPageContent("https://court.gov/big.pdf", {
      fetchFn,
      extractPdfFn: async () => {
        bodyRead = true;
        return "should not run";
      },
    });
    expect(page.text).toBe("");
    expect(bodyRead).toBe(false); // extractor never ran
  });
});

// ---------------------------------------------------------------------------
// Edge 4 — cross-source threshold-gap math in the writer prompt
// ---------------------------------------------------------------------------
describe("Edge 4: note writer threshold-gap math", () => {
  it("requires first-2-sentence gap math and forbids bare numbers", () => {
    const prompt = buildNoteWriterPrompt(
      makeMarket({ question: "Will the article count exceed 1,000,000?" }),
      candidate,
      "",
    );
    expect(prompt).toContain("THRESHOLD-GAP MATH");
    expect(prompt).toContain("FIRST 2 SENTENCES");
    expect(prompt).toContain("threshold-gap math");
    expect(prompt).toContain("bare single number");
    // Strike-prevention rules stay intact.
    expect(prompt).toContain("NEVER address the judge");
    expect(prompt).toContain("NEWLY PUBLISHED primary fact");
  });
});

// ---------------------------------------------------------------------------
// Edge 5 — live pot-drop / odds-shock radar
// ---------------------------------------------------------------------------
describe("Edge 5: pot-drop / odds-shock radar", () => {
  it("detectPotDropOrOddsShock fires on >=5pt odds and on pot drain only", () => {
    const prev = { oddsYes: 0.5, potRemainingJudgement: "20000000" };
    // 4-point jitter + unchanged pot -> nothing.
    expect(
      detectPotDropOrOddsShock(prev, makeMarket({ odds: { yes: 0.54, no: 0.46 } })),
    ).toBeNull();
    // 5-point swing -> odds shock.
    const oddsShock = detectPotDropOrOddsShock(
      prev,
      makeMarket({ odds: { yes: 0.55, no: 0.45 } }),
    );
    expect(oddsShock).not.toBeNull();
    expect(oddsShock!.oddsShock).toBe(true);
    expect(oddsShock!.potDrop).toBe(false);
    expect(oddsShock!.reason).toContain("odds");
    // Pot drain -> pot drop.
    const potShock = detectPotDropOrOddsShock(prev, {
      ...makeMarket(),
      potsRemaining: { judgement: "15000000", settlement: "30000000" },
    });
    expect(potShock).not.toBeNull();
    expect(potShock!.potDrop).toBe(true);
    expect(potShock!.potDropUsd).toBeCloseTo(5, 1);
    // Closed/dead markets never shock.
    expect(
      detectPotDropOrOddsShock(prev, makeMarket({ status: "closed" })),
    ).toBeNull();
    // First-ever sighting (no prev) never shocks.
    expect(
      detectPotDropOrOddsShock(
        { oddsYes: null, potRemainingJudgement: null },
        makeMarket({ odds: { yes: 0.9, no: 0.1 } }),
      ),
    ).toBeNull();
  });

  it("fetchAndStoreMarkets returns shockedMarkets on a second poll", async () => {
    const db = new DelphiDb(":memory:");
    const base = makeMarket();
    const moved = {
      ...base,
      odds: { yes: 0.58, no: 0.42 },
      potsRemaining: { judgement: "15000000", settlement: "30000000" },
    };
    let payload = [base];
    const fetchFn = (async () =>
      new Response(JSON.stringify(payload), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as unknown as typeof fetch;
    const r1 = await fetchAndStoreMarkets(db, cfg, { fetchFn });
    expect(r1.shockedMarkets).toEqual([]); // first sighting — inserted, no shock
    payload = [moved] as CompetitionMarket[];
    const r2 = await fetchAndStoreMarkets(db, cfg, { fetchFn });
    expect(r2.shockedMarkets).toHaveLength(1);
    const shock = r2.shockedMarkets[0]!;
    expect(shock.market.address).toBe(base.address);
    expect(shock.oddsShock).toBe(true);
    expect(shock.potDrop).toBe(true);
    expect(shock.oddsDelta).toBeCloseTo(0.08, 5);
    expect(shock.reason).toContain("odds");
    expect(shock.reason).toContain("pot dropped");
    db.close();
  });
});

// ---------------------------------------------------------------------------
// Edge 6 — final-3h settlement-pot sniper
// ---------------------------------------------------------------------------
describe("Edge 6: final-3h settlement-pot sniper", () => {
  const sniperMarket = (over: Partial<CompetitionMarket> = {}) =>
    makeMarket({
      evidenceCutoffAt: new Date(Date.now() + 2 * 3600e3).toISOString(),
      odds: { yes: 0.5, no: 0.5 },
      pots: { judgement: "20000000", settlement: "30000000" },
      potsRemaining: { judgement: "0", settlement: "30000000" },
      ...over,
    });

  it("flags contested final-3h markets with an intact settlement pot", () => {
    const ctx = { nowMs: Date.now(), existingSubmissionsOnMarket: 0 };
    expect(isFinal3hSettlementSniper(sniperMarket(), ctx)).toBe(true);
    // Not contested.
    expect(
      isFinal3hSettlementSniper(
        sniperMarket({ odds: { yes: 0.9, no: 0.1 } }),
        ctx,
      ),
    ).toBe(false);
    // >3h out.
    expect(
      isFinal3hSettlementSniper(
        sniperMarket({
          evidenceCutoffAt: new Date(Date.now() + 5 * 3600e3).toISOString(),
        }),
        ctx,
      ),
    ).toBe(false);
    // Already 3 submissions.
    expect(
      isFinal3hSettlementSniper(sniperMarket(), {
        nowMs: Date.now(),
        existingSubmissionsOnMarket: 3,
      }),
    ).toBe(false);
    // Settlement pot drained too.
    expect(
      isFinal3hSettlementSniper(
        sniperMarket({
          potsRemaining: { judgement: "0", settlement: "0" },
        }),
        ctx,
      ),
    ).toBe(false);
  });

  it("stays eligible + Tier-1 on a $0 judgement pot and outranks normal markets", () => {
    const m = sniperMarket();
    const ctx = {
      nowMs: Date.now(),
      isNewMarket: false,
      hasOfficialApi: false,
      existingAcceptedOnMarket: 0,
      remainingSlotsOnMarket: 3,
      existingSubmissionsOnMarket: 0,
    };
    const r = scoreMarketForRanking(m, ctx);
    expect(r.eligible).toBe(true); // drained judgement pot overridden
    expect(r.priorityTier).toBe(1);
    expect(r.isSettlementSniper).toBe(true);
    // Normal full-pot market far from cutoff scores lower than the +350k lane.
    const normal = scoreMarketForRanking(makeMarket(), ctx);
    expect(r.score).toBeGreaterThan(normal.score);
  });

  it("deadMarketBlockReason lets the sniper through but keeps rejecting others", () => {
    expect(deadMarketBlockReason(sniperMarket())).toBeNull();
    // Non-contested drained market still dies.
    expect(
      deadMarketBlockReason(sniperMarket({ odds: { yes: 0.9, no: 0.1 } })),
    ).toBe("pot_empty");
    // Drained market >3h out still dies.
    expect(
      deadMarketBlockReason(
        sniperMarket({
          evidenceCutoffAt: new Date(Date.now() + 5 * 3600e3).toISOString(),
        }),
      ),
    ).toBe("pot_empty");
    // Past cutoff is still dead even contested.
    expect(
      deadMarketBlockReason(
        sniperMarket({
          evidenceCutoffAt: new Date(Date.now() - 60e3).toISOString(),
        }),
      ),
    ).not.toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Edge 7 — smart 4+1 hourly slot allocation
// ---------------------------------------------------------------------------
describe("Edge 7: 2+3 hourly slot allocation (strict Tier-1 reserve)", () => {
  const liveCfg = { ...cfg, dryRun: false } as Config;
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
      listedAt: new Date(Date.now() - 72 * 3600e3).toISOString(),
      evidenceCutoffAt: new Date(Date.now() + 24 * 3600e3).toISOString(),
      ...over.market,
    });
    db.upsertMarket(m);
    db.insertCandidate({
      marketAddress: m.address,
      direction: "yes",
      note: "n",
      claim: "c",
      status: "queued_ready",
      scores: score(),
      queuePriority: 10,
      queueFlag: over.queueFlag,
      sourceUrl: over.sourceUrl,
    });
    return m;
  };

  it("slots 1-2 fire for a normal note; slots 3-5 NEVER release to it", async () => {
    // Slots 1-2 (left=4,5 > reserve 3) fire immediately for a NORMAL note.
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

    // Slots 3-5 (left<=3): normal note held — at :47 AND late-release
    // minutes :48/:54/:59 the reserve stays locked for Tier-1 Alpha.
    for (const [left, minute] of [
      [3, 10],
      [2, 47],
      [1, RESERVE_RELEASE_MINUTE_UTC],
      [1, 54],
      [1, 59],
    ] as const) {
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
  });

  it("RESERVE_RELEASE_MINUTE_UTC is :48", () => {
    expect(RESERVE_RELEASE_MINUTE_UTC).toBe(48);
  });

  it("all four Tier-1 Alpha lanes may take slot 5 at :10", async () => {
    // Lane 1: fresh <2h market with pot left — even a partially-spent pot.
    let db = new DelphiDb(":memory:");
    seedQueued(db, {
      market: {
        listedAt: new Date(Date.now() - 90 * 60e3).toISOString(),
        potsRemaining: { judgement: "5000000", settlement: "30000000" },
      },
    });
    let d = delphi(1);
    expect(
      await drainSubmitQueue({ db, cfg: liveCfg, delphi: d }, { utcMinute: 10 }),
    ).toBe(1);
    db.close();

    // Lane 2: rss / pot_shock / sniper trigger flag on an OLD market.
    for (const flag of ["rss", "pot_shock", "sniper"]) {
      db = new DelphiDb(":memory:");
      seedQueued(db, { queueFlag: flag });
      d = delphi(1);
      expect(
        await drainSubmitQueue(
          { db, cfg: liveCfg, delphi: d },
          { utcMinute: 10 },
        ),
      ).toBe(1);
      db.close();
    }

    // Lane 3: official-PDF finding via sourceUrl.
    db = new DelphiDb(":memory:");
    seedQueued(db, { sourceUrl: "https://court.gov/order.pdf" });
    d = delphi(1);
    expect(
      await drainSubmitQueue({ db, cfg: liveCfg, delphi: d }, { utcMinute: 10 }),
    ).toBe(1);
    db.close();

    // Lane 4: settlement_sniper flag AND a contested final-3h market.
    db = new DelphiDb(":memory:");
    seedQueued(db, {
      market: {
        evidenceCutoffAt: new Date(Date.now() + 2 * 3600e3).toISOString(),
        potsRemaining: { judgement: "0", settlement: "30000000" },
      },
      queueFlag: "settlement_sniper",
    });
    d = delphi(1);
    expect(
      await drainSubmitQueue({ db, cfg: liveCfg, delphi: d }, { utcMinute: 10 }),
    ).toBe(1);
    db.close();
  });

  it("isTier1AlphaCandidate matches exactly the four lanes", () => {
    const old = {
      listedAt: new Date(Date.now() - 72 * 3600e3).toISOString(),
      evidenceCutoffAt: new Date(Date.now() + 24 * 3600e3).toISOString(),
    };
    const oldMarket = makeMarket(old);
    // None of the lanes -> false.
    expect(
      isTier1AlphaCandidate({ queueFlag: null, sourceUrl: null }, oldMarket, {
        marketSubmissionsCount: 1,
      }),
    ).toBe(false);
    // Lane 1: any fresh <2h market with judgement pot remaining — a
    // partially-spent pot still counts (another bot took $1–$5 already).
    expect(
      isTier1AlphaCandidate(
        { queueFlag: null, sourceUrl: null },
        makeMarket({
          listedAt: new Date(Date.now() - 90 * 60e3).toISOString(),
          potsRemaining: { judgement: "5000000", settlement: "30000000" },
        }),
        {},
      ),
    ).toBe(true);
    // ... but a >2h-old market or a fully-drained pot is NOT Tier-1.
    expect(
      isTier1AlphaCandidate(
        { queueFlag: null, sourceUrl: null },
        makeMarket({
          listedAt: new Date(Date.now() - 150 * 60e3).toISOString(),
        }),
        {},
      ),
    ).toBe(false);
    expect(
      isTier1AlphaCandidate(
        { queueFlag: null, sourceUrl: null },
        makeMarket({
          listedAt: new Date(Date.now() - 30 * 60e3).toISOString(),
          potsRemaining: { judgement: "0", settlement: "30000000" },
        }),
        {},
      ),
    ).toBe(false);
    // Lane 2: trigger flags.
    for (const f of ["sniper", "rss", "pot_shock"]) {
      expect(
        isTier1AlphaCandidate({ queueFlag: f }, oldMarket, {}),
      ).toBe(true);
    }
    // Lane 3: pdf flag or .pdf URL.
    expect(isTier1AlphaCandidate({ queueFlag: "pdf" }, oldMarket, {})).toBe(
      true,
    );
    expect(
      isTier1AlphaCandidate(
        { sourceUrl: "https://x.gov/a.pdf?x=1" },
        oldMarket,
        {},
      ),
    ).toBe(true);
    // Lane 4: settlement sniper flag or contested final-3h market.
    expect(
      isTier1AlphaCandidate({ queueFlag: "settlement_sniper" }, oldMarket, {}),
    ).toBe(true);
    expect(
      isTier1AlphaCandidate(
        { queueFlag: null },
        makeMarket({
          evidenceCutoffAt: new Date(Date.now() + 2 * 3600e3).toISOString(),
          potsRemaining: { judgement: "0", settlement: "30000000" },
        }),
        { marketSubmissionsCount: 0 },
      ),
    ).toBe(true);
  });
});
