/**
 * Gather-level unfair-edge tests — the search module is mocked so the blitz
 * parallel-launch, breaking-RSS prepend, pot-shock header, and Serper /news
 * arming are asserted deterministically with zero network.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const PAGE_TEXT =
  "Official body text carrying the verified reading and threshold context. " +
  "x".repeat(300);

vi.mock("../src/sources/search.js", async (importOriginal) => {
  const orig =
    await importOriginal<typeof import("../src/sources/search.js")>();
  return {
    ...orig,
    searchWeb: vi.fn(async () => [
      {
        title: "Official page",
        url: "https://parlament.example/doc/123",
        snippet: "s",
        source: "searxng",
      },
    ]),
    fetchSanitizedPage: vi.fn(async (url: string) =>
      `[UPDATED_UTC: 2026-12-08T10:00:00Z] ${url} ${PAGE_TEXT}`,
    ),
    searchBreakingNews: vi.fn(async () => [
      {
        title: "Breaking",
        url: "https://news.example/breaking",
        snippet: "b",
        source: "serper_news",
        publishedDate: "2026-12-08",
      },
    ]),
  };
});

import { DelphiDb } from "../src/db/sqlite.js";
import type { Config } from "../src/config/env.js";
import { gatherPrimaryContent } from "../src/pipeline/researcher.js";
import {
  fetchSanitizedPage,
  searchBreakingNews,
  searchWeb,
} from "../src/sources/search.js";
import type { OfficialApiResult } from "../src/types.js";
import { makeMarket } from "./helpers.js";

type QueryPlan = Parameters<typeof gatherPrimaryContent>[1];

const cfg = {
  dryRun: true,
  artifactsDir: "./artifacts",
  dataDir: "./data",
  competitionSiteUrl: "https://competition.example",
  serperApiKey: "test-serper-key",
} as Config;

const plan: QueryPlan = {
  keyEntity: "Bundestag bill vote",
  englishQueries: ["bundestag bill vote count"],
};

const deps = (db: DelphiDb) => ({ db, cfg }) as never;

describe("blitz gather: official + Serper /news + SearXNG in parallel", () => {
  beforeEach(() => {
    vi.mocked(searchWeb).mockClear();
    vi.mocked(fetchSanitizedPage).mockClear();
    vi.mocked(searchBreakingNews).mockClear();
  });

  it("fires web + news queries while the official fetch is still in flight", async () => {
    const db = new DelphiDb(":memory:");
    let officialResolved = false;
    let queriesBeforeOfficial = 0;
    vi.mocked(searchWeb).mockImplementation(async () => {
      if (!officialResolved) queriesBeforeOfficial += 1;
      return [
        {
          title: "Official page",
          url: "https://parlament.example/doc/123",
          snippet: "s",
          source: "searxng" as const,
        },
      ];
    });
    const officialP = new Promise<OfficialApiResult[]>((res) =>
      setTimeout(
        () => {
          officialResolved = true;
          res([
            {
              fetcher: "votes-gov-local",
              title: "Vote tally",
              summary: "412 yes",
              sourceUrl: "https://parlament.example/api",
            } as OfficialApiResult,
          ]);
        },
        30,
      ),
    );
    const content = await gatherPrimaryContent(
      makeMarket(),
      plan,
      officialP,
      deps(db),
      null,
      null,
      { newMarketBlitz: true, isNewMarket: true },
    );
    // Queries launched while the official promise was still pending —
    // the blitz never serializes behind the slowest fetcher.
    expect(queriesBeforeOfficial).toBeGreaterThan(0);
    expect(searchBreakingNews).toHaveBeenCalledTimes(1);
    expect(
      (vi.mocked(searchBreakingNews).mock.calls[0]![3] as { tbs: string }).tbs,
    ).toBe("qdr:d");
    // Both lanes land in the bundle.
    expect(content).toContain("[OFFICIAL API: votes-gov-local]");
    expect(content).toContain("[PAGE https://parlament.example/doc/123]");
    db.close();
  });

  it("prepends the breaking RSS item and emits [BREAKING RSS ITEM]", async () => {
    const db = new DelphiDb(":memory:");
    const content = await gatherPrimaryContent(
      makeMarket(),
      plan,
      [],
      deps(db),
      null,
      null,
      {
        rssTrigger: {
          title: "Bundestag vote scheduled",
          url: "https://bundestag.de/new",
          pubDate: "Mon, 08 Dec 2026 11:00:00 GMT",
          summary: "vote notice",
        },
      },
    );
    expect(content).toContain("[BREAKING RSS ITEM] Bundestag vote scheduled");
    expect(content).toContain("url: https://bundestag.de/new");
    // The breaking item is the FIRST page fetched.
    expect(vi.mocked(fetchSanitizedPage).mock.calls[0]![0]).toBe(
      "https://bundestag.de/new",
    );
    expect(content).toContain("[PAGE https://bundestag.de/new]");
    db.close();
  });

  it("emits the pot-shock follow-up header and arms Serper /news at qdr:h", async () => {
    const db = new DelphiDb(":memory:");
    const content = await gatherPrimaryContent(
      makeMarket(),
      plan,
      [],
      deps(db),
      null,
      null,
      { potShockContext: "yes odds moved 7.0pts (0.50 -> 0.57)" },
    );
    expect(content).toContain("[POT-DROP / ODDS-SHOCK FOLLOW-UP]");
    expect(content).toContain("yes odds moved 7.0pts");
    expect(
      (vi.mocked(searchBreakingNews).mock.calls[0]![3] as { tbs: string }).tbs,
    ).toBe("qdr:h");
    db.close();
  });

  it("does not arm Serper /news on a plain non-urgent sweep", async () => {
    const db = new DelphiDb(":memory:");
    await gatherPrimaryContent(makeMarket(), plan, [], deps(db), null, null, {});
    expect(searchBreakingNews).not.toHaveBeenCalled();
    db.close();
  });
});
