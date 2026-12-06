import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { appendRunLog, createRunLog } from "../extension/run-log.ts";

test("run log appends one structured record in the state directory", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "retro-run-log-"));
  const record = createRunLog({ proposer: { model: "m" } }, "dry-run", "tree");
  appendRunLog(path.join(dir, "state.json"), record);
  const lines = fs.readFileSync(path.join(dir, "run.jsonl"), "utf8").trim().split("\n");
  assert.equal(lines.length, 1);
  const parsed = JSON.parse(lines[0]!);
  assert.ok(parsed.promptHash);
  assert.equal(parsed.mode, "dry-run");
  fs.rmSync(dir, { recursive: true, force: true });
});
