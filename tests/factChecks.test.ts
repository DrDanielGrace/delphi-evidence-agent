import { describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  runFactChecks,
  failsProjectionCheck,
  publishedAfterMarketOpened,
  sameDirectionOnly,
  isContrarian,
  PROJECTION_RE,
} from "../src/pipeline/factChecks.js";
import {
  failsStatPeriodCheck,
  extractTargetStatPeriod,
  failsNonEventCheck,
  failsRacedPublicFeedCheck,
  isFastRacedPublicFeed,
  NON_EVENT_RE,
  RACED_PUBLIC_FEED_MAX_AGE_MS,
} from "../src/pipeline/factChecks.js";
import {
  extractCleanSnippet,
  verifyJudgeReadability,
} from "../src/sources/judgeReadability.js";
import { searchWeb } from "../src/sources/search.js";
import { DAILY_CAPS } from "../src/llm/providerRouter.js";
import {
  fetchSoftwareRelease,
  matchSoftwareRelease,
} from "../src/sources/recipes/softwareReleases.js";
import { extractScheduledUtc, buildReleaseEntry } from "../src/pipeline/releaseCalendar.js";
import { DelphiDb } from "../src/db/sqlite.js";
import { DeepSeekClient } from "../src/llm/deepseek.js";
import { makeMarket } from "./helpers.js";
import type { CompetitionMarket } from "../src/types.js";

// ---------------------------------------------------------------------------
// REGRESSION — the exact real notes of our 3 judged-$0 river submissions.
// All 3 MUST be rejected by runFactChecks (notProjectionOrOwnMath / river ban).
// ---------------------------------------------------------------------------

const RIVER_NOTES: { note: string; question: string; src: string }[] = [
  {
    question:
      "Will the Mississippi River at St. Louis (EADM7) be at or above 4.2 ft at 12:00 UTC on Dec 9, 2026?",
    src: "https://water.noaa.gov/gauges/EADM7",
    note: `Dated fact: The NOAA National Water Prediction Service (NWPS) River Forecast Center forecast for gauge EADM7 (Mississippi River at St. Louis) issued 2026-12-05T16:30:00Z contains 56 forecast points; linear interpolation to 2026-12-09T12:00:00Z yields 8.1 ft.`,
  },
  {
    question:
      "Will the Mississippi River at Vicksburg (NWS gauge VCKM6) be at or above 11.0 ft at 12:00 UTC on Dec 9, 2026?",
    src: "https://water.noaa.gov/gauges/VCKM6",
    note: `Dated fact: The NOAA National Water Prediction Service (NWPS) River Forecast Center forecast for gauge VCKM6 (Mississippi River at Vicksburg, MS), issued 2026-12-05T16:53:00Z with 85 forecast points, interpolates to a stage of 13.4 ft.`,
  },
  {
    question:
      "Will NWS gauge CIRI2 (Ohio R. at Cairo, IL) read ≥17.5 ft at 12:00 UTC on Dec 8, 2026?",
    src: "https://water.noaa.gov/gauges/CIRI2",
    note: `Dated fact: The NOAA National Water Prediction Service (NWPS) River Forecast Center forecast for gauge CIRI2 (Ohio River at Cairo, IL), issued 2026-12-05T16:53:00Z with 57 forecast points, interpolates to a stage of 24.7 ft.`,
  },
];

function passDeps(score = 0.9) {
  return {
    matchCriteria: async () => score,
    mainstreamHeadlines: async () => [] as string[],
  };
}

describe("regression: the 3 judged-$0 river submissions are ALL rejected", () => {
  for (const [i, r] of RIVER_NOTES.entries()) {
    it(`river note #${i + 1} fails runFactChecks`, async () => {
      const m = makeMarket({
        question: r.question,
        listedAt: new Date(Date.now() - 96 * 3600e3).toISOString(),
        dataSources: [r.src],
      });
      const res = await runFactChecks(new DelphiDb(":memory:") ? { db: new DelphiDb(":memory:"), ...passDeps() } : passDeps(), m, {
        claim: r.note.slice(0, 140),
        dateUtc: new Date(Date.now() - 1 * 3600e3).toISOString(), // after open
        direction: "yes",
        sourceUrl: "https://water.noaa.gov/gauges/x",
        sourceType: "nws-nwps-stageflow",
        note: r.note,
      });
      expect(res.pass).toBe(false);
      expect(res.failed).toContain("notProjectionOrOwnMath");
    });
  }

  it("PROJECTION_RE catches every river-note family", () => {
    expect(PROJECTION_RE.test(RIVER_NOTES[0]!.note)).toBe(true);
    expect(PROJECTION_RE.test(RIVER_NOTES[1]!.note)).toBe(true);
    expect(PROJECTION_RE.test(RIVER_NOTES[2]!.note)).toBe(true);
    expect(PROJECTION_RE.test("open-meteo ensemble mean extrapolates to 3.2")).toBe(true);
    expect(PROJECTION_RE.test("pegelonline bulletin projects falling trend")).toBe(true);
    // A genuine new primary fact is NOT a projection.
    expect(
      PROJECTION_RE.test(
        "The official docket lists Bill 21/886 for a vote on Dec 9, 2026.",
      ),
    ).toBe(false);
  });
});

describe("the 6 factual checks", () => {
  const freshDate = () => new Date(Date.now() - 3600e3).toISOString(); // listedAt is -48h

  it("ALL 6 pass on a clean official primary fact -> pass:true", async () => {
    const db = new DelphiDb(":memory:");
    const m = makeMarket({
      question: "Will the German Bundestag pass the Pflege neuordnungsgesetz (PNOG, BT-Drs. 21/886) by Dec 11, 2026?",
    });
    const res = await runFactChecks({ db, ...passDeps() }, m, {
      claim: "Bundestag docket 21/886 lists third reading for Dec 9.",
      dateUtc: freshDate(),
      direction: "yes",
      sourceUrl: "https://www.bundestag.de/dokumente/21/886",
      sourceType: "swiss_parlament",
      note: "The official Bundestag docket BT-Drs. 21/886 lists the third reading scheduled for Dec 9, 2026 at 14:00 UTC.",
    });
    expect(res.pass).toBe(true);
    expect(res.failed).toEqual([]);
  });

  it("publishedAfterMarketOpened: rejects facts dated before listing", async () => {
    const m = makeMarket();
    const res = await runFactChecks(passDeps(), m, {
      claim: "old news",
      dateUtc: new Date(Date.now() - 96 * 3600e3).toISOString(), // before listedAt (-48h)
      direction: "yes",
      sourceUrl: "https://www.bundestag.de/x",
    });
    expect(res.pass).toBe(false);
    expect(res.failed).toContain("publishedAfterMarketOpened");
    // Unparseable date also fails.
    const bad = await runFactChecks(passDeps(), m, {
      claim: "x",
      dateUtc: "not a date",
      direction: "yes",
      sourceUrl: "https://www.bundestag.de/x",
    });
    expect(bad.failed).toContain("publishedAfterMarketOpened");
  });

  it("isOfficialPrimarySource: blogs and secondary press fail", async () => {
    const m = makeMarket();
    for (const url of [
      "https://www.bbc.com/news/x",
      "https://blog.example.com/post",
      "https://x.com/user/status/1",
      null,
    ]) {
      const res = await runFactChecks(passDeps(), m, {
        claim: "fact",
        dateUtc: freshDate(),
        direction: "yes",
        sourceUrl: url,
      });
      expect(res.failed).toContain("isOfficialPrimarySource");
    }
  });

  it("hitsResolutionCriteria: matcher below 0.55 fails", async () => {
    const m = makeMarket();
    const res = await runFactChecks(
      { matchCriteria: async () => 0.3, mainstreamHeadlines: async () => [] },
      m,
      { claim: "unrelated fact", dateUtc: freshDate(), direction: "yes", sourceUrl: "https://www.bundestag.de/x" },
    );
    expect(res.failed).toContain("hitsResolutionCriteria");
    // Borderline 0.55 passes.
    const ok = await runFactChecks(
      { matchCriteria: async () => 0.55, mainstreamHeadlines: async () => [] },
      m,
      { claim: "relevant fact", dateUtc: freshDate(), direction: "yes", sourceUrl: "https://www.bundestag.de/x" },
    );
    expect(ok.failed).not.toContain("hitsResolutionCriteria");
  });

  it("notAlreadyKnown: compares FACT not URL — deep link on listed portal passes", async () => {
    const db = new DelphiDb(":memory:");
    const m = makeMarket({
      dataSources: ["https://www.bundestag.de/dokumente/21/886"],
    });
    // A fresh dated event on the market's own listed portal URL is NOT
    // already known just because the root URL sits in dataSources.
    const fresh = await runFactChecks({ db, ...passDeps() }, m, {
      claim: "Bundestag docket 21/886 lists third reading for Dec 9.",
      dateUtc: freshDate(),
      direction: "yes",
      sourceUrl: "https://www.bundestag.de/dokumente/21/886",
    });
    expect(fresh.failed).not.toContain("notAlreadyKnown");

    // Descriptive dataSource text (>30 chars, not a bare URL) duplicated
    // verbatim IS already known.
    const mDesc = makeMarket({
      dataSources: [
        "The committee published its agenda covering Bill 21/886 for a vote on Dec 9, 2026",
      ],
    });
    const dupDesc = await runFactChecks({ db, ...passDeps() }, mDesc, {
      claim:
        "The committee published its agenda covering Bill 21/886 for a vote on Dec 9, 2026",
      dateUtc: freshDate(),
      direction: "yes",
      sourceUrl: "https://www.bundestag.de/x",
    });
    expect(dupDesc.failed).toContain("notAlreadyKnown");

    // Mainstream English headline near-duplicate blocks.
    const heads = await runFactChecks(
      {
        db,
        matchCriteria: async () => 0.9,
        mainstreamHeadlines: async () => [
          "Bundestag docket 21/886 lists third reading for Dec 9",
        ],
      },
      m,
      {
        claim: "Bundestag docket 21/886 lists third reading for Dec 9",
        dateUtc: freshDate(),
        direction: "yes",
        sourceUrl: "https://www.bundestag.de/x",
      },
    );
    expect(heads.failed).toContain("notAlreadyKnown");

    // Own-submission near-duplicate.
    const m2 = makeMarket({ address: "0x" + "b".repeat(40) });
    db.upsertMarket(m2);
    db.recordSubmission({
      marketAddress: m2.address,
      direction: "yes",
      note: "The official Bundestag docket lists the third reading on Dec 9, 2026 — clear pass.",
      status: "submitted",
    });
    const dup = await runFactChecks({ db, ...passDeps() }, m2, {
      claim: "The official Bundestag docket lists the third reading on Dec 9, 2026 — clear pass.",
      dateUtc: freshDate(),
      direction: "yes",
      sourceUrl: "https://www.bundestag.de/other",
    });
    expect(dup.failed).toContain("notAlreadyKnown");
  });

  it("sameDirectionOnly: locked direction blocks the opposite side", async () => {
    const db = new DelphiDb(":memory:");
    const m = makeMarket();
    db.upsertMarket(m);
    db.setChosenDirection(m.address, "yes");
    expect(sameDirectionOnly(db, m, "no")).toBe(false);
    expect(sameDirectionOnly(db, m, "yes")).toBe(true);
    const res = await runFactChecks({ db, ...passDeps() }, m, {
      claim: "contradicting fact",
      dateUtc: freshDate(),
      direction: "no",
      sourceUrl: "https://www.bundestag.de/x",
    });
    expect(res.failed).toContain("sameDirectionOnly");
  });

  it("notProjectionOrOwnMath: forecast restatements + extrapolations fail", () => {
    const m = makeMarket();
    for (const claim of [
      "NWPS forecast interpolates to 8.1 ft",
      "open-meteo ensemble mean projects 30C",
      "linear extrapolation of the gauge series yields 4.2",
      "pegelonline bulletin trend projects lower water",
    ]) {
      expect(
        failsProjectionCheck(m, { claim, sourceUrl: "https://x.de" }),
      ).toBe(true);
    }
    expect(
      failsProjectionCheck(m, {
        claim: "Parliament published the vote result on Dec 9.",
        sourceUrl: "https://www.bundestag.de/x",
      }),
    ).toBe(false);
  });
});

describe("contrarian priority (not a gate)", () => {
  it("contrarian when direction argues against odds >0.5", () => {
    const m = makeMarket({ odds: { yes: 0.8, no: 0.2 } });
    expect(isContrarian(m, "no")).toBe(true);
    expect(isContrarian(m, "yes")).toBe(false);
    const m2 = makeMarket({ odds: { yes: 0.2, no: 0.8 } });
    expect(isContrarian(m2, "yes")).toBe(true);
  });
});

describe("sniper date parser", () => {
  it("skips window-start dates (strictly after / since / listed)", () => {
    expect(
      extractScheduledUtc("strictly after 2026-11-24T00:00:00Z, event on 2026-12-09T13:00:00Z"),
    ).toBe("2026-12-09T13:00:00.000Z");
    expect(
      extractScheduledUtc("published after 2026-11-25; decision 2026-12-10"),
    ).toBe("2026-12-10T12:00:00.000Z");
    expect(extractScheduledUtc("listed since 2026-11-26T00:00:00Z")).toBeNull();
  });

  it("converts named timezones (JST/CET/EST/PST) to UTC", () => {
    expect(extractScheduledUtc("event 2026-12-08 09:00 JST")).toBe("2026-12-08T00:00:00.000Z");
    expect(extractScheduledUtc("event 2026-12-08 09:00 CET")).toBe("2026-12-08T08:00:00.000Z");
    expect(extractScheduledUtc("event 2026-12-08 09:00 EST")).toBe("2026-12-08T14:00:00.000Z");
  });

  it("never schedules a snipe in the past (>2h ago)", () => {
    const m = makeMarket({
      question: "release happened 2020-06-01T00:00:00Z",
      closesAt: new Date(Date.now() + 96 * 3600e3).toISOString(),
    });
    const e = buildReleaseEntry(m);
    expect(e).not.toBeNull();
    expect(Date.parse(e!.scheduledUtc)).toBeGreaterThan(Date.now() - 2 * 3600e3);
  });
});

describe("cost guards", () => {
  const cfg = {
    deepseekApiKey: "test-key",
    deepseekModel: "deepseek-flash",
  } as never;

  it("throws on deepseek-reasoner and thinking:enabled", async () => {
    const fetchFn = async () => new Response("{}");
    const c1 = new DeepSeekClient(
      { ...(cfg as object), deepseekModel: "deepseek-reasoner" } as never,
      undefined,
      { fetchFn: fetchFn as never },
    );
    await expect(
      c1.generateJson({ prompt: "x", thinking: "disabled" }),
    ).rejects.toThrow(/reasoner/);

    const c2 = new DeepSeekClient(cfg, undefined, { fetchFn: fetchFn as never });
    await expect(
      c2.generateJson({ prompt: "x", thinking: "enabled" }),
    ).rejects.toThrow(/thinking/i);
  });

  it("forces thinking:disabled and caps prompt at 8000 chars", async () => {
    let body: { model: string; thinking: { type: string }; messages: { content: string }[] } | null = null;
    const fetchFn = (async (_u: string, init: RequestInit) => {
      body = JSON.parse(init.body as string);
      return new Response(
        JSON.stringify({ choices: [{ message: { content: "{}" } }], usage: {} }),
      );
    }) as never;
    const c = new DeepSeekClient(cfg, undefined, { fetchFn });
    await c.generateJson({ prompt: "x".repeat(10_000), thinking: "disabled" });
    expect(body!.model).toBe("deepseek-flash");
    expect(body!.thinking.type).toBe("disabled");
    expect(body!.messages[0]!.content.length).toBe(8000);
  });
});

describe("fact_check_cache", () => {
  it("caches criteria scores for 6h", async () => {
    const db = new DelphiDb(":memory:");
    db.factCheckCacheSet("k1", 0.7);
    expect(db.factCheckCacheGet("k1")).toBe(0.7);
    expect(db.factCheckCacheGet("k1", -1)).toBeNull(); // expired
    expect(db.factCheckCacheGet("nope")).toBeNull();
  });
});

describe("searchWeb: never cache empty + real free-tier ceilings", () => {
  const jsonRes = (b: unknown) =>
    new Response(JSON.stringify(b), { status: 200 });

  it("never persists an empty [] result to search_cache", async () => {
    const db = new DelphiDb(":memory:");
    vi.stubGlobal(
      "fetch",
      vi.fn(async (u: unknown) => {
        const url = String(u);
        if (url.includes("news.google.com")) return new Response("<rss></rss>");
        return new Response("<html></html>");
      }),
    );
    try {
      const cfg = { searxngUrl: "", serperApiKey: "", tavilyApiKey: "" } as never;
      const q = `q-empty-${Date.now()}`;
      const res = await searchWeb(q, db, cfg);
      expect(res).toEqual([]);
      expect(db.getSearchCache(q, "web", 60_000)).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("real ceilings allow serper/tavily fallback; hard lifetime caps stop spend", async () => {
    const db = new DelphiDb(":memory:");
    expect(DAILY_CAPS.serper).toBe(450); // 1,885 free credits, 450/day x 4d
    expect(DAILY_CAPS.tavily).toBe(170); // 688 free monthly credits left
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (u: unknown) => {
        const url = String(u);
        calls.push(url);
        if (url.includes("127.0.0.1:9")) throw new Error("searxng down");
        if (url.includes("serper.dev"))
          return jsonRes({
            organic: [{ title: "T", link: "https://ons.gov.uk/x", snippet: "s" }],
          });
        if (url.includes("tavily.com"))
          return jsonRes({
            results: [{ title: "T2", url: "https://ons.gov.uk/y", content: "s" }],
          });
        if (url.includes("news.google.com")) return new Response("<rss></rss>");
        return new Response("<html></html>");
      }),
    );
    try {
      const cfg = {
        searxngUrl: "http://127.0.0.1:9",
        serperApiKey: "k",
        tavilyApiKey: "k",
      } as never;
      const r1 = await searchWeb("q-serper-1", db, cfg, { allowPaidSearch: true });
      expect(r1.length).toBeGreaterThan(0);
      expect(r1[0]!.source).toBe("serper");
      expect(calls.some((u) => u.includes("serper.dev"))).toBe(true);

      // Serper at its 2,020 all-time ceiling -> skipped; tavily serves.
      const orig = db.serviceCountSince.bind(db);
      db.serviceCountSince = ((s: string, iso: string) =>
        s === "serper" ? 2020 : orig(s, iso)) as never;
      const r2 = await searchWeb("q-serper-2", db, cfg, { allowPaidSearch: true });
      expect(calls.filter((u) => u.includes("serper.dev"))).toHaveLength(1);
      expect(r2[0]?.source).toBe("tavily");

      // Both at lifetime ceilings -> skipped entirely; empty NOT cached.
      db.serviceCountSince = ((s: string) =>
        s === "serper" ? 2020 : 750) as never;
      const r3 = await searchWeb("q-serper-3", db, cfg, { allowPaidSearch: true });
      expect(calls.filter((u) => u.includes("serper.dev"))).toHaveLength(1);
      expect(calls.filter((u) => u.includes("tavily.com"))).toHaveLength(1);
      expect(r3).toEqual([]);
      expect(db.getSearchCache("q-serper-3", "web", 60_000)).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("softwareReleases deep sourceUrl", () => {
  const jsonRes = (b: unknown) =>
    new Response(JSON.stringify(b), { status: 200 });
  const kubeMarket = () =>
    makeMarket({
      question: "Will Kubernetes v1.37 ship by Dec 11, 2026?",
      resolutionCriteria:
        "Resolves on the v1.37 tag at https://github.com/kubernetes/kubernetes",
      dataSources: ["https://github.com/kubernetes/kubernetes"],
    });

  function stubGithub(overrides: Record<string, unknown>) {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (u: unknown) => {
        const url = String(u);
        for (const [frag, body] of Object.entries(overrides)) {
          if (url.includes(frag)) return jsonRes(body);
        }
        return jsonRes({});
      }),
    );
  }

  it("cites the exact newest PR/issue URL when versionIssues exist", async () => {
    const m = kubeMarket();
    const p = matchSoftwareRelease(m)!;
    expect(p).not.toBeNull();
    stubGithub({
      "/milestones": [],
      "/releases": [
        { tag_name: "v1.36.0", published_at: "2026-11-20T00:00:00Z", name: "v1.36.0" },
      ],
      "labels=release-blocker": [],
      "/branches": [],
      "search/issues": {
        items: [
          {
            number: 144305,
            title: "track v1.37 release",
            state: "open",
            updated_at: "2026-12-05T10:00:00Z",
            created_at: "2026-12-01T00:00:00Z",
          },
          {
            number: 140000,
            title: "old issue",
            state: "open",
            updated_at: "2026-11-01T00:00:00Z",
            created_at: "2026-10-01T00:00:00Z",
          },
        ],
      },
    });
    try {
      const dir = mkdtempSync(join(tmpdir(), "swrel-"));
      const res = await fetchSoftwareRelease(m, p, dir);
      expect(res[0]!.sourceUrl).toBe(
        "https://github.com/kubernetes/kubernetes/issues/144305",
      );
      expect(res[0]!.sourceUpdatedAtUtc).toBe("2026-12-05T10:00:00Z");
      expect(res[0]!.summary).toContain(
        "https://github.com/kubernetes/kubernetes/issues/144305",
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("falls back to milestone then release-tag deep links", async () => {
    const m = kubeMarket();
    const p = { ...matchSoftwareRelease(m)!, version: null };
    stubGithub({
      "/milestones": [
        { title: "v1.37", due_on: null, open_issues: 3, closed_issues: 1, number: 42 },
      ],
      "/releases": [
        { tag_name: "v1.36.0", published_at: "2026-11-20T00:00:00Z", name: "v1.36.0" },
      ],
      "labels=release-blocker": [],
      "/branches": [],
    });
    try {
      const dir = mkdtempSync(join(tmpdir(), "swrel-"));
      const res = await fetchSoftwareRelease(m, p, dir);
      expect(res[0]!.sourceUrl).toBe(
        "https://github.com/kubernetes/kubernetes/milestone/42",
      );
    } finally {
      vi.unstubAllGlobals();
    }

    vi.stubGlobal(
      "fetch",
      vi.fn(async (u: unknown) => {
        const url = String(u);
        if (url.includes("/milestones")) return jsonRes([]);
        if (url.includes("/releases"))
          return jsonRes([
            { tag_name: "v1.36.0", published_at: "2026-11-20T00:00:00Z", name: "v1.36.0" },
          ]);
        if (url.includes("/branches")) return jsonRes([]);
        return jsonRes([]);
      }),
    );
    try {
      const dir = mkdtempSync(join(tmpdir(), "swrel-"));
      const res = await fetchSoftwareRelease(m, p, dir);
      expect(res[0]!.sourceUrl).toBe(
        "https://github.com/kubernetes/kubernetes/releases/tag/v1.36.0",
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("matchesTargetStatPeriod — exact stat period", () => {
  const ipcaMarket = () =>
    makeMarket({
      question:
        "Will IBGE report Brazil's Nov 2026 IPCA monthly change at ≥0.5%?",
      resolutionCriteria: "Resolves on IBGE's Nov 2026 IPCA release.",
      listedAt: "2026-11-27T00:00:00.000Z",
      // The Nov IPCA fact lands Dec 10 — cutoff must post-date it (the
      // publishedAfterMarketOpened cutoff guard rejects post-cutoff dates).
      evidenceCutoffAt: "2026-12-15T00:00:00.000Z",
    });

  it("extracts the observation period, not the release date", () => {
    expect(extractTargetStatPeriod(ipcaMarket())).toEqual({
      year: 2026,
      month: 11,
      label: "2026-11",
    });
    expect(
      extractTargetStatPeriod(
        makeMarket({
          question:
            "Will UK ONS report monthly GDP growth ≥0.1% for Oct 2026 (first estimate, released Dec 12)?",
        }),
      ),
    ).toEqual({ year: 2026, month: 10, label: "2026-10" });
    expect(
      extractTargetStatPeriod(
        makeMarket({
          question:
            "Will Japan's ESRI second preliminary Jul-Sep 2026 real GDP show growth?",
        }),
      ),
    ).toEqual({ year: 2026, quarter: 3, label: "2026-Q3" });
    // Non-stat market -> null (check disabled).
    expect(
      extractTargetStatPeriod(
        makeMarket({ question: "Will Pierre Céré win the Dec 7 by-election?" }),
      ),
    ).toBeNull();
  });

  it("REGRESSION: our real Oct-data note on the Nov 2026 IPCA market fails BOTH checks", async () => {
    // Real submission f285bb43-d3e9-40d3-b52f-a3fb3ffe28dd: reported the
    // Oct 2026 IPCA reading on the Nov 2026 IPCA market.
    const m = ipcaMarket();
    const cand = {
      claim:
        "Latest IPCA: 0.14% (2026-10-01). Trailing 3-month avg 0.21%, 6-month avg 0.48%.",
      dateUtc: "2026-10-01T00:00:00.000Z",
      direction: "yes" as const,
      sourceUrl: "https://api.bcb.gov.br/dados/serie/bcdata.sgs.433/dados/ultimos/20?formato=json",
      note: "Dated fact: Banco Central do Brasil SGS series 433 latest reading is 0.14% for 2026-10-01.",
    };
    expect(publishedAfterMarketOpened(m, cand)).toBe(false); // 2026-10-01 < 2026-11-27
    expect(failsStatPeriodCheck(m, cand)).toBe(true); // Oct != Nov target
    const res = await runFactChecks(passDeps(), m, cand);
    expect(res.failed).toContain("publishedAfterMarketOpened");
    expect(res.failed).toContain("matchesTargetStatPeriod");
  });

  it("ONS Jun-26 GDP fails on an Oct 2026 market; fresh Nov IPCA passes", async () => {
    const ons = makeMarket({
      question:
        "Will UK ONS report monthly GDP growth ≥0.1% for Oct 2026 (first estimate)?",
    });
    expect(
      failsStatPeriodCheck(ons, {
        claim: "Latest ONS monthly GDP index: Jun-26 = 103.4055 (MoM 0.31%).",
        dateUtc: "2026-06-01T00:00:00.000Z",
      }),
    ).toBe(true);

    // A Nov 2026 IPCA figure published Dec 10 is the RIGHT period.
    const fresh = {
      claim: "IBGE published Nov 2026 IPCA monthly change of 0.18% on 2026-12-10.",
      dateUtc: "2026-12-10T00:00:00.000Z",
      direction: "yes" as const,
      sourceUrl: "https://api.bcb.gov.br/dados/serie/bcdata.sgs.433/dados/ultimos/20?formato=json",
    };
    expect(publishedAfterMarketOpened(ipcaMarket(), fresh)).toBe(true);
    expect(failsStatPeriodCheck(ipcaMarket(), fresh)).toBe(false);
  });

  it("quarter targets reject wrong-quarter readings", () => {
    const esri = makeMarket({
      question: "Will Japan's ESRI second preliminary Jul-Sep 2026 real GDP grow?",
    });
    expect(
      failsStatPeriodCheck(esri, {
        claim: "Japan Q2 2026 real GDP was +0.1% quarter-on-quarter.",
      }),
    ).toBe(true);
    expect(
      failsStatPeriodCheck(esri, {
        claim: "ESRI Jul-Sep 2026 second preliminary real GDP was +0.4%.",
      }),
    ).toBe(false);
  });
});

describe("judgeReadability clean snippet", () => {
  const CHROME = [
    "Skip to content",
    "Navigation Menu",
    "Toggle navigation",
    "Sign in",
    "Sign up",
    "Products",
    "Developers",
    "Businesses",
    "Resources",
    "Pricing",
    "Search",
    "Repository navigation",
    "Code",
    "Issues",
    "Pull requests",
    "Actions",
    "Projects",
    "Security",
    "Insights",
  ].join("\n");

  it("strips GitHub chrome and centers the snippet on a key term", () => {
    const text =
      CHROME +
      "\nPR #144305 kubelet: fix panic on nil pod spec merged 2026-12-05 by maintainer jane. This resolves the v1.37 release blocker.";
    const s = extractCleanSnippet(text, ["144305"]);
    expect(s).toBeDefined();
    expect(s).toContain("144305");
    expect(s!.length).toBeLessThanOrEqual(240);
    expect(s).not.toMatch(/skip to content|sign in|products/i);
  });

  it("omits the quote when only chrome remains", () => {
    expect(extractCleanSnippet(CHROME)).toBeUndefined();
  });

  it("verifyJudgeReadability pins a clean quote, never chrome", async () => {
    const res = await verifyJudgeReadability({
      url: "https://github.com/kubernetes/kubernetes/pull/144305",
      keyTerms: ["144305"],
      artifactsDir: "/tmp",
      fetchFn: (async () => new Response("gone", { status: 404 })) as never,
      screenshotFn: (async () => ({
        text:
          "Skip to content\nNavigation Menu\nSign in\nPull requests\n" +
          "PR #144305 merged: kubelet fix panic on nil pod spec — merged 2026-12-05, closing the last v1.37 release blocker.",
      })) as never,
    });
    expect(res.needsScreenshot).toBe(true);
    expect(res.extractedSnippet).toBeDefined();
    expect(res.extractedSnippet).toContain("144305");
    expect(res.extractedSnippet).not.toMatch(/skip to content|sign in/i);
  });
});

describe("notNonEvent + notStalePublicFeed — raced feeds and non-events", () => {
  const NOW = Date.parse("2026-12-06T12:00:00.000Z");
  const bunMarket = () =>
    makeMarket({
      category: "releases_standards",
      question: "Will oven-sh/bun tag release bun-v1.4.6 by Dec 11?",
      dataSources: ["https://github.com/oven-sh/bun"],
      listedAt: "2026-12-01T00:00:00.000Z",
    });

  it("raced-feed domain classification", () => {
    expect(isFastRacedPublicFeed("https://github.com/a/b")).toBe(true);
    expect(isFastRacedPublicFeed("https://api.github.com/repos/a/b")).toBe(true);
    expect(isFastRacedPublicFeed("https://reuters.com/x")).toBe(true);
    expect(isFastRacedPublicFeed("https://nodejs.org/dist/index.json")).toBe(true);
    expect(isFastRacedPublicFeed(undefined, "software-release-pipeline")).toBe(true);
    // Official local-language / gov / stats portals are NOT raced.
    expect(isFastRacedPublicFeed("https://verfgh.nrw.de/x")).toBe(false);
    expect(isFastRacedPublicFeed("https://parlament.ch/x")).toBe(false);
    expect(isFastRacedPublicFeed("https://assemblee-nationale.fr/x")).toBe(false);
    expect(isFastRacedPublicFeed("https://ons.gov.uk/x")).toBe(false);
    expect(isFastRacedPublicFeed("https://api.bcb.gov.br/x")).toBe(false);
  });

  it("REGRESSION: real Bun #6 note (0d3b1f9c) 'no release tagged' is rejected", async () => {
    const cand = {
      claim:
        "Bun release pipeline: no release tagged bun-v1.4.6 exists yet; 0 open release-blockers.",
      note: "As of 2026-12-05, no qualifying release exists yet for bun-v1.4.6 — cadence math suggests it is due.",
      dateUtc: "2026-12-04T10:00:00.000Z",
      sourceUrl: "https://github.com/oven-sh/bun/releases",
      sourceType: "software-release-pipeline",
      direction: "yes" as const,
    };
    expect(failsNonEventCheck(cand)).toBe(true);
    expect(failsRacedPublicFeedCheck(cand, NOW)).toBe(true);
    const res = await runFactChecks(
      { ...passDeps(), nowMs: NOW },
      bunMarket(),
      cand,
    );
    expect(res.failed).toContain("notNonEvent");
    expect(res.failed).toContain("notStalePublicFeed");
  });

  it("REGRESSION: real Kubernetes #5 note (f7ec5cbd) 'no v1.37.4 tag' is rejected", async () => {
    const m = makeMarket({
      category: "releases_standards",
      question: "Will kubernetes/kubernetes tag v1.37.4 by Dec 11?",
      dataSources: ["https://github.com/kubernetes/kubernetes"],
      listedAt: "2026-12-01T00:00:00.000Z",
    });
    const cand = {
      claim:
        "No v1.37.4 tag appears in kubernetes/kubernetes; the newest release is 2-day-old v1.38.0-rc.0.",
      note: "Target version v1.37.4 not yet tagged; cadence suggests imminent.",
      dateUtc: "2026-12-04T09:00:00.000Z",
      sourceUrl: "https://github.com/kubernetes/kubernetes/releases",
      sourceType: "software-release-pipeline",
      direction: "yes" as const,
    };
    expect(failsNonEventCheck(cand)).toBe(true);
    expect(failsRacedPublicFeedCheck(cand, NOW)).toBe(true);
    const res = await runFactChecks({ ...passDeps(), nowMs: NOW }, m, cand);
    expect(res.failed).toContain("notNonEvent");
    expect(res.failed).toContain("notStalePublicFeed");
  });

  it("a fresh GitHub target tag published 5 min ago passes both", () => {
    const cand = {
      claim:
        "kubernetes/kubernetes published release tag v1.37.4 — the market's target version now exists upstream.",
      dateUtc: new Date(NOW - 5 * 60 * 1000).toISOString(),
      sourceUrl: "https://github.com/kubernetes/kubernetes/releases/tag/v1.37.4",
      sourceType: "software-release-pipeline",
    };
    expect(failsNonEventCheck(cand)).toBe(false);
    expect(failsRacedPublicFeedCheck(cand, NOW)).toBe(false);
  });

  it("a local-language official source published 3h ago still passes", () => {
    for (const url of [
      "https://verfgh.nrw.de/presse/123",
      "https://parlament.ch/de/bulletin",
      "https://assemblee-nationale.fr/dyn/16/scrutins/1234",
    ]) {
      const cand = {
        claim: "VerfGH NRW ruled the BTHG provision unconstitutional today.",
        dateUtc: new Date(NOW - 3 * 3600e3).toISOString(),
        sourceUrl: url,
      };
      expect(failsRacedPublicFeedCheck(cand, NOW)).toBe(false);
    }
  });

  it("missing/invalid dateUtc on a raced feed is rejected", () => {
    expect(
      failsRacedPublicFeedCheck(
        { sourceUrl: "https://github.com/a/b", dateUtc: null },
        NOW,
      ),
    ).toBe(true);
    // Exactly at the boundary still passes.
    expect(
      failsRacedPublicFeedCheck(
        {
          sourceUrl: "https://github.com/a/b",
          dateUtc: new Date(NOW - RACED_PUBLIC_FEED_MAX_AGE_MS).toISOString(),
        },
        NOW,
      ),
    ).toBe(false);
  });

  it("NON_EVENT_RE does not fire on real events", () => {
    for (const text of [
      "IBGE published Nov 2026 IPCA monthly change of 0.18%.",
      "The council approved the measure by unanimous vote.",
      "ONS monthly GDP index for Oct 2026 = 103.9.",
      "ESRI released second preliminary Jul-Sep 2026 GDP figures.",
    ]) {
      expect(NON_EVENT_RE.test(text)).toBe(false);
      expect(failsNonEventCheck({ claim: text })).toBe(false);
    }
  });
});

describe("researcher pipeline gates", () => {
  it("no longer calls decisionsPreCheck — runFactChecks is the only gate", () => {
    const src = readFileSync(
      new URL("../src/pipeline/researcher.ts", import.meta.url),
      "utf8",
    );
    expect(src).not.toMatch(/decisionsPreCheck\(/);
    expect(src).toMatch(/runFactChecks\(/);
  });
});

describe("market-level river ban in ranking ctx", () => {
  it("river/gauge questions are all flagged", async () => {
    const { isRiverGaugeMarket } = await import("../src/config/scoring.js");
    for (const q of [
      "Will the Rhine gauge at Kaub read below 85 cm?",
      "Will the Mississippi River at St. Louis be above 4.2 ft?",
      "Will the Parana River at Rosario read 4.85 m?",
      "Will NWS gauge CIRI2 read ≥17.5 ft?",
      "Will the Rosario river gauge read 4.85 m?",
    ]) {
      expect(isRiverGaugeMarket(makeMarket({ question: q }))).toBe(true);
    }
    expect(
      isRiverGaugeMarket(
        makeMarket({ question: "Will the Bundestag pass bill 21/886?" }),
      ),
    ).toBe(false);
  });
});
