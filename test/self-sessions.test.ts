import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { collectSelfSessions } from "../extension/self-sessions.ts";

test("self digests fail closed for empty and malformed run logs", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "retro-self-"));
  const file = path.join(dir, "run.jsonl");
  fs.writeFileSync(file, "");
  assert.deepEqual(collectSelfSessions({ runLogPath: file, maxExcerptChars: 200 }).digests, []);
  fs.writeFileSync(file, "{broken\n{}");
  assert.deepEqual(collectSelfSessions({ runLogPath: file, maxExcerptChars: 200 }).digests, []);
  fs.rmSync(dir, { recursive: true, force: true });
});
