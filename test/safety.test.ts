import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { applyHarnessEdit, validateSkillEdit } from "../extension/harness.ts";
import { assertCleanWorkingTree, resetWorkingTree } from "../extension/git.ts";
import { createFetchLlmClient } from "../extension/llm.ts";
import { setupHarnessRepo } from "../extension/setup.ts";
import { assertValidSha, writeFileAtomic } from "../extension/utils.ts";

test("createFetchLlmClient scrubs secrets from HTTP error bodies", async () => {
  const fakeFetch: typeof fetch = async () =>
    new Response(
      '{"error":"Invalid key sk-ant-secretvalue1234567890abcdef and Bearer tok_1234567890abcdef1234"}',
      { status: 401, headers: { "Content-Type": "application/json" } },
    );

  const client = createFetchLlmClient(fakeFetch);
  await assert.rejects(
    () =>
      client.complete(
        { provider: "openai-compatible", baseUrl: "http://localhost:1234/v1", model: "test" },
        { system: "sys", user: "usr" },
      ),
    (err: unknown) => {
      assert(err instanceof Error);
      assert(!err.message.includes("sk-ant-secretvalue"), "API key must be scrubbed");
      assert(!err.message.includes("tok_1234567890abcdef1234"), "Bearer token must be scrubbed");
      assert(err.message.includes("[REDACTED_ANTHROPIC_KEY]"));
      assert(err.message.includes("[REDACTED_TOKEN]"));
      return true;
    },
  );
});

test("writeFileAtomic writes content cleanly and leaves no temp files", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-retro-atomic-"));
  const target = path.join(tmpDir, "nested", "state.json");
  try {
    writeFileAtomic(target, '{"ok":true}\n');
    assert.equal(fs.readFileSync(target, "utf8"), '{"ok":true}\n');
    const files = fs.readdirSync(path.dirname(target));
    assert.deepEqual(files, ["state.json"]);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("resetWorkingTree restores modified and untracked files to a clean HEAD", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-retro-reset-"));
  const repoDir = path.join(tmpDir, "harness");
  try {
    setupHarnessRepo(repoDir);
    fs.writeFileSync(path.join(repoDir, "AGENTS.md"), "dirty edit\n", "utf8");
    fs.writeFileSync(path.join(repoDir, "skills", "untracked.md"), "stray\n", "utf8");

    assert.throws(() => assertCleanWorkingTree(repoDir));
    resetWorkingTree(repoDir);
    assertCleanWorkingTree(repoDir);
    assert.equal(fs.existsSync(path.join(repoDir, "skills", "untracked.md")), false);
    const status = execFileSync("git", ["status", "--porcelain"], {
      cwd: repoDir,
      encoding: "utf8",
    }).trim();
    assert.equal(status, "");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("assertValidSha accepts hex SHAs and rejects unsafe refs", () => {
  assert.equal(assertValidSha("  a1b2c3d  "), "a1b2c3d");
  assert.throws(() => assertValidSha("--exec=bad"));
  assert.throws(() => assertValidSha("abc"));
  assert.throws(() => assertValidSha("HEAD~1"));
});

test("validateSkillEdit enforces pi's SKILL.md layout; scripts land executable inside a skill", () => {
  const ok = "---\nname: heavy-runs\ndescription: Use before long or privileged runs.\n---\n# Body\n";
  const tree = [{ path: "skills/heavy-runs/SKILL.md", content: ok }];
  validateSkillEdit("skills/heavy-runs/SKILL.md", ok, []);
  validateSkillEdit("skills/heavy-runs/scripts/check.sh", "#!/bin/sh\n", tree);
  validateSkillEdit("skills/old.md", null, []); // deleting legacy files stays allowed
  validateSkillEdit("AGENTS.md", "# x\n", []);

  assert.throws(() => validateSkillEdit("skills/heavy-runs.md", ok, []), /SKILL\.md/);
  assert.throws(() => validateSkillEdit("skills/heavy-runs/SKILL.md", "# no frontmatter\n", []), /frontmatter/);
  assert.throws(() => validateSkillEdit("skills/heavy-runs/SKILL.md", "---\nname: heavy-runs\n---\n", []), /description/);
  assert.throws(() => validateSkillEdit("skills/heavy-runs/SKILL.md", "---\ndescription: >\n  multi\n---\n", []), /single-line/);
  assert.throws(() => validateSkillEdit("skills/heavy-runs/SKILL.md", ok.replace("name: heavy-runs", "name: other"), []), /match the folder/);
  assert.throws(() => validateSkillEdit("skills/Bad_Name/SKILL.md", ok, []), /lowercase/);
  assert.throws(() => validateSkillEdit("skills/missing/scripts/x.sh", "#!/bin/sh\n", tree), /existing skills\/missing/);

  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "pi-retro-skill-"));
  try {
    applyHarnessEdit(repo, { path: "skills/heavy-runs/scripts/check.sh", content: "#!/bin/sh\necho ok" });
    assert.equal(fs.statSync(path.join(repo, "skills/heavy-runs/scripts/check.sh")).mode & 0o111, 0o111);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
