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

interface CommitSummary {
  hash: string;
  date: string;
  body: string;
  statBlock: string;
  isRevert: boolean;
}

function parseCommitSummaries(harnessRepo: string): CommitSummary[] {
  const hashesRaw = runGit(harnessRepo, ["rev-list", "--reverse", "HEAD"]).trim();
  if (!hashesRaw) {
    return [];
  }
  const hashes = hashesRaw.split(/\r?\n/).filter(Boolean);
  const commits: CommitSummary[] = [];

  for (const hash of hashes) {
    const statBlock = runGit(harnessRepo, [
      "show",
      "--stat",
      "--format==== COMMIT %H %aI ===%n%B",
      hash,
    ]).trimEnd();
    const body = runGit(harnessRepo, ["show", "-s", "--format=%B", hash]);
    const date = runGit(harnessRepo, ["show", "-s", "--format=%aI", hash]).trim();
    const isRevert =
      /^Revert\s/m.test(body) || /This reverts commit\s+[0-9a-f]{7,40}/i.test(body);

    commits.push({
      hash,
      date,
      body,
      statBlock,
      isRevert,
    });
  }

  return commits;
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
  const recentStartIndex = Math.max(0, summaries.length - RECENT_FULL_DIFF_COUNT);

  const sections: string[] = [
    `[NOTE: Full diff history exceeded ${maxHistoryChars} chars. Showing ALL ${summaries.length} commit headers/rationales/stats, plus full diffs for the ${Math.min(RECENT_FULL_DIFF_COUNT, summaries.length)} most recent commits and all revert commits.]`,
  ];

  for (let i = 0; i < summaries.length; i++) {
    const commit = summaries[i]!;
    if (i >= recentStartIndex || commit.isRevert) {
      const withDiff = runGit(harnessRepo, [
        "show",
        "-p",
        "--stat",
        "--format==== COMMIT %H %aI ===%n%B",
        commit.hash,
      ]).trimEnd();
      sections.push(withDiff);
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
