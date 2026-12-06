import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { buildBdLeaf } = require("../scripts/retro-to-bd.mjs");

const issue = { kind: "code_issue", title: "Fix retry", targetPath: "extension/retro.ts,test/retro.test.ts", acceptance: "Retries stop after limit", testCommand: "node --test test/retro.test.ts" };

test("builds a leaf payload with explicit parent and literal CSV fields", () => {
  assert.deepEqual(buildBdLeaf(issue, "retro-22s.6"), {
    title: "Fix retry", parent: "retro-22s.6",
    description: "Files: extension/retro.ts,test/retro.test.ts\nAcceptance: Retries stop after limit\nTest command: node --test test/retro.test.ts",
  });
});

test("rejects parenthetical alternatives and non-code issues", () => {
  assert.throws(() => buildBdLeaf({ ...issue, targetPath: "a.ts (or b.ts)" }, "retro-22s.6"), /alternatives/);
  assert.throws(() => buildBdLeaf({ ...issue, kind: "harness_patch" }, "retro-22s.6"), /code_issue/);
});
