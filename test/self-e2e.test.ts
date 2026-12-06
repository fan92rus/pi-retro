import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { validateConfig } from "../extension/config.ts";
import { runRetro } from "../extension/retro.ts";
import { collectSelfSessions } from "../extension/self-sessions.ts";
import type { LlmClient } from "../extension/llm.ts";
import pairs from "./fixtures/retro-replay-pairs.json" with { type: "json" };

test("deterministic self-mode replay records three complete runs", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "retro-self-e2e-"));
  const harnessRepo = path.join(root, "harness");
  const sessionsDir = path.join(root, "sessions");
  const stateFile = path.join(root, "state.json");
  const runLogPath = path.join(root, "run.jsonl");
  const stagedDir = path.join(root, "staged");
  fs.mkdirSync(harnessRepo, { recursive: true });
  fs.mkdirSync(sessionsDir, { recursive: true });
  fs.writeFileSync(path.join(harnessRepo, "AGENTS.md"), "# Harness\n");
  fs.writeFileSync(path.join(harnessRepo, "DECISIONS.md"), "# Decisions\n");
  execFileSync("git", ["init", "-b", "main"], { cwd: harnessRepo, stdio: "ignore" });
  const config = validateConfig({
    harnessRepo, sessionsDir, stateFile,
    proposer: { provider: "openai-compatible", baseUrl: "http://localhost:1234/v1", model: "mock" },
    judge: { provider: "openai-compatible", baseUrl: "http://localhost:1234/v1", model: "mock" },
    maxProposalsPerRun: 3,
  });
  let llmCalls = 0;
  const llm: LlmClient = { async complete() { llmCalls += 1; return "[]"; } };
  const previous = process.env.RETRO_STAGED_DIR;
  process.env.RETRO_STAGED_DIR = stagedDir;
  try {
    for (let i = 0; i < 3; i++) {
      llmCalls = 0;
      await runRetro(config, { selfMode: true, llm });
      assert.ok(llmCalls <= 10, `run ${i + 1} made ${llmCalls} LLM calls`);
    }
  } finally {
    if (previous === undefined) delete process.env.RETRO_STAGED_DIR;
    else process.env.RETRO_STAGED_DIR = previous;
  }
  const records = fs.readFileSync(runLogPath, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(records.length, 3);
  for (const record of records) {
    assert.ok(record.runId);
    assert.ok(record.promptHash);
    assert.ok(Array.isArray(record.phases));
    assert.doesNotMatch(JSON.stringify(record), /MissingSessionID|abort/i);
  }
  assert.equal(collectSelfSessions({ runLogPath, maxExcerptChars: 200 }).digests.length, 3);
  assert.ok(pairs.duplicatePairs.length >= 4);
  assert.ok(pairs.nonDuplicatePairs.length >= 1);
  fs.rmSync(root, { recursive: true, force: true });
});
