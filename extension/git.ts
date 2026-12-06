import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { resolveHarnessPath } from "./harness.ts";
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
 * by explicit request. Do not use for rollback after a failed Retro commit:
 * another writer may have changed unrelated files since the clean-tree check.
 */
export function resetWorkingTree(harnessRepo: string): void {
  try {
    runGit(harnessRepo, ["reset", "--hard", "HEAD"]);
    runGit(harnessRepo, ["clean", "-fd"]);
  } catch {
    // best-effort cleanup
  }
}

type FileSnapshot = { bytes: Buffer; mode: number } | null;

function sameFile(a: FileSnapshot, b: FileSnapshot): boolean {
  return a === null || b === null ? a === b : a.mode === b.mode && a.bytes.equals(b.bytes);
}

/** Keep path-local undo information across writes and Git hooks, never a worktree-wide reset. */
export function trackHarnessChanges(harnessRepo: string, expectedHead: string) {
  const root = fs.realpathSync(harnessRepo);
  const files = new Map<string, { before: FileSnapshot; after: FileSnapshot }>();
  const staged = new Map<string, string>();
  const headMatches = () => runGit(harnessRepo, ["rev-parse", "HEAD"]).trim() === expectedHead;
  const indexEntry = (relativePath: string) =>
    runGit(harnessRepo, ["--literal-pathspecs", "ls-files", "--stage", "-z", "--", relativePath]);
  const headIndexEntry = (relativePath: string) => {
    const treeEntry = runGit(harnessRepo, ["--literal-pathspecs", "ls-tree", "-z", "HEAD", "--", relativePath]);
    if (!treeEntry) return "";
    const [metadata, name] = treeEntry.replace(/\0$/, "").split("\t");
    if (name !== relativePath || !metadata) return "";
    const [mode, , objectId] = metadata.split(" ");
    return `${mode} ${objectId} 0\t${relativePath}\0`;
  };

  const fileAt = (relativePath: string) => {
    const { absolutePath } = resolveHarnessPath(root, relativePath);
    // Do not write/restore through a link, including one created by a hook.
    for (let dir = path.dirname(absolutePath); dir !== root; dir = path.dirname(dir)) {
      if (fs.lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink()) {
        throw new Error(`Not a regular harness path: ${relativePath}`);
      }
    }
    const stat = fs.lstatSync(absolutePath, { throwIfNoEntry: false });
    if (stat && !stat.isFile()) throw new Error(`Not a regular harness file: ${relativePath}`);
    const snapshot = stat ? { bytes: fs.readFileSync(absolutePath), mode: stat.mode & 0o777 } : null;
    return { absolutePath, snapshot };
  };

  return {
    write(relativePath: string, mutate: () => void): void {
      if (!headMatches()) throw new Error("Harness HEAD changed before writing.");
      const current = fileAt(relativePath).snapshot;
      const prior = files.get(relativePath);
      if (prior && !sameFile(current, prior.after)) throw new Error(`Harness file changed: ${relativePath}`);
      try {
        mutate();
      } finally {
        const after = fileAt(relativePath).snapshot;
        files.set(relativePath, { before: prior ? prior.before : current, after });
      }
    },
    stage(paths: string[]): void {
      if (!headMatches()) throw new Error("Harness HEAD changed before staging.");
      const before = new Map(paths.map((relativePath) => {
        const expected = files.get(relativePath);
        if (!expected || !sameFile(fileAt(relativePath).snapshot, expected.after)) {
          throw new Error(`Harness file changed before staging: ${relativePath}`);
        }
        const entry = indexEntry(relativePath);
        if (entry !== (staged.get(relativePath) ?? headIndexEntry(relativePath))) {
          throw new Error(`Harness index changed before staging: ${relativePath}`);
        }
        return [relativePath, entry] as const;
      }));
      runGit(harnessRepo, ["--literal-pathspecs", "add", "-A", "--", ...paths]);
      for (const [relativePath, entry] of before) {
        const after = indexEntry(relativePath);
        if (after !== entry) staged.set(relativePath, after);
      }
    },
    rollback(): void {
      // Do not undo anything against a competing commit. The index and working
      // copy are checked independently: a hook may have changed either one.
      for (const [relativePath, expected] of staged) {
        try {
          if (!headMatches()) return;
          if (indexEntry(relativePath) === expected) {
            runGit(harnessRepo, ["--literal-pathspecs", "restore", "--staged", `--source=${expectedHead}`, "--", relativePath]);
          }
        } catch {
          // Best effort; preserve the original apply/commit error.
        }
      }
      for (const [relativePath, { before, after }] of files) {
        try {
          if (!headMatches()) return;
          const { absolutePath, snapshot } = fileAt(relativePath);
          if (sameFile(before, after) || !sameFile(snapshot, after)) continue;
          if (before) {
            fs.writeFileSync(absolutePath, before.bytes);
            fs.chmodSync(absolutePath, before.mode);
          } else {
            fs.unlinkSync(absolutePath);
          }
        } catch {
          // Best effort; preserve the original apply/commit error.
        }
      }
    },
  };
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
  options?: { benchmarkSummary?: string; extraPaths?: string[]; changes?: ReturnType<typeof trackHarnessChanges> },
): CommitResult {
  ensureGitRepo(harnessRepo);
  const pathsToStage = [proposal.path, ...(options?.extraPaths ?? [])];
  if (options?.changes) {
    options.changes.stage(pathsToStage);
  } else {
    runGit(harnessRepo, ["--literal-pathspecs", "add", "-A", "--", ...pathsToStage]);
  }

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
  expectedHead?: string,
): CommitResult {
  assertCleanWorkingTree(harnessRepo);
  const changes = trackHarnessChanges(harnessRepo, expectedHead ?? runGit(harnessRepo, ["rev-parse", "HEAD"]).trim());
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

  try {
    changes.write("DECISIONS.md", () => fs.writeFileSync(decisionsPath, existing + entry + "\n", "utf8"));
    changes.stage(["DECISIONS.md"]);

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
    changes.rollback();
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
