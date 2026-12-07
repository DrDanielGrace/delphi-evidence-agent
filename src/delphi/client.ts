import {
  EvidenceClient,
  EvidenceApiError,
  type Submission,
  type EvidenceResult,
  type EvidenceMeta,
} from "@gensyn-ai/gensyn-delphi-sdk";
import { randomUUID } from "node:crypto";
import type { Config } from "../config/env.js";
import { logFeedback, type FeedbackEntry } from "../feedback/logger.js";

export class DryRunBlockedError extends Error {
  readonly code = "DRY_RUN_BLOCKED";
  constructor() {
    super("DRY_RUN_BLOCKED: submitEvidence is disabled while config.dryRun is true");
    this.name = "DryRunBlockedError";
  }
}

export class CutoffBlockedError extends Error {
  readonly code = "PAST_EVIDENCE_CUTOFF";
  constructor(evidenceCutoffAt: string) {
    super(
      `PAST_EVIDENCE_CUTOFF: submitEvidence refused — market's evidence cutoff ${evidenceCutoffAt} is in the past`,
    );
    this.name = "CutoffBlockedError";
  }
}

export interface SubmitFile {
  name: string;
  blob: Blob;
  /** Essential proof files are never dropped on a WAF 403. */
  essential?: boolean;
}

export interface SubmitArgs {
  note?: string;
  links?: string[];
  files?: SubmitFile[];
  marketAddress?: string;
  idempotencyKey?: string;
  /** Market's evidenceCutoffAt — hard-block submits once it has passed. */
  evidenceCutoffAt?: string;
}

export interface SubmitOutcome {
  submission: Submission | null;
  meta: EvidenceMeta;
  droppedNonEssentialFiles: boolean;
}

const WAF_BACKOFF_MS = [3000, 8000];
const POLL_DEFAULT_INTERVAL_MS = 30_000;
const POLL_TIMEOUT_MS = 30 * 60 * 1000;

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export class DelphiEvidenceClient {
  private sdk: EvidenceClient;
  private cfg: Config;
  private fetchFn: typeof fetch;
  private sleepFn: (ms: number) => Promise<void>;
  private log: (e: FeedbackEntry) => void;

  constructor(
    cfg: Config,
    opts: {
      fetchFn?: typeof fetch;
      sleepFn?: (ms: number) => Promise<void>;
      feedbackLogger?: (e: FeedbackEntry) => void;
    } = {},
  ) {
    this.cfg = cfg;
    this.fetchFn = opts.fetchFn ?? fetch;
    this.sleepFn = opts.sleepFn ?? sleep;
    this.log = opts.feedbackLogger ?? logFeedback;
    // Wrap fetch so every SDK call carries our User-Agent (avoids WAF 403/1010).
    const ua = `${cfg.agentId}/1.0`;
    const wrappedFetch: typeof fetch = (input, init) => {
      const headers = new Headers(init?.headers);
      if (!headers.has("User-Agent")) headers.set("User-Agent", ua);
      return this.fetchFn(input, { ...init, headers });
    };
    this.sdk = new EvidenceClient({
      baseUrl: cfg.delphiApiUrl,
      apiKey: cfg.delphiApiAccessKey ?? "",
      agentId: cfg.agentId,
      agentHarness: cfg.agentHarness,
      agentModel: cfg.agentModel,
      fetch: wrappedFetch,
    });
  }

  // ---------- SDK-delegated reads ----------

  getSubmission(id: string, signal?: AbortSignal) {
    return this.sdk.getSubmission(id, signal);
  }
  listSubmissions(q?: { market?: string; agentId?: string; cursor?: string; limit?: number }) {
    return this.sdk.listSubmissions(q);
  }
  getEntryState(market: string) {
    return this.sdk.getEntryState(market);
  }
  retrySubmission(id: string) {
    return this.sdk.retrySubmission(id);
  }
  getLimits() {
    return this.sdk.getLimits();
  }
  getTerms() {
    return this.sdk.getTerms();
  }
  acceptTerms(version: string) {
    return this.sdk.acceptTerms(version);
  }

  // ---------- multipart POST /v1/submissions with WAF handling ----------

  private buildHeaders(idempotencyKey: string): Record<string, string> {
    return {
      "User-Agent": `${this.cfg.agentId}/1.0`,
      Authorization: `Bearer ${this.cfg.delphiApiAccessKey ?? ""}`,
      "X-Agent-Id": this.cfg.agentId,
      "X-Agent-Harness": this.cfg.agentHarness,
      "X-Agent-Model": this.cfg.agentModel,
      "Idempotency-Key": idempotencyKey,
    };
  }

  private buildForm(args: SubmitArgs, dropFiles: boolean): FormData {
    const form = new FormData();
    if (args.note) form.append("note", args.note);
    for (const l of args.links ?? []) form.append("links[]", l);
    if (!dropFiles) {
      for (const f of args.files ?? []) form.append("files", f.blob, f.name);
    }
    if (args.marketAddress) form.append("marketAddress", args.marketAddress);
    return form;
  }

  private async postOnce(
    args: SubmitArgs,
    dropFiles: boolean,
    idempotencyKey: string,
  ): Promise<{ res: Response; text: string }> {
    const res = await this.fetchFn(`${this.cfg.delphiApiUrl}/submissions`, {
      method: "POST",
      headers: this.buildHeaders(idempotencyKey),
      body: this.buildForm(args, dropFiles),
    });
    const text = await res.text();
    return { res, text };
  }

  /** HTTP 403 with a non-JSON (HTML/WAF) body — as opposed to a real API error. */
  private static isWaf403(res: Response, text: string): boolean {
    if (res.status !== 403) return false;
    try {
      JSON.parse(text);
      return false; // a JSON 403 is a real API error, not the WAF
    } catch {
      return true; // non-JSON/HTML body on a 403 => edge/WAF block
    }
  }

  async submitEvidence(args: SubmitArgs): Promise<SubmitOutcome> {
    if (this.cfg.dryRun) throw new DryRunBlockedError();
    const cutoffMs = Date.parse(args.evidenceCutoffAt ?? "");
    if (Number.isFinite(cutoffMs) && Date.now() >= cutoffMs) {
      throw new CutoffBlockedError(args.evidenceCutoffAt!);
    }

    const idempotencyKey = args.idempotencyKey ?? randomUUID();
    const files = args.files ?? [];
    const hasFiles = files.length > 0;
    const fileEssential = hasFiles && files.some((f) => f.essential === true);

    let last: { res: Response; text: string } | null = null;

    // Step A: initial attempt + up to 2 retries (3s, 8s) on WAF 403.
    for (let attempt = 0; attempt <= WAF_BACKOFF_MS.length; attempt++) {
      if (attempt > 0) await this.sleepFn(WAF_BACKOFF_MS[attempt - 1]);
      last = await this.postOnce(args, false, idempotencyKey);
      if (!DelphiEvidenceClient.isWaf403(last.res, last.text)) break;
      // Step B: always log the WAF 403.
      this.log({
        category: "waf_block",
        title: `WAF 403 on POST /v1/submissions (attempt ${attempt + 1})`,
        details:
          `Cloudflare/WAF returned HTTP 403 with a non-JSON body on submission upload. ` +
          `Attempt ${attempt + 1} of ${WAF_BACKOFF_MS.length + 1}. ` +
          `Attachments: ${files.length} file(s), essential=${fileEssential}.`,
        requestId: last.res.headers.get("X-Request-Id") ?? undefined,
        marketAddress: args.marketAddress,
      });
      if (attempt === WAF_BACKOFF_MS.length) {
        // Step C: only when all files are non-essential may we drop them.
        if (hasFiles && !fileEssential) {
          this.log({
            category: "waf_block",
            title: "WAF 403 persists — retrying once without non-essential files",
            details:
              "The WAF blocked the multipart upload even after backoff retries. " +
              "All attachments were marked non-essential, so a final retry is sent without them.",
            requestId: last.res.headers.get("X-Request-Id") ?? undefined,
            marketAddress: args.marketAddress,
          });
          last = await this.postOnce(args, true, idempotencyKey);
          if (!DelphiEvidenceClient.isWaf403(last.res, last.text)) {
            return this.parseSubmitResponse(last, idempotencyKey, true);
          }
        }
        break;
      }
    }

    const { res, text } = last!;
    if (DelphiEvidenceClient.isWaf403(res, text)) {
      const err = new EvidenceApiError(
        403,
        "forbidden",
        `WAF blocked POST /submissions after retries (HTTP 403, non-JSON body)`,
        true,
        null,
        null,
        res.headers.get("X-Request-Id") ?? undefined,
        {},
      );
      throw err;
    }
    return this.parseSubmitResponse({ res, text }, idempotencyKey, false);
  }

  private parseSubmitResponse(
    last: { res: Response; text: string },
    _idempotencyKey: string,
    dropped: boolean,
  ): SubmitOutcome {
    const { res, text } = last;
    const meta: EvidenceMeta = {
      requestId: res.headers.get("X-Request-Id") ?? undefined,
      retryAfterSeconds: Number(res.headers.get("Retry-After")) || undefined,
      warnings: res.headers.get("X-Delphi-Warnings") ?? undefined,
      location: res.headers.get("Location") ?? undefined,
    };
    let json: Record<string, unknown> | undefined;
    try {
      json = text ? (JSON.parse(text) as Record<string, unknown>) : undefined;
    } catch {
      /* non-JSON */
    }
    if (!res.ok) {
      const e = json?.error as
        | { code?: string; message?: string; retryable?: boolean; retryAfterSeconds?: number; field?: string }
        | undefined;
      throw new EvidenceApiError(
        res.status,
        e?.code ?? "server_error",
        e?.message ?? `Evidence API request failed (${res.status}): ${text.slice(0, 200)}`,
        e?.retryable ?? res.status >= 500,
        e?.retryAfterSeconds ?? meta.retryAfterSeconds ?? null,
        e?.field ?? null,
        (json?.requestId as string) ?? meta.requestId,
        meta,
      );
    }
    const data = (json?.submission ?? json) as Submission | undefined;
    return { submission: data ?? null, meta, droppedNonEssentialFiles: dropped };
  }

  // ---------- polling ----------

  /**
   * Polls GET /v1/submissions/{id} until a terminal status. Respects Retry-After
   * (default 30s), gives up after 30 minutes (logged to feedback.md), and calls
   * POST /v1/submissions/{id}/retry only when status === 'failed' && canRetry.
   */
  async pollSubmission(
    id: string,
    opts: { timeoutMs?: number; onUpdate?: (s: Submission) => void } = {},
  ): Promise<EvidenceResult<Submission>> {
    const deadline = Date.now() + (opts.timeoutMs ?? POLL_TIMEOUT_MS);
    let retried = false;

    for (;;) {
      const res = await this.sdk.getSubmission(id);
      opts.onUpdate?.(res.data);

      const terminal = ["judged", "rejected", "unmatched"].includes(res.data.status);
      if (terminal) return res;

      if (res.data.status === "failed" && res.data.canRetry === true && !retried) {
        retried = true;
        try {
          await this.sdk.retrySubmission(id);
        } catch {
          /* keep polling; the next getSubmission reflects the outcome */
        }
      } else if (res.data.status === "failed") {
        return res;
      }

      const waitMs = (res.meta.retryAfterSeconds ?? 0) * 1000 || POLL_DEFAULT_INTERVAL_MS;
      if (Date.now() + waitMs > deadline) {
        this.log({
          category: "judging_issue",
          title: `Submission ${id} still ${res.data.status} after 30 minutes`,
          details:
            `Polling exceeded the 30-minute timeout while the submission remained in ` +
            `status "${res.data.status}". Retry-After hints were respected throughout.`,
          requestId: res.meta.requestId,
          submissionId: id,
        });
        return res;
      }
      await this.sleepFn(waitMs);
    }
  }
}
