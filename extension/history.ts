import fs from "node:fs";
import path from "node:path";
import { DEFAULT_MAX_HISTORY_CHARS } from "./config.ts";
import { ensureGitRepo, runGit } from "./git.ts";

export interface HarnessHistory {
  gitHistory: string;
  decisions: string;
  commitCount: number;
  truncatedDiffs: boolean;
}

const RECENT_FULL_DIFF_COUNT = 10;
const COMMIT_SEP = "\x1e";
const FIELD_SEP = "\x1f";

interface CommitSummary {
  hash: string;
  date: string;
  body: string;
  statBlock: string;
  isRevert: boolean;
}

/**
 * Parse all commit headers, bodies, and `--stat` summaries in a single `git log`
 * invocation (avoiding O(N) `git show` subprocesses on large histories).
 */
// Eval cases (rubrics, mustNotInclude) must never reach the proposer/judge prompts.
const EXCLUDE_EVALS = ["--", ".", ":(exclude)evals"];

function parseCommitSummaries(harnessRepo: string): CommitSummary[] {
  const raw = runGit(harnessRepo, [
    "log",
    "--reverse",
    "--stat",
    `--format=${COMMIT_SEP}%H${FIELD_SEP}%aI${FIELD_SEP}%B${FIELD_SEP}`,
    ...EXCLUDE_EVALS,
  ]);
  if (!raw.trim()) {
    return [];
  }

  const commits: CommitSummary[] = [];
  for (const chunk of raw.split(COMMIT_SEP)) {
    if (!chunk.trim()) {
      continue;
    }
    const parts = chunk.split(FIELD_SEP);
    if (parts.length < 3) {
      continue;
    }
    const hash = parts[0]!.trim();
    const date = parts[1]!.trim();
    const body = parts[2]!;
    const statPart = parts.slice(3).join(FIELD_SEP);
    const statBlock = `=== COMMIT ${hash} ${date} ===\n${body}${statPart}`.trimEnd();
    const isRevert =
      /^Revert\s/m.test(body) || /This reverts commit\s+[0-9a-f]{7,40}/i.test(body);

    commits.push({ hash, date, body, statBlock, isRevert });
  }

  return commits;
}

function indexFullDiffBlocks(fullLog: string): Map<string, string> {
  const byHash = new Map<string, string>();
  const blocks = fullLog.split(/(?=^=== COMMIT [0-9a-f]{40} )/m);
  for (const block of blocks) {
    const match = block.match(/^=== COMMIT ([0-9a-f]{40}) /);
    if (match?.[1]) {
      byHash.set(match[1], block.trimEnd());
    }
  }
  return byHash;
}

export function loadHarnessHistory(
  harnessRepo: string,
  maxHistoryChars = DEFAULT_MAX_HISTORY_CHARS,
): HarnessHistory {
  ensureGitRepo(harnessRepo);

  const decisionsPath = path.join(harnessRepo, "DECISIONS.md");
  const decisions = fs.existsSync(decisionsPath)
    ? fs.readFileSync(decisionsPath, "utf8").trim()
    : "";

  let commitCount = 0;
  try {
    commitCount = Number.parseInt(
      runGit(harnessRepo, ["rev-list", "--count", "HEAD"]).trim(),
      10,
    );
  } catch {
    return {
      gitHistory: "(No commits yet)",
      decisions,
      commitCount: 0,
      truncatedDiffs: false,
    };
  }

  if (!Number.isFinite(commitCount) || commitCount === 0) {
    return {
      gitHistory: "(No commits yet)",
      decisions,
      commitCount: 0,
      truncatedDiffs: false,
    };
  }

  const fullLog = runGit(harnessRepo, [
    "log",
    "--reverse",
    "-p",
    "--stat",
    "--format==== COMMIT %H %aI ===%n%B",
    ...EXCLUDE_EVALS,
  ]).trim();

  if (fullLog.length <= maxHistoryChars) {
    return {
      gitHistory: fullLog,
      decisions,
      commitCount,
      truncatedDiffs: false,
    };
  }

  // Budget exceeded: keep ALL commit headers/rationales/stats + full diffs for recent & reverted commits.
  const summaries = parseCommitSummaries(harnessRepo);
  const fullDiffsByHash = indexFullDiffBlocks(fullLog);
  const recentStartIndex = Math.max(0, summaries.length - RECENT_FULL_DIFF_COUNT);

  const sections: string[] = [
    `[NOTE: Full diff history exceeded ${maxHistoryChars} chars. Showing ALL ${summaries.length} commit headers/rationales/stats, plus full diffs for the ${Math.min(RECENT_FULL_DIFF_COUNT, summaries.length)} most recent commits and all revert commits.]`,
  ];

  for (let i = 0; i < summaries.length; i++) {
    const commit = summaries[i]!;
    if (i >= recentStartIndex || commit.isRevert) {
      sections.push(fullDiffsByHash.get(commit.hash) ?? commit.statBlock);
    } else {
      sections.push(commit.statBlock);
    }
  }

  return {
    gitHistory: sections.join("\n\n"),
    decisions,
    commitCount,
    truncatedDiffs: true,
  };
}
