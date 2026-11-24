import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { commitProposal, commitRejection, getRecentCommits, revertCommit } from "../extension/git.ts";
import { applyHarnessEdit, readHarnessTree, resolveHarnessPath } from "../extension/harness.ts";
import { loadHarnessHistory } from "../extension/history.ts";

function initTempHarnessRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-retro-harness-"));
  fs.writeFileSync(path.join(dir, "AGENTS.md"), "# Harness\n\nInitial rule.\n", "utf8");
  fs.writeFileSync(path.join(dir, "DECISIONS.md"), "# Rejected Proposals\n", "utf8");
  execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "pi-retro-test"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@local"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["add", "-A"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "chore: initial harness"], { cwd: dir, stdio: "ignore" });
  return dir;
}

test("resolveHarnessPath blocks path traversal, absolute paths, .git, and symlink escapes", () => {
  const repo = initTempHarnessRepo();
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-retro-outside-"));
  try {
    assert.throws(() => resolveHarnessPath(repo, "../escape.md"));
    assert.throws(() => resolveHarnessPath(repo, "/etc/passwd"));
    assert.throws(() => resolveHarnessPath(repo, ".git/config"));
    assert.throws(() => resolveHarnessPath(repo, "skills/../../escape.md"));
    assert.throws(() => resolveHarnessPath(repo, ""));

    // Symlink pointing outside repo
    fs.symlinkSync(outsideDir, path.join(repo, "evil-link"));
    assert.throws(() => resolveHarnessPath(repo, "evil-link/pwn.md"));

    // Valid paths succeed
    const ok = resolveHarnessPath(repo, "skills/testing/SKILL.md");
    assert.equal(ok.relativePath, "skills/testing/SKILL.md");
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
  }
});

test("atomic commit, rejection log, revert, and full history budget handling", () => {
  const repo = initTempHarnessRepo();
  try {
    // 1. Adopt a proposal
    applyHarnessEdit(repo, {
      path: "AGENTS.md",
      content: "# Harness\n\nInitial rule.\n- Run targeted tests first.\n",
    });
    const adoptCommit = commitProposal(
      repo,
      {
        id: "targeted-tests",
        action: "update",
        path: "AGENTS.md",
        title: "Run targeted tests before full suite",
        rationale: "Avoid slow feedback loops.",
        evidence: ["session s1: user asked to run single test file"],
        historyCheck: "No conflicts.",
      },
      { verdict: "adopt", reason: "Clear recurring friction.", oscillationRisk: "none" },
      "model-proposer",
      "model-judge",
    );
    assert.equal(adoptCommit.committed, true);
    assert.ok(adoptCommit.sha);

    // 2. Log a rejection to DECISIONS.md
    const rejectCommit = commitRejection(
      repo,
      {
        id: "ban-grep",
        action: "add",
        path: "skills/no-grep.md",
        title: "Never use grep",
        rationale: "Too noisy",
        evidence: ["session s2: one error"],
        historyCheck: "None",
      },
      { verdict: "reject", reason: "Too broad based on single incident.", oscillationRisk: "low" },
      "model-proposer",
      "model-judge",
      "2026-11-24T12:00:00Z",
    );
    assert.equal(rejectCommit.committed, true);

    // 3. Revert the adopted commit
    const rev = revertCommit(repo, adoptCommit.sha!);
    assert.ok(rev.revertSha);

    // Verify recent commits list
    const recent = getRecentCommits(repo, 5);
    assert.equal(recent.length, 4);
    assert.ok(recent[0]?.subject.startsWith("Revert "));

    // 4. Full history within budget includes diffs and DECISIONS.md
    const fullHistory = loadHarnessHistory(repo, 100_000);
    assert.equal(fullHistory.commitCount, 4);
    assert.equal(fullHistory.truncatedDiffs, false);
    assert.ok(fullHistory.gitHistory.includes("retro(update): Run targeted tests before full suite"));
    assert.ok(fullHistory.gitHistory.includes("This reverts commit"));
    assert.ok(fullHistory.decisions.includes("Never use grep"));
    assert.ok(fullHistory.decisions.includes("Too broad based on single incident."));

    // 5. Budget-exceeded history keeps ALL commit headers + full diffs for revert commits
    const budgetedHistory = loadHarnessHistory(repo, 200);
    assert.equal(budgetedHistory.truncatedDiffs, true);
    assert.ok(budgetedHistory.gitHistory.includes("chore: initial harness"));
    assert.ok(budgetedHistory.gitHistory.includes("retro(update): Run targeted tests before full suite"));
    assert.ok(budgetedHistory.gitHistory.includes("This reverts commit"));

    // 6. readHarnessTree returns clean tree without .git
    const tree = readHarnessTree(repo);
    assert.deepEqual(
      tree.map((f) => f.path),
      ["AGENTS.md", "DECISIONS.md"],
    );
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
