import type { CompetitionMarket } from "../../types.js";

// ---------------------------------------------------------------------------
// Local-language primary-source recipes — the strategy-reboot core.
// Each recipe matches a market, then emits targeted OFFICIAL-domain queries
// (site:-restricted, native language) so the research loop reads real
// primary records — parliamentary dockets, court filings, council officer
// reports, stats-office releases — instead of English news recaps.
// ---------------------------------------------------------------------------

export interface LocalPrimaryPlan {
  /** Recipe name — also the learn-loop sourceType key. */
  sourceType: string;
  /** ISO language of the target primary documents. */
  sourceLanguage: string;
  /** Serper hl/gl params for native-language results. */
  hl: string;
  gl: string;
  /** site:-restricted native-language queries, official domains first. */
  queries: string[];
  /** Guidance injected into the extraction context for this recipe. */
  hint: string;
}

function haystack(m: CompetitionMarket): string {
  return `${m.question}\n${m.resolutionCriteria ?? ""}\n${(m.dataSources ?? []).join("\n")}`;
}

interface Recipe {
  sourceType: string;
  sourceLanguage: string;
  hl: string;
  gl: string;
  /** Resolve {sourceLanguage,hl,gl} from detectNativeLanguage at match time —
   *  a multi-jurisdiction recipe can NEVER hardcode one language. */
  dynamicLanguage?: boolean;
  match: RegExp;
  queries: (m: CompetitionMarket, text: string) => string[];
  hint: string;
}

/** First regex group captured in the market text, if any. */
function cap(text: string, re: RegExp): string | null {
  const m = re.exec(text);
  return m?.[1] ?? null;
}

/** Official hostnames declared in the market's own dataSources. */
function officialHosts(m: CompetitionMarket): string[] {
  const hosts: string[] = [];
  for (const u of m.dataSources ?? []) {
    try {
      const h = new URL(u).hostname.replace(/^www\./, "");
      if (h && !hosts.includes(h)) hosts.push(h);
    } catch {
      /* non-URL dataSource */
    }
  }
  return hosts;
}

// Words that are capitalized in questions but are never person/case names.
const PROPER_NOUN_STOP = new Set([
  "Will", "The", "This", "What", "When", "Which", "Does", "Before", "After",
  "January", "February", "March", "April", "May", "June", "July", "August",
  "September", "October", "November", "December", "Jan", "Feb", "Mar", "Apr",
  "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec", "UTC", "GMT", "Federal",
  "Council", "Court", "General", "Assembly", "Parliament", "Senate", "Vote",
  "Election", "Report", "Commission", "National", "State", "European",
  "Bundesrat", "Bundestag", "Republic",
]);

/**
 * Capitalized proper nouns from the market question — candidate surnames,
 * company/party names — extracted dynamically (no name lists).
 */
function properNouns(question: string): string[] {
  const words = question.match(/\b[A-ZÀ-ÖØ-Þ][a-zà-öø-ÿ'&.-]{2,}\b/g) ?? [];
  return [...new Set(words.filter((w) => !PROPER_NOUN_STOP.has(w)))];
}

const RECIPES: Recipe[] = [
  // 1. Swiss Federal Council / Federal Assembly (de/fr) — 246-seat majority math.
  {
    sourceType: "swiss_parlament",
    sourceLanguage: "de",
    hl: "de",
    gl: "ch",
    match:
      /bundesrat|federal council|federal assembly|bundesversammlung|assemblée fédérale|parlament\.ch|vereinigte bundesversammlung/i,
    queries: (m, _text) => {
      const name = properNouns(m.question)[0] ?? "Bundesrat";
      return [
        `site:parlament.ch Bundesrat Wahl ${name} Fraktion Nomination`,
        `site:parlament.ch "Bundesratswahl" OR "Wahl des Bundesrates" Dezember`,
        `site:admin.ch Bundesrat ${name} Kandidatur`,
        `site:svp.ch OR site:die-mitte.ch OR site:fdp.ch OR site:sp-ps.ch Bundesratskandidat ${name}`,
      ];
    },
    hint:
      "Look for official party-group (Fraktion/groupe parlementaire) nomination statements, parlament.ch election proceedings, and compute the 246-seat Federal Assembly majority (124 votes required) from official seat counts.",
  },
  // 2. German courts / Bundestag / Zurich Gemeinderat (de).
  {
    sourceType: "german_gov_court",
    sourceLanguage: "de",
    hl: "de",
    gl: "de",
    match:
      /verfassungsgericht|verfassungsgerichtshof|bundesverfassungsgericht|drucksache|bundestag|landtag|gemeinderat|zürich|zurich|weisung|finanzkommission/i,
    queries: (m, text) => {
      const ds = cap(text, /\b(\d{1,2}\/\d{3,5})\b/);
      const docket = ds ? ` "Drucksache ${ds}"` : "";
      // site: queries ride the market's own declared official hosts.
      const hostQueries = officialHosts(m)
        .slice(0, 2)
        .map(
          (h) =>
            `site:${h}${docket} Verhandlung OR Beschluss OR Pressemitteilung`,
        );
      return [
        ...hostQueries,
        `site:bundestag.de${docket} Beschlussempfehlung OR Beschluss`,
        `site:dserver.bundestag.de${docket}`,
        `site:gemeinderat-zuerich.ch OR site:stadt-zuerich.ch Budget Weisung Finanzkommission`,
      ];
    },
    hint:
      "Target official dockets (Drucksache numbers), constitutional-court oral-hearing press releases, Beschlussempfehlung texts, co-sponsor/coalition seat counts, and Gemeinderat Weisung/Finanzkommission reports — verbatim German quote + English translation.",
  },
  // 3. EU General Court / Curia (fr/en/nl) — case docket & OJ notices.
  {
    sourceType: "eu_curia",
    sourceLanguage: "en",
    hl: "en",
    gl: "eu",
    match:
      /\b[ctfs]-\d+\/\d+|general court|curia|court of justice|europa\.eu/i,
    queries: (_m, text) => {
      // curia.europa.eu JSF pages are JS-rendered shells — EUR-Lex OJ
      // notices are static HTML and fetch cleanly. Docket (C-/T-/F-/S-
      // case numbers), OJ notice id, and party name are all extracted
      // dynamically from the market text.
      const docket = cap(text, /\b([CTFS]-\d+\/\d+)\b/i);
      const oj = cap(text, /\b(6?20\d{2}TN\d{4})\b/i);
      const party =
        cap(text, /\b([A-Z][A-Za-z&.'-]+)\s+v\.\s/) ??
        cap(text, /\b([A-Z][a-z]+(?:bank|banking|corp|ltd|s\.a\.|ag|n\.v\.|plc|inc|llc))\b/i);
      const term = docket ?? oj ?? party ?? "case";
      return [
        `site:eur-lex.europa.eu "${term}"`,
        `"${term}" "pleas in law" OR "Official Journal" action`,
        ...(docket ? [`site:curia.europa.eu "${docket}" judgment hearing date`] : []),
        ...(docket && party ? [`eur-lex "${docket}" ${party}`] : []),
        ...(oj ? [`eur-lex "${oj}"`] : []),
      ];
    },
    hint:
      "Look for the official case docket on curia.europa.eu, the OJ summary of pleas in law, the hearing calendar, and parallel cartel judgments for precedent cross-check.",
  },
  // 4. UK / Canadian councils (en) — officer reports + seat-count math.
  {
    sourceType: "uk_council",
    sourceLanguage: "en",
    hl: "en",
    gl: "uk",
    match:
      /city council|bus strike|go-ahead|unite.?the.?union|municipal accommodation tax|escribemeetings|council\s+(?:vote|motion|agenda|cabinet)/i,
    queries: (m, _text) => {
      // site: queries ride the market's own declared council portal hosts.
      const hostQueries = officialHosts(m)
        .slice(0, 3)
        .map(
          (h) =>
            `site:${h} council report recommendation OR motion OR vote`,
        );
      return [
        ...hostQueries,
        `site:escribemeetings.com council minutes vote`,
        `site:unitetheunion.org bus strike council`,
        `council cabinet officer report recommendation vote count`,
      ].slice(0, 5);
    },
    hint:
      "Look for published Cabinet Officer Reports and Officer Recommendations, committee amendments, and council seat majority math — never a news recap of the dispute.",
  },
  // 5. Brazil Fipe / IBGE / BCB (pt) — quadrissemana IPC + IPCA-15 spread.
  {
    sourceType: "brazil_fipe_pt",
    sourceLanguage: "pt",
    hl: "pt",
    gl: "br",
    match: /fipe|ipc-fipe|quadrissemana|ipca|ibge|bcb\.gov|são paulo.*ipc|ipc.*são paulo/i,
    queries: () => [
      `site:fipe.org.br "IPC-Fipe" "quadrissemana" dezembro OR novembro 2026`,
      `"IPC-Fipe" "1ª quadrissemana" dezembro 2026 São Paulo`,
      `site:agenciadenoticias.ibge.gov.br "IPCA-15" novembro 2026`,
      `site:bcb.gov.br OR site:dadosabertos.bcb.gov.br IPCA-15 7478`,
    ],
    hint:
      "Compute the IPC-Fipe first-four-week (quadrissemana) reading vs the IPCA-15 spread — BCB SGS series 7478 (IPCA-15) and 433 (IPCA) allow an exact spread calculation. Quote the Portuguese release verbatim + English translation.",
  },
  // 6b. FOMC + Bank of Canada speeches / deliberations (en) — dissent math.
  {
    sourceType: "central_bank_speeches",
    sourceLanguage: "en",
    hl: "en",
    gl: "us",
    match:
      /fomc|federal open market|federal reserve|fed funds|powell|fedspeak|dissent|bank of canada|bankofcanada|boc |policy rate|statcan|statistics canada/i,
    queries: (_m, text) => {
      const isBoc = /bank of canada|bankofcanada|\bboc\b|statcan|statistics canada/i.test(text);
      if (isBoc) {
        return [
          `site:bankofcanada.ca speech OR "summary of deliberations" December 2026`,
          `site:bankofcanada.ca governing council rate decision December 2026`,
          `site:statcan.gc.ca "Consumer Price Index" OR "gross domestic product" OR "Labour Force Survey" November 2026`,
        ];
      }
      return [
        `site:federalreserve.gov/newsevents/speech December 2026 FOMC`,
        `site:federalreserve.gov monetarypolicy FOMC minutes dissent vote December`,
        `site:newyorkfed.org OR site:chicagofed.org OR site:stlouisfed.org president speech December 2026`,
        `site:dallasfed.org OR site:atlantafed.org OR site:clevelandfed.org OR site:kansascityfed.org OR site:sanfranciscofed.org president speech December 2026`,
      ];
    },
    hint:
      "Target official Fed/BoC primary records ONLY: federalreserve.gov speech texts + FOMC minutes/dissent history, regional Fed president speeches (voting vs non-voting count math for dissent arithmetic), bankofcanada.ca Summary of Deliberations, and statcan.gc.ca CPI/GDP/LFS releases — quote + meeting-date arithmetic, never a market recap.",
  },
  // 7. National stats offices & parliaments (ja/fr/et/uk/es/zh/ko/he).
  {
    sourceType: "national_stats_and_parliaments",
    sourceLanguage: "en", // resolved per-market via dynamicLanguage
    hl: "en",
    gl: "us",
    dynamicLanguage: true,
    match:
      /esri|mof\.go|法人企業統計|sangiin|shugiin|diet|senat\.fr|assemblée nationale|assemblee-nationale|riigikogu|1037 se|rada\.gov|verkhovna|inegi|inpc|stats\.gov\.cn|ppi|likms|assembly\.go|knesset/i,
    queries: (_m, text) => {
      const q: string[] = [];
      if (/esri|mof\.go|法人企業統計|japan/i.test(text)) {
        // National MoF/ESRI only — exclude regional finance bureaus
        // (lfb/hokkaido/tohoku/kanto/kinki/kyushu/tokai/chugoku/shikoku).
        const jpExcl =
          "-site:lfb.mof.go.jp -site:hokkaido.mof.go.jp -site:tohoku.mof.go.jp " +
          "-site:kanto.mof.go.jp -site:kinki.mof.go.jp -site:kyushu.mof.go.jp " +
          "-site:tokai.mof.go.jp -site:chugoku.mof.go.jp -site:shikoku.mof.go.jp";
        q.push(
          `site:mof.go.jp 法人企業統計調査 資本金 OR 設備投資 2026 ${jpExcl}`,
          `site:esri.cao.go.jp GDP 二次速報 法人企業統計`,
          `site:sangiin.go.jp OR site:shugiin.go.jp 法案 採決`,
        );
      }
      if (/senat|assemblée|assemblee/i.test(text))
        q.push(
          `site:senat.fr séance vote scrutin`,
          `site:assemblee-nationale.fr scrutin amendement vote`,
        );
      if (/riigikogu/i.test(text)) {
        const se = cap(text, /\b(\d{3,5}\s*SE)\b/i);
        q.push(`site:riigikogu.ee${se ? ` "${se}"` : ""} hääletus OR otsus`);
      }
      if (/rada\.gov|verkhovna/i.test(text)) {
        const bill = cap(text, /\b(\d{4,6})\b/);
        q.push(`site:itd.rada.gov.ua${bill ? ` "${bill}"` : ""}`);
      }
      if (/inegi|inpc/i.test(text))
        q.push(`site:inegi.org.mx INPC "primera quincena" noviembre 2026`);
      if (/stats\.gov\.cn|ppi|中国|producer price/i.test(text))
        q.push(`site:stats.gov.cn 2026年11月 工业生产者出厂价格 PPI`);
      if (/likms|assembly\.go|korea/i.test(text))
        q.push(`site:likms.assembly.go.kr 의안 표결`);
      if (/knesset/i.test(text))
        q.push(`site:main.knesset.gov.il הצבעה חוק`);
      if (q.length === 0)
        q.push(
          `official statistics office release ${cap(text, /\b(ESRI|IPCA|INPC|PPI|GDP)\b/i) ?? "index"}`,
        );
      return q;
    },
    hint:
      "Match the market's jurisdiction to its national stats office or parliament site. For Japan ESRI GDP: the MoF 法人企業統計 (Financial Statements of Corporations) Q3 capex revision directly computes the ESRI 2nd-preliminary GDP revision — that reconstruction is the novel analysis. Always quote the original-language line verbatim + English translation + direct official URL.",
  },
];

/**
 * Match a market to a dedicated local-language primary-source plan.
 * Returns null when no recipe applies — the normal query-plan path runs.
 */
export function matchLocalPrimary(
  m: CompetitionMarket,
): LocalPrimaryPlan | null {
  const text = haystack(m);
  for (const r of RECIPES) {
    if (r.match.test(text)) {
      const lang = r.dynamicLanguage
        ? (detectNativeLanguage(m) ?? { lang: "en", hl: "en", gl: "us" })
        : { lang: r.sourceLanguage, hl: r.hl, gl: r.gl };
      return {
        sourceType: r.sourceType,
        sourceLanguage: lang.lang,
        hl: lang.hl,
        gl: lang.gl,
        queries: r.queries(m, text),
        hint: r.hint,
      };
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Jurisdiction language auto-detection — EVERY non-English market gets
// native-language search (Serper hl/gl + SearXNG fallback) even when no
// dedicated recipe matched.
// ---------------------------------------------------------------------------

const JURISDICTION_LANGS: { match: RegExp; lang: string; hl: string; gl: string }[] = [
  { match: /zürich|zurich|germany|bundestag|deutschland|österreich|austria|swiss|switzerland/i, lang: "de", hl: "de", gl: "de" },
  { match: /france|french|senat|assemblée|belgium|belgique/i, lang: "fr", hl: "fr", gl: "fr" },
  { match: /japan|japanese|esri|diet|tokyo/i, lang: "ja", hl: "ja", gl: "jp" },
  { match: /brazil|brasil|fipe|ibge|são paulo/i, lang: "pt", hl: "pt", gl: "br" },
  { match: /mexico|inegi|spain|españa|madrid/i, lang: "es", hl: "es", gl: "mx" },
  { match: /ukraine|ukrainian|rada|kyiv/i, lang: "uk", hl: "uk", gl: "ua" },
  { match: /estonia|riigikogu|tallinn/i, lang: "et", hl: "et", gl: "ee" },
  { match: /korea|korean|seoul/i, lang: "ko", hl: "ko", gl: "kr" },
  { match: /israel|knesset|jerusalem/i, lang: "he", hl: "iw", gl: "il" },
  { match: /slovenia|ljubljana/i, lang: "sl", hl: "sl", gl: "si" },
  { match: /china|chinese|beijing|stats\.gov\.cn/i, lang: "zh", hl: "zh-cn", gl: "cn" },
  { match: /netherlands|dutch|amsterdam|tweede kamer/i, lang: "nl", hl: "nl", gl: "nl" },
  { match: /italy|italian|rome|milano/i, lang: "it", hl: "it", gl: "it" },
  { match: /poland|polish|warsaw|sejm/i, lang: "pl", hl: "pl", gl: "pl" },
];

/**
 * Detect a market's jurisdiction language for native-language search params.
 * Returns null for English-jurisdiction markets (US/UK/CA/AU default).
 */
export function detectNativeLanguage(
  m: CompetitionMarket,
): { lang: string; hl: string; gl: string } | null {
  const text = haystack(m);
  for (const j of JURISDICTION_LANGS) {
    if (j.match.test(text)) return { lang: j.lang, hl: j.hl, gl: j.gl };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Source-language inference — stamps c.sourceLanguage from REAL signals
// (script in the fetched text, URL TLD/known domain) instead of the
// market's jurisdiction guess, which wrongly tagged English articles on
// foreign institutions (al-monitor on the Knesset is "en", not "he").
// ---------------------------------------------------------------------------

const ENGLISH_DOMAINS =
  /(^|\.)(al-monitor\.com|jpost\.com|timesofisrael\.com|reuters\.com|bbc\.(?:co\.uk|com)|github\.com|apnews\.com|theguardian\.com|haaretz\.com)$/i;

/** English-edition hosts/paths override the TLD (en.yna.co.kr, /en/ paths). */
const EN_EDITION_RE = /(^|\.)en\.|\/en(?:\/|$)/i;

const TLD_LANGS: [RegExp, string][] = [
  [/\.il$/i, "he"],
  [/\.jp$/i, "ja"],
  [/\.kr$/i, "ko"],
  [/\.cn$/i, "zh"],
  [/\.fr$/i, "fr"],
  [/\.(?:de|at|ch)$/i, "de"],
  [/\.ee$/i, "et"],
  [/\.ua$/i, "uk"],
  [/\.br$/i, "pt"],
  [/\.(?:mx|es)$/i, "es"],
  [/\.nl$/i, "nl"],
  [/\.it$/i, "it"],
  [/\.pl$/i, "pl"],
  [/\.si$/i, "sl"],
];

/**
 * Infer the language of a cited source: non-Latin script in the fetched
 * text wins first (Hebrew/Japanese/Korean/Cyrillic/CJK), then the URL's
 * TLD / known domain, then fallbackLang, finally "en". English-edition
 * domains and ASCII text always resolve to "en".
 */
export function inferSourceLanguage(
  url: string | null | undefined,
  text?: string | null,
  fallbackLang?: string | null,
): string {
  const t = (text ?? "").slice(0, 5000);
  // Script detection — a page rendered in a non-Latin script is the
  // strongest signal and beats any TLD.
  if (/[\u0590-\u05FF]/.test(t)) return "he";
  if (/[\u3040-\u30FF]/.test(t)) return "ja";
  if (/[\uAC00-\uD7AF]/.test(t)) return "ko";
  if (/[\u0400-\u04FF]/.test(t)) return "uk";
  // Kanji-only text is ambiguous (Japanese vs Chinese) — the URL's TLD
  // disambiguates: .jp hosts are Japanese, everything else is Chinese.
  if (/[\u4E00-\u9FFF]/.test(t)) {
    try {
      const h = url ? new URL(url).hostname.toLowerCase() : "";
      return h.endsWith(".jp") ? "ja" : "zh";
    } catch {
      return "zh";
    }
  }

  let host = "";
  let pathname = "";
  try {
    const u = url ? new URL(url) : null;
    host = u?.hostname.toLowerCase() ?? "";
    pathname = u?.pathname.toLowerCase() ?? "";
  } catch {
    host = "";
  }
  // English-edition hosts/paths and known English outlets on a foreign
  // TLD (en.yna.co.kr, /en/ paths, al-monitor/jpost) are still English
  // evidence when the body is ASCII/English.
  const mostlyAscii = t.length === 0 || /^[\x00-\x7F\s]*$/.test(t);
  if (
    mostlyAscii &&
    (ENGLISH_DOMAINS.test(host) ||
      EN_EDITION_RE.test(host) ||
      EN_EDITION_RE.test(pathname))
  ) {
    return "en";
  }
  for (const [re, lang] of TLD_LANGS) {
    if (re.test(host)) return lang;
  }
  return fallbackLang ?? "en";
}
