/**
 * Counterparty trust policy — distills a Concordium check-badge response
 * into a simple ALLOW / REVIEW / BLOCK verdict for agent-to-agent calls.
 */

export interface CounterpartyPolicy {
  decision: "ALLOW" | "REVIEW" | "BLOCK";
  reasons: string[];
}

function formatIssue(item: unknown): string {
  if (typeof item === "string") return item;
  if (item && typeof item === "object") {
    const o = item as Record<string, unknown>;
    const pick = (k: string) =>
      typeof o[k] === "string" && (o[k] as string).trim()
        ? (o[k] as string)
        : "";
    const code = pick("code");
    const message =
      pick("message") || pick("detail") || pick("reason") || pick("error");
    if (code && message) return `${code}: ${message}`;
    const single = code || message;
    if (single) return single;
    try {
      return JSON.stringify(item);
    } catch {
      return "Unspecified registry issue";
    }
  }
  return String(item ?? "Unspecified registry issue");
}

export function evaluateCounterpartyPolicy(
  badgeCheck: Record<string, unknown>,
): CounterpartyPolicy {
  // Account-lookup responses carry an agents[] array instead of one badge:
  // evaluate every registered agent and surface the strongest verdict.
  const agents = badgeCheck.agents;
  if (Array.isArray(agents)) {
    if (agents.length === 0) {
      return {
        decision: "BLOCK",
        reasons: ["No registered CIS-8004 agents found for this account"],
      };
    }
    const verdicts = agents.map((a) =>
      evaluateCounterpartyPolicy(a as Record<string, unknown>),
    );
    const allow = verdicts.filter((v) => v.decision === "ALLOW").length;
    if (allow > 0) {
      return {
        decision: "ALLOW",
        reasons: [
          `${allow} verified CIS-8004 agent${allow === 1 ? "" : "s"} active on-chain`,
          "Verified by Concordium badge valid",
          "Agent Card SHA-256 matches on-chain anchor",
        ],
      };
    }
    const review = verdicts.find((v) => v.decision === "REVIEW");
    if (review) return { decision: "REVIEW", reasons: review.reasons };
    const block = verdicts.find((v) => v.decision === "BLOCK");
    return {
      decision: "BLOCK",
      reasons: block
        ? block.reasons
        : ["Agent failed Concordium trust checks"],
    };
  }

  const onChain = badgeCheck.on_chain as Record<string, unknown> | undefined;
  const checks = badgeCheck.checks as Record<string, unknown> | undefined;
  const failedChecks = checks
    ? Object.entries(checks)
        .filter(([, v]) => v === false)
        .map(([k]) => k)
    : [];
  const issues = Array.isArray(badgeCheck.issues)
    ? (badgeCheck.issues as unknown[]).map(formatIssue)
    : [];

  if (
    badgeCheck.badge_valid === true &&
    onChain?.status === "Active" &&
    checks?.hash_matches_on_chain === true
  ) {
    return {
      decision: "ALLOW",
      reasons: [
        "Active CIS-8004 agent",
        "Verified by Concordium badge valid",
        "Agent Card SHA-256 matches on-chain anchor",
      ],
    };
  }
  if (onChain?.status === "Active" && checks?.badge_present === true) {
    const reasons = failedChecks.length
      ? failedChecks
      : issues.length
        ? issues
        : ["Some registry checks pending"];
    return { decision: "REVIEW", reasons };
  }
  const blockReasons = [...failedChecks, ...issues];
  return {
    decision: "BLOCK",
    reasons: blockReasons.length
      ? blockReasons
      : ["Agent failed Concordium trust checks"],
  };
}
