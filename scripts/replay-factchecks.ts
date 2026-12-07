// One-off replay: run the FIXED 6-check runFactChecks over the post-rebuild
// VPS candidates snapshot (sqlite .backup copied to /tmp/replay.sqlite).
import Database from "better-sqlite3";
import { DelphiDb } from "../src/db/sqlite.js";
import { runFactChecks } from "../src/pipeline/factChecks.js";
import type { CompetitionMarket } from "../src/types.js";

const DB_PATH = process.argv[2] ?? "/tmp/replay.sqlite";
const SINCE = process.argv[3] ?? "2026-12-06T09:00:37";

const raw = new Database(DB_PATH, { readonly: true });
const db = new DelphiDb(DB_PATH);

// Lexical stand-in for the live decisions matcher — deterministic replay of
// the 5 zero-cost checks + a reported criteria score (real matcher = LLM).
const STOP = new Set(
  "the will for and with that this from per utc wat dec yes not any all its was are has have been than then them they their there when what which who whom how why can could should would may might must shall".split(" "),
);
function lexicalCriteria(input: {
  market: CompetitionMarket;
  candidate: { claim?: string | null; note?: string | null };
}): number {
  const text = `${input.candidate.claim ?? ""} ${input.candidate.note ?? ""}`.toLowerCase();
  const q = `${input.market.question} ${input.market.resolutionCriteria}`.toLowerCase();
  const toks = [...new Set(q.match(/[a-z0-9.]{3,}/g) ?? [])].filter(
    (t) => !STOP.has(t) && !/^\d+$/.test(t),
  );
  if (!toks.length) return 0.5;
  const hit = toks.filter((t) => text.includes(t)).length;
  return Math.min(1, hit / Math.max(6, Math.round(toks.length * 0.4)));
}

const rows = raw
  .prepare(
    `SELECT id, market_address, claim, direction, source_url, source_title, note,
            status, block_reason, source_type, created_at
     FROM candidates WHERE created_at >= ? ORDER BY id`,
  )
  .all(SINCE) as Record<string, unknown>[];

const failCounts: Record<string, number> = {};
let pass = 0;
const out: string[] = [];

for (const r of rows) {
  const market = db.getMarket(r.market_address as string) as CompetitionMarket | null;
  if (!market) {
    out.push(`#${r.id} NO MARKET ${r.market_address}`);
    continue;
  }
  const candidate = {
    claim: r.claim as string,
    dateUtc: r.created_at as string, // proxy: candidate discovered post-listing
    direction: (r.direction as "yes" | "no" | null) ?? "yes",
    sourceUrl: r.source_url as string,
    sourceType: r.source_type as string,
    note: r.note as string,
  };
  const crit = lexicalCriteria({ market, candidate });
  const res = await runFactChecks(
    {
      db,
      matchCriteria: async () => crit,
      mainstreamHeadlines: async () => [],
    },
    market,
    candidate,
  );
  for (const f of res.failed) failCounts[f] = (failCounts[f] ?? 0) + 1;
  if (res.pass) pass++;
  const ghDeep =
    /github\.com\/[^/]+\/[^/]+\/?$/.test(candidate.sourceUrl ?? "")
      ? (() => {
          const m = /#(\d+)/.exec(candidate.claim ?? "");
          const tag = /\bv?\d+\.\d+(?:\.\d+)?\b/.exec(candidate.claim ?? "");
          return m
            ? `${candidate.sourceUrl!.replace(/\/$/, "")}/issues/${m[1]}`
            : tag
              ? `${candidate.sourceUrl!.replace(/\/$/, "")}/releases/tag/${tag[0]}`
              : null;
        })()
      : null;
  let deep = "";
  if (ghDeep) {
    const resDeep = await runFactChecks(
      { db, matchCriteria: async () => crit, mainstreamHeadlines: async () => [] },
      market,
      { ...candidate, sourceUrl: ghDeep },
    );
    deep = ` | deepURL ${ghDeep} -> ${resDeep.pass ? "PASS" : "FAIL:" + resDeep.failed.join("+")}`;
  }
  out.push(
    `#${r.id} ${res.pass ? "PASS" : "FAIL:" + res.failed.join("+")} ` +
      `crit=${crit.toFixed(2)} [${market.question.slice(0, 52)}] ` +
      `${(candidate.sourceUrl ?? "").slice(0, 62)} | ${(candidate.claim ?? "").slice(0, 70)}${deep}`,
  );
}

console.log(`=== REPLAY ${rows.length} candidates since ${SINCE} ===`);
console.log(`PASS=${pass} FAIL=${rows.length - pass}`);
console.log("=== fail counts per check ===");
for (const [k, v] of Object.entries(failCounts).sort((a, b) => b[1] - a[1])) {
  console.log(`${k}: ${v}`);
}
console.log("=== per candidate ===");
for (const line of out) console.log(line);
