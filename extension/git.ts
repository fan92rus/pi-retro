import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { assertValidSha } from "./utils.ts";

export type ProposalAction = "add" | "update" | "expand" | "shrink";

export interface CommitProposalInput {
  id: string;
  action: ProposalAction;
  path: string;
  title: string;
  rationale: string;
  evidence: string[];
  historyCheck: string;
}

export interface JudgeVerdictInput {
  verdict: "adopt" | "reject";
  reason: string;
  oscillationRisk: "none" | "low" | "high";
}

export interface CommitResult {
  committed: boolean;
  sha: string | null;
  fullSha: string | null;
}

export interface RevertResult {
  revertSha: string;
  revertedSha: string;
}

export interface RecentCommit {
  sha: string;
  date: string;
  subject: string;
}

export function runGit(harnessRepo: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd: harnessRepo,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

export function ensureGitRepo(harnessRepo: string): void {
  if (!fs.existsSync(harnessRepo)) {
    throw new Error(`Harness repository does not exist: ${harnessRepo}`);
  }
  try {
    const out = runGit(harnessRepo, ["rev-parse", "--is-inside-work-tree"]).trim();
    if (out !== "true") {
      throw new Error(`Not a git working tree: ${harnessRepo}`);
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Invalid harness git repo at ${harnessRepo}: ${msg}`);
  }
}

export function assertCleanWorkingTree(harnessRepo: string): void {
  ensureGitRepo(harnessRepo);
  const status = runGit(harnessRepo, ["status", "--porcelain"]).trim();
  if (status.length > 0) {
    throw new Error(
      `Harness repository has uncommitted changes (${harnessRepo}). Commit or stash them before running /retro.`,
    );
  }
}

/**
 * Restore the harness working tree to HEAD and remove untracked files created
 * during a failed apply/commit step. Safe because runRetro verifies a clean
 * working tree before touching disk.
 */
export function resetWorkingTree(harnessRepo: string): void {
  try {
    runGit(harnessRepo, ["reset", "--hard", "HEAD"]);
    runGit(harnessRepo, ["clean", "-fd"]);
  } catch {
    // best-effort cleanup
  }
}

function hasStagedChanges(harnessRepo: string): boolean {
  try {
    execFileSync("git", ["diff", "--cached", "--quiet"], {
      cwd: harnessRepo,
      stdio: ["ignore", "ignore", "ignore"],
    });
    return false;
  } catch {
    return true;
  }
}

function formatAdoptCommitMessage(
  proposal: CommitProposalInput,
  verdict: JudgeVerdictInput,
  proposerModel: string,
  judgeModel: string,
  benchmarkSummary?: string,
): string {
  const evidenceLines =
    proposal.evidence.length > 0
      ? proposal.evidence.map((e) => `- ${e}`).join("\n")
      : "- (none provided)";

  const lines = [
    `retro(${proposal.action}): ${proposal.title}`,
    "",
    `Component: ${proposal.path}`,
    `Action: ${proposal.action}`,
    `Proposer: ${proposerModel}`,
    `Judge: ${judgeModel} (verdict: adopt)`,
  ];
  if (benchmarkSummary) {
    lines.push(`Benchmark: ${benchmarkSummary}`);
  }
  lines.push(
    "",
    "Rationale:",
    proposal.rationale.trim(),
    "",
    "Evidence:",
    evidenceLines,
    "",
    "Judge-Notes:",
    verdict.reason.trim(),
  );
  return lines.join("\n");
}

export function commitProposal(
  harnessRepo: string,
  proposal: CommitProposalInput,
  verdict: JudgeVerdictInput,
  proposerModel: string,
  judgeModel: string,
  options?: { benchmarkSummary?: string; extraPaths?: string[] },
): CommitResult {
  ensureGitRepo(harnessRepo);
  const pathsToStage = [proposal.path, ...(options?.extraPaths ?? [])];
  runGit(harnessRepo, ["add", "-A", "--", ...pathsToStage]);

  if (!hasStagedChanges(harnessRepo)) {
    return { committed: false, sha: null, fullSha: null };
  }

  const message = formatAdoptCommitMessage(
    proposal,
    verdict,
    proposerModel,
    judgeModel,
    options?.benchmarkSummary,
  );
  runGit(harnessRepo, ["commit", "-m", message]);

  const fullSha = runGit(harnessRepo, ["rev-parse", "HEAD"]).trim();
  const sha = runGit(harnessRepo, ["rev-parse", "--short", "HEAD"]).trim();
  return { committed: true, sha, fullSha };
}

export function commitRejection(
  harnessRepo: string,
  proposal: CommitProposalInput,
  verdict: JudgeVerdictInput,
  proposerModel: string,
  judgeModel: string,
  nowIso = new Date().toISOString(),
): CommitResult {
  ensureGitRepo(harnessRepo);
  const expectedHead = runGit(harnessRepo, ["rev-parse", "HEAD"]).trim();
  const decisionsPath = path.join(harnessRepo, "DECISIONS.md");
  const existing = fs.existsSync(decisionsPath)
    ? fs.readFileSync(decisionsPath, "utf8").trimEnd()
    : "# Rejected Proposals (Anti-Oscillation Log)";

  const entry = [
    "",
    "",
    `## ${nowIso.slice(0, 10)} — ${proposal.title} (\`${proposal.id}\`)`,
    `- **Path**: \`${proposal.path}\` (${proposal.action})`,
    `- **Proposer**: ${proposerModel} | **Judge**: ${judgeModel}`,
    `- **Oscillation Risk**: ${verdict.oscillationRisk}`,
    `- **Rationale Summary**: ${proposal.rationale.replace(/\s+/g, " ").trim()}`,
    `- **Judge Rejection Reason**: ${verdict.reason.replace(/\s+/g, " ").trim()}`,
  ].join("\n");

  fs.writeFileSync(decisionsPath, existing + entry + "\n", "utf8");
  try {
    runGit(harnessRepo, ["add", "--", "DECISIONS.md"]);

    if (!hasStagedChanges(harnessRepo)) {
      return { committed: false, sha: null, fullSha: null };
    }

    const sanitizedId = proposal.id.replace(/[^a-zA-Z0-9._-]/g, "-").slice(0, 60) || "proposal";
    const commitMsg = [
      `retro(reject): record rejected proposal ${sanitizedId}`,
      "",
      `Component: ${proposal.path}`,
      `Proposer: ${proposerModel}`,
      `Judge: ${judgeModel} (verdict: reject, oscillationRisk: ${verdict.oscillationRisk})`,
      "",
      `Reason: ${verdict.reason.trim()}`,
    ].join("\n");

    runGit(harnessRepo, ["commit", "-m", commitMsg]);
    const fullSha = runGit(harnessRepo, ["rev-parse", "HEAD"]).trim();
    const sha = runGit(harnessRepo, ["rev-parse", "--short", "HEAD"]).trim();
    return { committed: true, sha, fullSha };
  } catch (err) {
    // Do not clean up against a competing commit.
    if (runGit(harnessRepo, ["rev-parse", "HEAD"]).trim() === expectedHead) {
      resetWorkingTree(harnessRepo);
    }
    throw err;
  }
}

export function revertCommit(harnessRepo: string, sha: string): RevertResult {
  ensureGitRepo(harnessRepo);
  const trimmed = assertValidSha(sha);

  const resolvedTarget = runGit(harnessRepo, ["rev-parse", "--short", trimmed]).trim();
  runGit(harnessRepo, ["revert", "--no-edit", trimmed]);
  const revertSha = runGit(harnessRepo, ["rev-parse", "--short", "HEAD"]).trim();
  return { revertSha, revertedSha: resolvedTarget };
}

export function getRecentCommits(harnessRepo: string, limit = 5): RecentCommit[] {
  ensureGitRepo(harnessRepo);
  let output: string;
  try {
    output = runGit(harnessRepo, [
      "log",
      `-n`,
      String(limit),
      "--format=%h\t%aI\t%s",
    ]).trim();
  } catch {
    return [];
  }

  if (!output) {
    return [];
  }

  return output.split(/\r?\n/).map((line) => {
    const [sha = "", date = "", ...subjectParts] = line.split("\t");
    return {
      sha,
      date,
      subject: subjectParts.join("\t"),
    };
  });
}
