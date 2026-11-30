import type { HarnessFile } from "./harness.ts";
import type { Proposal } from "./prompts.ts";
import type { SessionDigest } from "./sessions.ts";

const ESTIMATED_TOKENS_PER_FRICTION_TURN = 8_000;

const STOPWORDS = new Set([
  "this",
  "that",
  "with",
  "from",
  "have",
  "will",
  "when",
  "what",
  "where",
  "which",
  "about",
  "into",
  "only",
  "before",
  "after",
  "should",
  "never",
  "always",
  "avoid",
  "user",
  "agent",
  "session",
  "sessions",
  "rule",
  "rules",
  "file",
  "files",
  "code",
  "make",
  "more",
  "less",
  "than",
  "then",
  "them",
  "they",
  "their",
  "there",
  "also",
  "just",
  "been",
  "being",
  "does",
  "dont",
  "must",
  "need",
  "needs",
  "using",
  "used",
  "instead",
  "without",
]);

export interface HistoricalSavingsEstimate {
  sessionsChecked: number;
  matchingSessions: number;
  matchingFrictionTurns: number;
  estimatedSavedTokens: number;
  matchedSessionIds: string[];
}

export function estimateTokens(text: string | null | undefined): number {
  if (!text) {
    return 0;
  }
  return Math.ceil(text.length / 4);
}

export function getFileTokens(tree: HarnessFile[], relPath: string): number {
  const found = tree.find((f) => f.path === relPath);
  return estimateTokens(found?.content);
}

function extractProposalKeywords(proposal: Proposal): string[] {
  const source = `${proposal.title} ${proposal.rationale} ${proposal.evidence.join(" ")}`.toLowerCase();
  const tokens = source.match(/[a-z0-9_-]{4,}/g) ?? [];
  const counts = new Map<string, number>();
  for (const tok of tokens) {
    if (STOPWORDS.has(tok) || /^\d+$/.test(tok)) {
      continue;
    }
    counts.set(tok, (counts.get(tok) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || b[0].length - a[0].length)
    .slice(0, 8)
    .map(([word]) => word);
}

/**
 * Bounded per-issue check against up to N recent sessions to estimate
 * how many past friction turns (and rough tokens) this proposal could have saved.
 */
export function estimateHistoricalSavings(
  proposal: Proposal,
  recentSessions: SessionDigest[],
): HistoricalSavingsEstimate {
  const keywords = extractProposalKeywords(proposal);
  if (recentSessions.length === 0 || keywords.length === 0) {
    return {
      sessionsChecked: recentSessions.length,
      matchingSessions: 0,
      matchingFrictionTurns: 0,
      estimatedSavedTokens: 0,
      matchedSessionIds: [],
    };
  }

  const minHits = keywords.length >= 3 ? 2 : 1;
  let matchingSessions = 0;
  let matchingFrictionTurns = 0;
  const matchedSessionIds: string[] = [];

  for (const session of recentSessions) {
    let sessionHits = 0;
    for (const sig of session.frictionSignals) {
      const hay = sig.detail.toLowerCase();
      let keywordMatches = 0;
      for (const kw of keywords) {
        if (hay.includes(kw)) {
          keywordMatches += 1;
        }
      }
      if (keywordMatches >= minHits) {
        sessionHits += 1;
      }
    }

    if (sessionHits > 0) {
      matchingSessions += 1;
      matchingFrictionTurns += sessionHits;
      matchedSessionIds.push(session.sessionId);
    }
  }

  return {
    sessionsChecked: recentSessions.length,
    matchingSessions,
    matchingFrictionTurns,
    estimatedSavedTokens: matchingFrictionTurns * ESTIMATED_TOKENS_PER_FRICTION_TURN,
    matchedSessionIds,
  };
}

export function formatTokenRoiBrief(params: {
  proposal: Proposal;
  beforeTokens: number;
  afterTokens: number;
  maxAgentsMdTokens: number;
  historical: HistoricalSavingsEstimate;
}): string {
  const delta = params.afterTokens - params.beforeTokens;
  const signedDelta = delta >= 0 ? `+${delta}` : String(delta);
  const isAlwaysOn = params.proposal.path === "AGENTS.md";

  const lines: string[] = [
    `Target: ${params.proposal.path} (${isAlwaysOn ? "ALWAYS-ON — loaded every turn" : "ON-DEMAND — 0 idle token cost"})`,
    `Token impact: ${params.beforeTokens} -> ${params.afterTokens} est. tokens (${signedDelta} tokens)`,
  ];

  if (isAlwaysOn) {
    lines.push(
      `AGENTS.md budget: ${params.afterTokens} / ${params.maxAgentsMdTokens} est. tokens`,
    );
  }

  if (params.historical.sessionsChecked > 0) {
    const ids =
      params.historical.matchedSessionIds.length > 0
        ? ` [${params.historical.matchedSessionIds.slice(0, 5).join(", ")}]`
        : "";
    lines.push(
      `Past-history check (bounded to last ${params.historical.sessionsChecked} sessions): ${params.historical.matchingSessions} session(s), ${params.historical.matchingFrictionTurns} matching friction turn(s) (~${params.historical.estimatedSavedTokens.toLocaleString("en-US")} est. tokens at ~8k/turn)${ids}`,
    );
  } else {
    lines.push("Past-history check: disabled or no recent sessions available.");
  }

  return lines.join("\n");
}
