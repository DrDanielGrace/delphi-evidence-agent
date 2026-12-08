import { readFileSync } from "node:fs";
import type { Config } from "../config/env.js";
import type { DelphiDb, PendingApprovalRow } from "../db/sqlite.js";
import type { DelphiEvidenceClient } from "../delphi/client.js";
import { buildAlertEmbed, buildSubmissionEmbed, DiscordNotifier } from "../notify/discord.js";
import {
  formatAlertHtml,
  formatApprovalRequestHtml,
  TelegramNotifier,
} from "../notify/telegram.js";
import { deadMarketBlockReason, rebuildFreshBeforeSubmit } from "./researcher.js";
import {
  applyJudgeReadability,
  sanitizeSubmitLinksAndFiles,
} from "../sources/judgeReadability.js";
import { candidateIdempotencyKey } from "../utils/idempotency.js";
import {
  approvalCardKeyboard,
  formatApprovalCardV2,
  formatApprovalResolvedHtml,
  uiV2Enabled,
} from "../notify/uiV2.js";
import type { Direction, ScoreCandidate } from "../types.js";

export interface ApprovalDeps {
  db: DelphiDb;
  cfg: Config;
  delphi?: DelphiEvidenceClient;
  discord?: DiscordNotifier;
  telegram?: TelegramNotifier;
  deepseek?: import("../llm/deepseek.js").DeepSeekClient;
  router?: import("../llm/providerRouter.js").ProviderRouter;
}

/**
 * Attack Engine: AUTO-SUBMIT is the default. Human approval only applies
 * when Daniel manually re-arms it (/approve_on) or the safety tripwires set
 * auto_submit_paused (checked separately via autoSubmitAllowed).
 */
export const APPROVAL_TTL_MS = 45 * 60 * 1000;

export function requiresHumanApproval(db: DelphiDb): boolean {
  return db.getState("approval_mode") === "1";
}

/**
 * Queue a candidate for human approval: insert the pending_approvals row and
 * send the Telegram inline-keyboard request. Returns the approval id.
 */
export async function requestApproval(
  deps: ApprovalDeps,
  a: {
    candidateId: number;
    marketAddress: string;
    marketQuestion: string;
    marketUrl: string;
    direction: Direction;
    note: string;
    summary?: string;
    links: string[];
    filePath?: string;
    dsScore: ScoreCandidate;
    soScore?: ScoreCandidate | null;
    soProvider?: string | null;
    sourceType?: string | null;
    /** 🟡 Borderline hold — missed auto-submit narrowly, needs Daniel's call. */
    borderline?: boolean;
  },
): Promise<number> {
  // Proven-$0 source guard — same source type/host already judged $0 on this
  // market; never propose it to Daniel again.
  if (
    deps.db.hasZeroPaySameSource(a.marketAddress, a.sourceType, a.links[0])
  ) {
    return 0;
  }
  const id = deps.db.insertPendingApproval({
    candidateId: a.candidateId,
    marketAddress: a.marketAddress,
    direction: a.direction,
    note: a.note,
    summary: a.summary,
    links: a.links,
    filePath: a.filePath,
    dsScore: a.dsScore,
    soScore: a.soScore ?? undefined,
    soProvider: a.soProvider ?? undefined,
    expiresAt: new Date(Date.now() + APPROVAL_TTL_MS).toISOString(),
  });

  const market = deps.db.getMarket(a.marketAddress);
  const useV2 = uiV2Enabled();
  const html = useV2
    ? formatApprovalCardV2({
        approvalId: id,
        question: a.marketQuestion,
        direction: a.direction,
        oddsYes: market?.odds.yes ?? null,
        ourProbYes: a.dsScore.ourProbYes ?? null,
        keyFact: (a.summary ?? a.note).slice(0, 140),
        sourceUrl: a.links[0] ?? null,
        sourceLanguage: null,
        quality: a.soScore?.overall ?? a.dsScore.overall,
        potUsd: market ? Number(market.potsRemaining.judgement) / 1e6 : null,
      })
    : formatApprovalRequestHtml({
        approvalId: id,
        question: a.marketQuestion,
        marketUrl: a.marketUrl,
        direction: a.direction,
        keyFact: (a.summary ?? a.note).slice(0, 240),
        dsOverall: a.dsScore.overall,
        soOverall: a.soScore?.overall,
        soProvider: a.soProvider ?? undefined,
        minutesLeft: 45,
        borderline: a.borderline,
      });
  const keyboard = useV2
    ? approvalCardKeyboard(id)
    : [
        [
          { text: "✅ Approve", callback_data: `approve:${id}` },
          { text: "⏭ Skip", callback_data: `skip:${id}` },
        ],
      ];
  const messageId = await deps.telegram
    ?.sendWithKeyboard(html, keyboard)
    .catch(() => null);
  if (messageId) deps.db.setApprovalTelegramMessageId(id, messageId);
  return id;
}

/**
 * Telegram callback entry point — "approve:<id>" re-checks entry-state +
 * limits, submits live, posts the yellow Discord card; "skip:<id>" just
 * marks it skipped.
 */
export async function handleApprovalCallback(
  deps: ApprovalDeps,
  data: string,
): Promise<void> {
  // UI v2: "📄 Full note" / "📄 Hide note" toggles the expandable blockquote
  // on the card in place — no new message.
  const em = /^(expand|collapse):(\d+)$/.exec(data);
  if (em && deps.telegram) {
    const approval = deps.db.getPendingApproval(Number(em[2]));
    if (!approval?.telegramMessageId) return;
    const market = deps.db.getMarket(approval.marketAddress);
    const html = formatApprovalCardV2({
      approvalId: approval.id,
      question: market?.question ?? approval.marketAddress,
      direction: approval.direction ?? "?",
      oddsYes: market?.odds.yes ?? null,
      ourProbYes: approval.dsScore?.ourProbYes ?? null,
      keyFact: (approval.summary ?? approval.note ?? "").slice(0, 140),
      sourceUrl: approval.links[0] ?? null,
      sourceLanguage: null,
      quality: approval.soScore?.overall ?? approval.dsScore?.overall ?? 0,
      potUsd: market ? Number(market.potsRemaining.judgement) / 1e6 : null,
      note: approval.note,
      expanded: em[1] === "expand",
    });
    await deps.telegram
      .editMessageText(
        approval.telegramMessageId,
        html,
        approvalCardKeyboard(approval.id, em[1] === "expand"),
      )
      .catch(() => false);
    return;
  }

  const m = /^(approve|skip):(\d+)$/.exec(data);
  if (!m) return;
  const action = m[1];
  const id = Number(m[2]);
  const approval = deps.db.getPendingApproval(id);
  // `held` approvals remain actionable indefinitely until the market's
  // evidence cutoff passes.
  if (!approval || (approval.status !== "pending" && approval.status !== "held"))
    return;

  if (action === "skip") {
    deps.db.setApprovalStatus(id, "skipped");
    if (approval.candidateId) {
      deps.db.updateCandidateStatus(approval.candidateId, "skipped");
    }
    // UI v2: edit the card in place, buttons removed.
    if (uiV2Enabled() && approval.telegramMessageId) {
      const question = deps.db.getMarket(approval.marketAddress)?.question ?? approval.marketAddress;
      await deps.telegram
        ?.editMessageText(approval.telegramMessageId, formatApprovalResolvedHtml("skip", question))
        .catch(() => false);
    } else {
      await deps.telegram
        ?.sendUrgent(`⏭ Approval #${id} skipped.`)
        .catch(() => false);
    }
    return;
  }

  const submitted = await submitApproved(deps, approval);
  deps.db.setApprovalStatus(id, submitted ? "approved_submitted" : "approve_failed");
  if (uiV2Enabled() && approval.telegramMessageId) {
    const question = deps.db.getMarket(approval.marketAddress)?.question ?? approval.marketAddress;
    await deps.telegram
      ?.editMessageText(
        approval.telegramMessageId,
        formatApprovalResolvedHtml("approve", question) +
          (submitted ? "" : " — submit failed, see alerts"),
      )
      .catch(() => false);
  }
  await deps.telegram
    ?.sendUrgent(
      submitted
        ? `✅ Approval #${id} submitted live.`
        : `⚠️ Approval #${id} could NOT be submitted (see alerts).`,
    )
    .catch(() => false);
}

const SUBMIT_MAX_ITEMS = 3;

async function submitApproved(
  deps: ApprovalDeps,
  approval: PendingApprovalRow,
): Promise<boolean> {
  if (!deps.delphi || deps.cfg.dryRun || !approval.note || !approval.direction) return false;

  const market = deps.db.getMarket(approval.marketAddress);
  if (!market) return false;

  // Safety re-check: banned Rhine/Pegelonline, drained pot, or dead market —
  // plus proven-$0 same-source/host — never reaches the judge.
  const deadReason = deadMarketBlockReason(market);
  if (deadReason) {
    await deps.telegram
      ?.sendUrgent(
        `⏹ Approval #${approval.id} NOT submitted — ${deadReason}.`,
      )
      .catch(() => false);
    if (approval.candidateId) {
      deps.db.updateCandidateStatus(approval.candidateId, "blocked", deadReason);
    }
    return false;
  }
  if (
    deps.db.hasZeroPaySameSource(
      approval.marketAddress,
      null,
      approval.links[0],
      {
        market: deps.db.getMarket(approval.marketAddress) ?? undefined,
        note: approval.note,
      },
    )
  ) {
    await deps.telegram
      ?.sendUrgent(
        `⏹ Approval #${approval.id} NOT submitted — zero_pay_same_source.`,
      )
      .catch(() => false);
    if (approval.candidateId) {
      deps.db.updateCandidateStatus(
        approval.candidateId,
        "blocked",
        "zero_pay_same_source",
      );
    }
    return false;
  }

  // Rebuild from FRESH data right before submitting: re-checks entry-state +
  // limits, re-fetches the official API, regenerates the CSV, verifies the
  // direction didn't flip, and rewrites the note with current numbers.
  const rebuild = await rebuildFreshBeforeSubmit(
    market,
    {
      direction: approval.direction,
      note: approval.note,
      sourceUrl: approval.links[0] ?? null,
      sourceType: null,
      filePath: approval.filePath,
    },
    deps,
  );
  if (!rebuild.ok) {
    await deps.telegram
      ?.sendUrgent(
        `⏹ Approval #${approval.id} NOT submitted — ${rebuild.reason ?? "fresh rebuild failed"}.`,
      )
      .catch(() => false);
    if (approval.candidateId) {
      deps.db.updateCandidateStatus(
        approval.candidateId,
        rebuild.directionFlipped ? "direction_flipped" : "stale_presubmit",
      );
    }
    return false;
  }

  let note = rebuild.note ?? approval.note;
  const filePath = rebuild.filePath ?? approval.filePath;
  const files =
    filePath && approval.fileEssential && SUBMIT_MAX_ITEMS - approval.links.length - 1 >= 1
      ? [
          {
            name: filePath.split("/").pop() ?? "evidence.csv",
            blob: new Blob([readFileSync(filePath)], { type: "text/csv" }),
            essential: true,
          },
        ]
      : [];

  // Truncation-strike lock — strip raw-JSON API links and compact oversized
  // CSVs so the judge's truncated read always contains the verified values.
  const sanitized = await sanitizeSubmitLinksAndFiles({
    links: approval.links,
    files,
    note,
  });
  // Judge readability gate — screenshot + dated quote for walled sources.
  const readable = await applyJudgeReadability({
    url: sanitized.links[0] ?? null,
    note,
    links: sanitized.links,
    files: sanitized.files,
    artifactsDir: deps.cfg.artifactsDir,
  });
  note = readable.note;
  const finalFiles = readable.files;

  try {
    const res = await deps.delphi.submitEvidence({
      note,
      links: sanitized.links,
      files: finalFiles,
      marketAddress: approval.marketAddress,
      idempotencyKey: candidateIdempotencyKey(
        approval.candidateId ?? `ap${approval.id}`,
        approval.marketAddress,
        note,
      ),
      evidenceCutoffAt:
        deps.db.getMarket(approval.marketAddress)?.evidenceCutoffAt,
    });
    const rowId = deps.db.recordSubmission({
      delphiId: res.submission?.id,
      candidateId: approval.candidateId ?? undefined,
      marketAddress: approval.marketAddress,
      direction: approval.direction,
      note,
      status: res.submission?.status ?? "queued",
      predictedOverall: approval.dsScore?.overall,
      rawJson: res.submission ? JSON.stringify(res.submission) : undefined,
      secondOpinionProvider: approval.soProvider ?? undefined,
      secondOpinionOverall: approval.soScore?.overall,
      secondOpinionJson: approval.soScore
        ? JSON.stringify(approval.soScore)
        : undefined,
    });
    deps.db.setState("last_submitted_at", new Date().toISOString());
    deps.db.setChosenDirection(approval.marketAddress, approval.direction);
    if (approval.candidateId) {
      deps.db.updateCandidateStatus(approval.candidateId, "submitted");
    }
    await deps.discord
      ?.postSubmissionCard(
        buildSubmissionEmbed({
          question: market.question,
          marketUrl: market.delphiUrl,
          direction: approval.direction,
          score: approval.dsScore
            ? {
                overall: approval.dsScore.overall,
                novelty: approval.dsScore.novelty,
                relevance: approval.dsScore.relevance,
                sourceStrength: approval.dsScore.sourceStrength,
              }
            : { overall: 0, novelty: 0, relevance: 0, sourceStrength: 0 },
          state: { kind: "queued" },
        }),
        { submissionRowId: rowId, urgent: false },
      )
      .catch(() => null);
    return true;
  } catch (err) {
    await deps.discord
      ?.postAlert(
        buildAlertEmbed(
          "Approval submit failed",
          `${approval.marketAddress}: ${err instanceof Error ? err.message : err}`,
        ),
      )
      .catch(() => false);
    await deps.telegram
      ?.sendUrgent(
        formatAlertHtml({
          title: "Approval submit failed",
          detail: `${approval.marketAddress}: ${err instanceof Error ? err.message : err}`,
        }),
      )
      .catch(() => false);
    return false;
  }
}

/**
 * Housekeep: `pending` -> `held` after 45 min (still clickable — Daniel can
 * Approve/Skip anytime); `pending`/`held` -> `expired_cutoff` only once the
 * market's evidenceCutoffAt has passed.
 */
export function expireApprovals(deps: ApprovalDeps): {
  held: number;
  expiredCutoff: number;
} {
  const { held, expiredCutoff } = deps.db.transitionStaleApprovals();
  for (const a of held) {
    deps.telegram
      ?.sendUrgent(
        `⏸ Approval #${a.id} held (buttons still live) — re-ping at 8 AM WAT.`,
      )
      .catch(() => false);
  }
  for (const a of expiredCutoff) {
    if (a.candidateId) deps.db.updateCandidateStatus(a.candidateId, "expired_cutoff");
    deps.telegram
      ?.sendUrgent(`⏰ Approval #${a.id} expired — market evidence cutoff passed.`)
      .catch(() => false);
  }
  return { held: held.length, expiredCutoff: expiredCutoff.length };
}

/** Current Africa/Lagos (WAT = UTC+1) calendar date, e.g. "2026-12-05". */
export function watDay(now = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Africa/Lagos",
  }).format(now);
}

/**
 * 8:00 AM WAT daily re-ping: re-send Approve/Skip keyboards for every `held`
 * approval whose market cutoff hasn't passed. Runs once per WAT day; the
 * caller checks the bot_state marker.
 */
export async function rePingHeldApprovals(deps: ApprovalDeps): Promise<number> {
  if (!deps.telegram) return 0;
  const held = deps.db
    .getActiveApprovals(["held"])
    .filter((a) => {
      const m = deps.db.getMarket(a.marketAddress);
      return !m || !m.evidenceCutoffAt || new Date(m.evidenceCutoffAt) > new Date();
    });
  let sent = 0;
  for (const a of held) {
    const market = deps.db.getMarket(a.marketAddress);
    const msgId = await deps.telegram
      .sendWithKeyboard(
        formatApprovalRequestHtml({
          approvalId: a.id,
          question: market?.question ?? a.marketAddress,
          marketUrl: market?.delphiUrl ?? "",
          direction: a.direction ?? "yes",
          keyFact: (a.summary ?? a.note ?? "").slice(0, 240),
          dsOverall: a.dsScore?.overall ?? 0,
          soOverall: a.soScore?.overall,
          soProvider: a.soProvider ?? undefined,
          minutesLeft: 45,
          heldRePing: true,
        }),
        [
          [
            { text: "✅ Approve", callback_data: `approve:${a.id}` },
            { text: "⏭ Skip", callback_data: `skip:${a.id}` },
          ],
        ],
      )
      .catch(() => null);
    if (msgId) {
      deps.db.setApprovalTelegramMessageId(a.id, msgId);
      sent++;
    }
  }
  return sent;
}
