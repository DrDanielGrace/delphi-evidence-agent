import type { CompetitionMarket, OfficialApiResult } from "../../types.js";
import type { DelphiDb } from "../../db/sqlite.js";
import type { Config } from "../../config/env.js";
import type { ProviderRouter } from "../../llm/providerRouter.js";
import { checkNeutralWording, sanitizeScrapedText } from "../../utils/sanitize.js";
import { writeCsv } from "../apiHelpers.js";
import {
  fetchSanitizedPage,
  searchWeb,
  validateSearchQuery,
  verifiedSiteDomainsForMarket,
} from "../search.js";

// ---------------------------------------------------------------------------
// Votes / government / local recipe — targeted primary-record queries over the
// upgraded search stack (official parliament/court/council domains, dockets,
// agendas, roll calls), sanitized page text, native-language quote capture.
// ---------------------------------------------------------------------------

export interface RecipeDeps {
  cfg: Config;
  db: DelphiDb;
  router?: ProviderRouter;
  /** Sniper-mode research passes may draw on provider sniper reserves. */
  mode?: "background" | "sniper";
}

export function matchVotesGovLocal(m: CompetitionMarket): Record<string, never> | null {
  if (/votes_government|cities_local|local_language/i.test(m.category ?? "")) return {};
  // Question + data-source URLs only — the resolutionCriteria boilerplate
  // contains the word "resolution" on every market and must not match.
  const hay = [m.question, ...(m.dataSources ?? [])].join("\n");
  if (
    /parliament|council|court|roll.?call|docket|agenda|ordinance|plebiscite|referendum|election|verdict|lawsuit|tribunal|bundestag|senat|duma|rias?dag|camara|câmara|\bresolution\b/i.test(
      hay,
    )
  ) {
    return {};
  }
  return null;
}

/** Proper-noun / identifier keywords from the question for primary-record queries. */
function keyPhrases(question: string): string[] {
  const phrases: string[] = [];
  for (const mm of question.matchAll(/\bT-\d+\/\d+\b|\b\d{4}\/\d+\b|\b[A-Z]{2,}\s*\d+\b/g)) {
    phrases.push(mm[0]);
  }
  // Capitalized multi-word entities ("Várhelyi", "Court of Justice", "Case").
  for (const mm of question.matchAll(/\b([A-Z][a-zá-úü]{2,}(?:\s+[A-Z][a-zá-úü]{2,}){0,3})\b/g)) {
    if (!/^(Will|The|Does|Has|Is|Was|On|At|By|In|For|To|A|An)\b/.test(mm[1])) {
      phrases.push(mm[1]);
    }
  }
  return [...new Set(phrases)].slice(0, 6);
}

function officialDomains(m: CompetitionMarket): string[] {
  const domains = new Set<string>();
  for (const u of m.dataSources ?? []) {
    try {
      const h = new URL(u).hostname.replace(/^www\./, "");
      if (/gov|parliament|court|tribunal|europa\.eu|senado|camara|congress|assembly|kuria|justia|poderjudicial/i.test(h)) {
        domains.add(h);
      }
    } catch {
      /* ignore malformed */
    }
  }
  return [...domains].slice(0, 3);
}

const DOC_TERMS = [
  "roll call vote", "voting record", "plenary agenda", "committee report",
  "court docket", "case status", "official journal", "minutes",
];

export async function fetchVotesGovLocal(
  m: CompetitionMarket,
  _p: Record<string, never>,
  dir: string,
  deps?: RecipeDeps,
): Promise<OfficialApiResult[]> {
  const phrases = keyPhrases(m.question);
  const domains = officialDomains(m);
  const isLocal = /local_language|cities_local/i.test(m.category ?? "");

  // Query plan: site:-scoped primary-record queries first, then a broad one.
  // Every emitted query must pass the hard validator — site: scopes are
  // restricted to hosts the market itself declares (dataSources), and the
  // total word budget caps each query at 8 tokens.
  const allowed = verifiedSiteDomainsForMarket(m);
  const phraseWords = phrases.join(" ").split(/\s+/).slice(0, 4).join(" ");
  const queries: string[] = [];
  for (const d of domains) {
    queries.push(`site:${d} ${phraseWords} ${DOC_TERMS[0]}`);
  }
  if (phrases.length) {
    queries.push(`${phraseWords} docket agenda roll call`);
  }
  const plan = queries
    .map((q) => validateSearchQuery(q.replace(/\s{2,}/g, " ").trim(), allowed))
    .filter((q): q is string => q !== null)
    .slice(0, 3);
  if (!plan.length || !deps) return [];

  const results = [];
  for (const q of plan) {
    try {
      const hits = await searchWeb(q, deps.db, deps.cfg, {
        router: deps.router,
        mode: deps.mode,
      });
      results.push(...hits.slice(0, 4));
    } catch {
      /* search provider down — continue with others */
    }
  }
  const seen = new Set<string>();
  const unique = results.filter((r) => {
    if (seen.has(r.url)) return false;
    seen.add(r.url);
    return true;
  });

  // Fetch and sanitize the top primary pages (Playwright auto-engages for
  // JS-rendered/non-English pages inside fetchPageContent).
  const pages: { url: string; title: string; text: string; snippet: string }[] = [];
  for (const r of unique.slice(0, 4)) {
    try {
      const text = await fetchSanitizedPage(r.url, deps.db, {
        artifactsDir: deps.cfg.artifactsDir,
      });
      if (text.trim().length < 80) continue;
      pages.push({ url: r.url, title: r.title, text, snippet: r.snippet ?? "" });
    } catch {
      pages.push({ url: r.url, title: r.title, text: "", snippet: r.snippet ?? "" });
    }
  }

  // Pull a quote window around the most relevant keyword hit.
  const pickQuote = (text: string): string => {
    for (const ph of phrases) {
      const idx = text.toLowerCase().indexOf(ph.toLowerCase());
      if (idx >= 0) {
        const start = Math.max(0, idx - 120);
        return text.slice(start, start + 400).replace(/\s+/g, " ").trim();
      }
    }
    return text.slice(0, 300).replace(/\s+/g, " ").trim();
  };

  const rows: (string | number | null)[][] = unique.slice(0, 12).map((r) => {
    const pg = pages.find((p) => p.url === r.url);
    return [
      r.url,
      r.title,
      r.source,
      pg ? pg.text.length : 0,
      pg ? pickQuote(pg.text).slice(0, 200) : (r.snippet ?? "").slice(0, 200),
    ];
  });
  const csvPath = rows.length
    ? writeCsv(
        dir,
        `votes_gov_primary_${Date.now()}`,
        ["url", "title", "search_engine", "fetched_chars", "key_excerpt"],
        rows,
      )
    : undefined;

  const bestPage = pages.find((p) => p.text.length > 200) ?? pages[0];
  const quote = bestPage ? pickQuote(bestPage.text) : "";
  // Never let injection-tainted text flow through: re-sanitize the quote and
  // confirm it survives the neutral-wording screen.
  const safeQuote = sanitizeScrapedText(quote);
  const neutral = checkNeutralWording(safeQuote);

  return [
    {
      fetcher: "votes-gov-local",
      title: `Primary-record search: ${phrases.slice(0, 3).join(", ") || m.question.slice(0, 60)}`,
      summary:
        `${unique.length} hits across ${plan.length} targeted queries (${domains.join(", ") || "general web"}); ` +
        `${pages.filter((p) => p.text.length > 80).length} primary pages fetched & sanitized.` +
        (bestPage ? ` Key excerpt from ${bestPage.url}: "${safeQuote.slice(0, 280)}"` : "") +
        (isLocal ? " Original-language quote preserved for note writer translation." : "") +
        (neutral.safe ? "" : ` [neutral-check flagged: ${neutral.issues.join("; ")}]`),
      sourceUrl: bestPage?.url ?? unique[0]?.url ?? "",
      publisher: bestPage ? new URL(bestPage.url).hostname : "search stack",
      retrievedAtUtc: new Date().toISOString(),
      sourceUpdatedAtUtc: undefined,
      csvPath,
      mathSummary: `queries=${plan.length}; hits=${unique.length}; pages_fetched=${pages.length}`,
      // Prose excerpts are extraction context — the coverage summary is NOT
      // a submittable claim, so the researcher must not unshift it.
      contextOnly: true,
    },
  ];
}
