import type { CompetitionMarket, OfficialApiResult } from "../../types.js";
import { getJson, round2, writeCsv } from "../apiHelpers.js";

// ---------------------------------------------------------------------------
// Software release recipe — open milestones, release blockers, branches,
// release cadence math, and version-specific issue/PR tracking.
// ---------------------------------------------------------------------------

const GITHUB_PATTERNS: { match: RegExp; owner: string; repo: string }[] = [
  { match: /\bgo\s+1\.\d+|go\.dev|golang\/go/i, owner: "golang", repo: "go" },
  { match: /\bkubernetes\b/i, owner: "kubernetes", repo: "kubernetes" },
  { match: /\boven-sh\/bun\b|\bbun-v\d/i, owner: "oven-sh", repo: "bun" },
  { match: /\bnode\.?js\b|nodejs\.org/i, owner: "nodejs", repo: "node" },
];

export interface ReleaseRepoParams {
  owner: string;
  repo: string;
  version: string | null;
}

export function matchSoftwareRelease(m: CompetitionMarket): ReleaseRepoParams | null {
  const text = `${m.question}\n${m.resolutionCriteria}\n${(m.dataSources ?? []).join("\n")}`;
  let owner: string | null = null;
  let repo: string | null = null;
  const gh = /github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)/.exec(text);
  if (gh) {
    owner = gh[1];
    repo = gh[2];
  } else {
    for (const p of GITHUB_PATTERNS) {
      if (p.match.test(text)) {
        owner = p.owner;
        repo = p.repo;
        break;
      }
    }
  }
  if (!owner || !repo) return null;
  const version = /\bv?(\d+\.\d+(?:\.\d+)?)\b/.exec(m.question)?.[1] ?? null;
  return { owner, repo, version };
}

function median(nums: number[]): number | null {
  if (!nums.length) return null;
  const s = [...nums].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

// ---------------------------------------------------------------------------
// Named official release pages — when a market's question or dataSources
// names a specific release URL/index, verify the target version on THAT
// page directly. A milestone/issue/tag elsewhere never substitutes.
// ---------------------------------------------------------------------------

/** HTTP(S) URLs named in the market's question/criteria/dataSources. */
export function namedReleaseUrls(m: CompetitionMarket): string[] {
  const text = `${m.question}\n${m.resolutionCriteria}\n${(m.dataSources ?? []).join("\n")}`;
  const out: string[] = [];
  const push = (url: string) => {
    try {
      new URL(url);
      if (!out.includes(url)) out.push(url);
    } catch {
      /* ignore unparseable */
    }
  };
  for (const hit of text.matchAll(/https?:\/\/[^\s)"'<>|]+/g)) {
    push(hit[0].replace(/[.,;]+$/, ""));
  }
  // Bare host/path tokens (live questions often drop the scheme); the
  // `\.[a-z]{2,}` TLD requirement excludes decimal versions like "1.27.5/x".
  for (const hit of text.matchAll(
    /\b((?:[a-z0-9-]+\.)+[a-z]{2,}\/[\w.~:/?#[\]@!$&'()*+,;=%-]*)/gi,
  )) {
    push(`https://${hit[1].replace(/[.,;:)\]?]+$/, "")}`);
  }
  return out;
}

function semverNums(v: string): number[] {
  return v
    .replace(/^[a-z-]*v?/i, "")
    .split(".")
    .map((n) => Number(n));
}

function semverGte(a: number[], b: number[]): boolean {
  for (let i = 0; i < 3; i++) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    if (x !== y) return x > y;
  }
  return true;
}

const PAGE_DATE_RE =
  /\b20\d{2}-\d{2}-\d{2}(?:T[\d:.]+Z?)?\b|\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+\d{1,2},?\s+20\d{2}\b|\b\d{1,2}\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?,?\s+20\d{2}\b/gi;

/**
 * Scan fetched page text/JSON for the target version (or a qualifying
 * higher one) together with a release date in the same entry/context.
 * Returns the matching version, its date, and the verbatim context line.
 */
export function findVersionOnReleasePage(
  text: string,
  targetVersion: string,
  orLater: boolean,
): { version: string; dateIso: string; entry: string } | null {
  const targetNums = semverNums(targetVersion);
  const versionOk = (tok: string): boolean => {
    const nums = semverNums(tok);
    return orLater
      ? semverGte(nums, targetNums)
      : nums.length === targetNums.length && nums.every((n, i) => n === targetNums[i]);
  };
  // JSON release indexes: object rows carrying version + date fields.
  try {
    const data = JSON.parse(text) as unknown;
    const rows: unknown[] = Array.isArray(data)
      ? data
      : (Object.values(data as Record<string, unknown>).find(Array.isArray) as
          | unknown[]
          | undefined) ?? [];
    for (const row of rows) {
      if (!row || typeof row !== "object") continue;
      const blob = JSON.stringify(row);
      const vTok = /\b[a-z]{0,6}-?v?\d+\.\d+\.\d+\b/i.exec(blob)?.[0];
      PAGE_DATE_RE.lastIndex = 0;
      const d = PAGE_DATE_RE.exec(blob)?.[0];
      if (vTok && d && versionOk(vTok) && Number.isFinite(Date.parse(d))) {
        return {
          version: vTok,
          dateIso: new Date(Date.parse(d)).toISOString().slice(0, 10),
          entry: blob.slice(0, 400),
        };
      }
    }
    if (rows.length) return null; // JSON parsed, no qualifying row
  } catch {
    /* not JSON — fall through to text scan */
  }
  // Text/HTML scan: a version token with a date in the surrounding window.
  for (const m of text.matchAll(/\b[a-z]{0,6}-?v?\d+\.\d+\.\d+\b/gi)) {
    if (!versionOk(m[0])) continue;
    const idx = m.index ?? 0;
    const ctx = text.slice(
      Math.max(0, idx - 160),
      Math.min(text.length, idx + m[0].length + 160),
    );
    PAGE_DATE_RE.lastIndex = 0;
    const d = PAGE_DATE_RE.exec(ctx)?.[0];
    if (d && Number.isFinite(Date.parse(d))) {
      return {
        version: m[0],
        dateIso: new Date(Date.parse(d)).toISOString().slice(0, 10),
        entry: ctx.replace(/\s+/g, " ").trim().slice(0, 400),
      };
    }
  }
  return null;
}

/** Fetch a named official release page and check it for the target version. */
async function checkOfficialReleasePage(
  url: string,
  targetVersion: string,
  orLater: boolean,
): Promise<{ version: string; dateIso: string; entry: string } | null> {
  const res = await fetch(url, {
    signal: AbortSignal.timeout(20_000),
    headers: { "user-agent": "delphi-evidence-agent/1.0" },
  }).catch(() => null);
  if (!res?.ok) return null;
  const body = await res.text().catch(() => "");
  if (!body) return null;
  return findVersionOnReleasePage(body.slice(0, 1_500_000), targetVersion, orLater);
}

export async function fetchSoftwareRelease(
  m: CompetitionMarket,
  p: ReleaseRepoParams,
  dir: string,
): Promise<OfficialApiResult[]> {
  const base = `https://api.github.com/repos/${p.owner}/${p.repo}`;
  const [milestones, releases, blockers, branches, versionIssues] = await Promise.all([
    getJson<{ title: string; due_on: string | null; open_issues: number; closed_issues: number; number: number }[]>(
      `${base}/milestones?state=open&per_page=10`,
    ).catch(() => []),
    getJson<{ tag_name: string; published_at: string; name: string }[]>(
      `${base}/releases?per_page=15`,
    ).catch(() => []),
    getJson<{ number: number; title: string; created_at: string; updated_at?: string }[]>(
      `${base}/issues?state=open&labels=release-blocker&per_page=30`,
    ).catch(() => []),
    getJson<{ name: string }[]>(`${base}/branches?per_page=100`)
      .then((bs) => bs.filter((b) => /release|rel-|rel_/i.test(b.name)).map((b) => b.name))
      .catch(() => [] as string[]),
    p.version
      ? getJson<{ items?: { number: number; title: string; state: string; pull_request?: unknown; updated_at?: string; created_at?: string }[] }>(
          `https://api.github.com/search/issues?q=repo:${p.owner}/${p.repo}+${encodeURIComponent(p.version)}+is:open&per_page=10`,
        )
          .then((r) => (r.items ?? []).sort(
            (a, b) =>
              Date.parse(b.updated_at ?? b.created_at ?? "") -
              Date.parse(a.updated_at ?? a.created_at ?? ""),
          ))
          .catch(() => [] as { number: number; title: string; state: string; pull_request?: unknown; updated_at?: string; created_at?: string }[])
      : Promise.resolve([] as { number: number; title: string; state: string; pull_request?: unknown; updated_at?: string; created_at?: string }[]),
  ]);

  // --- release cadence -------------------------------------------------------
  // Some repos (e.g. golang/go) publish only git tags, never GitHub Releases.
  // Fall back to the target version family via git/matching-refs + commit dates
  // (bounded to 12 lookups) — /tags paginates oldest-first and is useless here.
  let tagDates: { tag: string; at: number }[] = [];
  let targetTagExists: boolean | null = null;
  let targetTagAt: number | null = null;
  let targetTagName: string | null = null;
  if (releases.length && p.version) {
    // Repos with GitHub Releases (kubernetes, bun): check the release list
    // for the exact target tag ("v1.37.4", "bun-v1.4.6", "1.4.6").
    const vRe = new RegExp(
      `(^|[^0-9])v?${p.version.replace(/\./g, "\\.")}$`,
      "i",
    );
    const hit = releases.find((r) => vRe.test(r.tag_name));
    targetTagExists = hit !== undefined;
    targetTagAt = hit ? Date.parse(hit.published_at) : null;
    targetTagName = hit?.tag_name ?? null;
  }
  if (!releases.length && p.version) {
    const mm = /^(\d+)\.(\d+)/.exec(p.version);
    if (mm) {
      const prefixes =
        p.owner === "golang" && p.repo === "go"
          ? [`go${mm[1]}.${mm[2]}`]
          : [`v${mm[1]}.${mm[2]}`, `${mm[1]}.${mm[2]}`];
      let refs: { ref: string; object: { sha: string } }[] = [];
      for (const px of prefixes) {
        refs = await getJson<{ ref: string; object: { sha: string } }[]>(
          `${base}/git/matching-refs/tags/${px}`,
        ).catch(() => [] as { ref: string; object: { sha: string } }[]);
        if (refs.length) break;
      }
      const names = refs.map((r) => r.ref.split("/").pop()!);
      const targetTag = p.owner === "golang" ? `go${p.version}` : `v${p.version}`;
      targetTagName =
        names.find((n) => n === targetTag || n === p.version) ?? null;
      targetTagExists = targetTagName !== null;
      const stable = refs.filter((r) =>
        /\d+\.\d+\.\d+$/.test(r.ref.split("/").pop() ?? ""),
      );
      tagDates = (
        await Promise.all(
          stable.slice(0, 12).map((r) =>
            getJson<{ commit: { committer: { date: string } } }>(
              `${base}/commits/${r.object.sha}`,
            )
              .then((c) => ({
                tag: r.ref.split("/").pop()!,
                at: Date.parse(c.commit.committer.date),
              }))
              .catch(() => null),
          ),
        )
      ).filter((d): d is { tag: string; at: number } => d !== null && Number.isFinite(d.at));
      targetTagAt =
        tagDates.find((d) => d.tag === targetTagName)?.at ?? null;
    }
  }
  const dates = (
    releases.length
      ? releases.map((r) => ({ tag: r.tag_name, at: Date.parse(r.published_at) }))
      : tagDates
  )
    .filter((r) => Number.isFinite(r.at))
    .sort((a, b) => a.at - b.at);
  const gaps: number[] = [];
  for (let i = 1; i < dates.length; i++) {
    gaps.push((dates[i].at - dates[i - 1].at) / 86_400_000);
  }
  const meanGap = gaps.length ? gaps.reduce((a, b) => a + b, 0) / gaps.length : null;
  const medGap = median(gaps);
  const minGap = gaps.length ? Math.min(...gaps) : null;
  const lastReleaseAt = dates.length ? dates[dates.length - 1].at : null;
  const daysSinceLast = lastReleaseAt !== null ? (Date.now() - lastReleaseAt) / 86_400_000 : null;

  // Deadline comes strictly from the market's own close/cutoff timestamps —
  // question text can carry past window-start dates that produce bogus
  // negative "until market deadline" values.
  const deadlineMs = Number.isFinite(Date.parse(m.closesAt))
    ? Date.parse(m.closesAt)
    : Date.parse(m.evidenceCutoffAt);
  const deadline = Number.isFinite(deadlineMs) ? new Date(deadlineMs) : null;
  const daysToDeadline = deadline
    ? (deadlineMs - Date.now()) / 86_400_000
    : null;

  let nodeRows: (string | number)[][] = [];
  if (p.owner === "nodejs" && p.repo === "node") {
    const dist = await getJson<{ version: string; date: string; lts: string | false }[]>(
      "https://nodejs.org/dist/index.json",
    ).catch(() => []);
    nodeRows = dist.slice(0, 12).map((d) => [d.version, d.date, String(d.lts)]);
  }

  const msSummary = milestones
    .map(
      (ms) =>
        `milestone "${ms.title}" due ${ms.due_on ?? "n/a"} open=${ms.open_issues} closed=${ms.closed_issues} https://github.com/${p.owner}/${p.repo}/milestone/${ms.number}`,
    )
    .join("; ");
  const versionSummary =
    p.version !== null
      ? ` ${versionIssues.length} open issue(s)/PR(s) mention ${p.version}: ` +
        (versionIssues
          .slice(0, 5)
          .map(
            (i) =>
              `#${i.number} ${i.title} https://github.com/${p.owner}/${p.repo}/${i.pull_request ? "pull" : "issues"}/${i.number}`,
          )
          .join("; ") || "none")
      : "";

  // Cite the exact PR/issue/milestone/release URL — never the bare repo root,
  // so the fact check sees a dated primary event rather than a generic page.
  const top = versionIssues[0] as
    | { number: number; pull_request?: unknown; updated_at?: string; created_at?: string }
    | undefined;
  const deepSourceUrl =
    targetTagExists === true && targetTagName
      ? `https://github.com/${p.owner}/${p.repo}/releases/tag/${targetTagName}`
      : top
        ? `https://github.com/${p.owner}/${p.repo}/${top.pull_request ? "pull" : "issues"}/${top.number}`
        : milestones.length > 0
          ? `https://github.com/${p.owner}/${p.repo}/milestone/${milestones[0].number}`
          : dates.length > 0
            ? `https://github.com/${p.owner}/${p.repo}/releases/tag/${dates.at(-1)!.tag}`
            : `https://github.com/${p.owner}/${p.repo}`;
  const deepUpdatedAt = top?.updated_at ?? top?.created_at;

  // --- CSV: pipeline summary rows 1-10, then newest releases first ----------
  const summaryRows: (string | number | null)[][] = [
    ["pipeline_summary", "last_release", dates.at(-1)?.tag ?? "", lastReleaseAt ? new Date(lastReleaseAt).toISOString() : "", `days_since_last=${daysSinceLast !== null ? round2(daysSinceLast) : "?"}`],
    ["pipeline_summary", "cadence_days", `mean=${meanGap !== null ? round2(meanGap) : "?"}`, `median=${medGap !== null ? round2(medGap) : "?"}`, `min=${minGap !== null ? round2(minGap) : "?"}`],
    ["pipeline_summary", "deadline", deadline?.toISOString() ?? "", `days_remaining=${daysToDeadline !== null ? round2(daysToDeadline) : "?"}`, `open_blockers=${blockers.length}`],
    ...(targetTagExists !== null
      ? [
          [
            "pipeline_summary",
            "target_version_tag",
            p.version ?? "",
            targetTagExists ? "TAG EXISTS" : "tag not yet created",
            targetTagExists ? "release tagged upstream" : "release not yet tagged",
          ] as (string | number | null)[],
        ]
      : []),
    ["pipeline_summary", "release_branches", branches.slice(0, 5).join("|"), "", `${branches.length} release branches`],
    ...versionIssues.slice(0, 6).map(
      (i): (string | number | null)[] => ["version_issue", `#${i.number}`, i.state, "", i.title],
    ),
    ...milestones.slice(0, 4).map(
      (ms): (string | number | null)[] => ["milestone", ms.title, `open=${ms.open_issues}`, `closed=${ms.closed_issues}`, `due=${ms.due_on ?? "n/a"}`],
    ),
  ];
  const releaseRows = [...dates].reverse().map((d, i, arr): (string | number | null)[] => {
    const prev = arr[i + 1];
    return [
      "release",
      d.tag,
      new Date(d.at).toISOString(),
      prev ? round2((d.at - prev.at) / 86_400_000) : "",
      "",
    ];
  });
  const csvPath = writeCsv(
    dir,
    `github_${p.owner}_${p.repo}_releases`,
    ["row_type", "item", "value_or_date", "aux", "note"],
    [...summaryRows, ...releaseRows],
  );
  if (versionIssues.length && p.version) {
    writeCsv(
      dir,
      `github_${p.owner}_${p.repo}_${p.version}_issues`,
      ["number", "state", "title"],
      versionIssues.map((i) => [i.number, i.state, i.title]),
    );
  }
  if (nodeRows.length) {
    writeCsv(dir, "nodejs_dist_index", ["version", "date", "lts"], nodeRows);
  }

  // Named official release page — when the market names a specific release
  // URL/index, verify the target version on THAT page directly. A hit
  // produces the exact page URL + verbatim entry + the real release date;
  // a miss (page fetched, version absent) means contextOnly for good —
  // milestone/issue/tag activity can never substitute for the release feed.
  const orLater =
    /\bor\s+(?:later|higher|newer)|>=|≥|at\s+least/i.test(
      `${m.question} ${m.resolutionCriteria}`,
    );
  const namedUrls = p.version ? namedReleaseUrls(m) : [];
  let officialHit:
    | { url: string; version: string; dateIso: string; entry: string }
    | null = null;
  if (p.version && namedUrls.length) {
    for (const u of namedUrls.slice(0, 2)) {
      const hit = await checkOfficialReleasePage(u, p.version, orLater).catch(
        () => null,
      );
      if (hit) {
        officialHit = { url: u, ...hit };
        break;
      }
    }
  }
  const namedPageChecked = namedUrls.length > 0;
  const officialNotFound = namedPageChecked && officialHit === null;

  // Fresh-change gate: the pipeline state is only a submittable EVENT when
  // the target version appeared on the official page/tag after the market
  // opened, or a blocker/version item changed within the last 30 minutes.
  // Otherwise it's static "no release yet + cadence math" context —
  // never auto-injected.
  const FRESH_MS = 30 * 60 * 1000;
  const nowMs = Date.now();
  const listedMs = Date.parse(m.listedAt);
  const officialHitAt = officialHit ? Date.parse(officialHit.dateIso) : null;
  const hasFreshChange =
    (officialHit !== null &&
      (officialHitAt === null ||
        !Number.isFinite(listedMs) ||
        officialHitAt > listedMs)) ||
    (targetTagExists === true &&
      (targetTagAt === null ||
        !Number.isFinite(listedMs) ||
        targetTagAt > listedMs)) ||
    [...blockers, ...versionIssues].some((i) => {
      const ts = Date.parse(i.updated_at ?? i.created_at ?? "");
      return Number.isFinite(ts) && nowMs - ts <= FRESH_MS;
    });

  return [
    {
      fetcher: "software-release-pipeline",
      title: `${p.owner}/${p.repo} release pipeline state`,
      summary:
        (officialHit
          ? `Official release page ${officialHit.url} lists ${officialHit.version} released ${officialHit.dateIso}: "${officialHit.entry}" `
          : officialNotFound
            ? `Target version ${p.version} NOT listed on the named official release page(s) ${namedUrls.slice(0, 2).join(", ")} as of fetch — absence only, not proof. `
            : "") +
        `${dates.length} recent ${releases.length ? "releases" : "release tags"}; cadence mean=${meanGap !== null ? round2(meanGap) : "?"}, median=${medGap !== null ? round2(medGap) : "?"}, min=${minGap !== null ? round2(minGap) : "?"} days. ` +
        `Last release ${dates.at(-1)?.tag ?? "n/a"} ${daysSinceLast !== null ? `${round2(daysSinceLast)}d ago` : ""}` +
        (targetTagExists !== null
          ? `; target version ${p.version} tag ${targetTagExists ? "ALREADY EXISTS" : "not yet created"}`
          : "") +
        (daysToDeadline !== null ? `; ${round2(daysToDeadline)}d until market deadline` : "") +
        `. ${blockers.length} open release-blocker(s); ${branches.length} release branch(es) (${branches.slice(0, 3).join(", ") || "none"}). ` +
        `${msSummary || "No open milestones."}` +
        versionSummary,
      sourceUrl: officialHit?.url ?? deepSourceUrl,
      publisher: "GitHub API",
      retrievedAtUtc: new Date().toISOString(),
      sourceUpdatedAtUtc: officialHit
        ? new Date(Date.parse(officialHit.dateIso)).toISOString()
        : targetTagExists === true
          ? targetTagAt !== null
            ? new Date(targetTagAt).toISOString()
            : undefined
          : (deepUpdatedAt ??
            (lastReleaseAt !== null
              ? new Date(lastReleaseAt).toISOString()
              : undefined)),
      contextOnly: officialNotFound ? true : !hasFreshChange || undefined,
      csvPath,
      mathSummary:
        `cadence mean=${meanGap !== null ? round2(meanGap) : "n/a"}, median=${medGap ?? "n/a"}, min=${minGap !== null ? round2(minGap) : "n/a"}d` +
        `; days_since_last=${daysSinceLast !== null ? round2(daysSinceLast) : "n/a"}; days_to_deadline=${daysToDeadline !== null ? round2(daysToDeadline) : "n/a"}; blockers=${blockers.length}` +
        (p.version ? `; open items mentioning ${p.version}: ${versionIssues.length}` : ""),
    },
  ];
}
