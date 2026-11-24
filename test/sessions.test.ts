import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  buildSessionDigest,
  collectSessions,
  parseSessionJsonl,
} from "../extension/sessions.ts";

function jsonl(records: unknown[]): string {
  return records.map((r) => JSON.stringify(r)).join("\n") + "\n";
}

test("parseSessionJsonl follows only the active branch and drops non-message entries", () => {
  const content = jsonl([
    { type: "session", version: 3, id: "sess-1", cwd: "/home/alice/repo", timestamp: "2026-11-24T10:00:00Z" },
    { type: "message", id: "m1", parentId: null, message: { role: "user", content: [{ type: "text", text: "Fix bug" }] } },
    // Abandoned branch off m1
    { type: "message", id: "m2-abandoned", parentId: "m1", message: { role: "assistant", content: [{ type: "text", text: "Abandoned reply" }] } },
    // Non-message entries on active branch
    { type: "compaction", id: "c1", parentId: "m1", summary: "compacted" },
    { type: "usage", id: "u1", parentId: "c1", tokens: 1234 },
    { type: "label", id: "l1", parentId: "u1", name: "checkpoint" },
    { type: "custom", id: "x1", parentId: "l1", payload: {} },
    // Active branch continues from x1
    {
      type: "message",
      id: "m2-active",
      parentId: "x1",
      message: {
        role: "assistant",
        content: [
          { type: "text", text: "Running targeted test" },
          { type: "toolCall", name: "bash" },
        ],
      },
    },
    {
      type: "message",
      id: "m3-tool",
      parentId: "m2-active",
      message: {
        role: "toolResult",
        toolName: "bash",
        isError: true,
        content: [{ type: "text", text: "FAIL test/foo.test.ts" }],
      },
    },
  ]);

  const { header, messages } = parseSessionJsonl(content);
  assert.equal(header.id, "sess-1");
  assert.equal(messages.length, 3);
  assert.deepEqual(
    messages.map((m) => m.id),
    ["m1", "m2-active", "m3-tool"],
  );
  assert.deepEqual(messages[1]?.toolCalls, ["bash"]);
  assert.equal(messages[2]?.isError, true);
  assert.equal(messages[2]?.toolName, "bash");
});

test("parseSessionJsonl guards against parentId cycles", () => {
  const content = jsonl([
    { type: "session", version: 3, id: "cycle-sess" },
    { type: "message", id: "a", parentId: "b", message: { role: "user", content: "loop A" } },
    { type: "message", id: "b", parentId: "a", message: { role: "assistant", content: "loop B" } },
  ]);

  const { messages } = parseSessionJsonl(content);
  assert.equal(messages.length, 2);
});

test("buildSessionDigest extracts friction signals, truncates excerpts, and scrubs secrets", () => {
  const longText = "A".repeat(400) + " OPENAI_API_KEY=sk-proj-secret12345678901234567890";
  const content = jsonl([
    { type: "session", version: 3, id: "sess-friction", cwd: "/home/bob/app" },
    { type: "message", id: "1", parentId: null, message: { role: "user", content: longText } },
    { type: "message", id: "2", parentId: "1", message: { role: "assistant", content: [{ type: "toolCall", name: "bash" }] } },
    { type: "message", id: "3", parentId: "2", message: { role: "toolResult", toolName: "bash", isError: true, content: "Command failed with exit code 1" } },
    { type: "message", id: "4", parentId: "3", message: { role: "assistant", content: [{ type: "toolCall", name: "bash" }] } },
    { type: "message", id: "5", parentId: "4", message: { role: "assistant", content: [{ type: "toolCall", name: "bash" }] } },
    { type: "message", id: "6", parentId: "5", message: { role: "user", content: "No, don't run the full test suite, run only unit tests instead." } },
    { type: "message", id: "7", parentId: "6", message: { role: "assistant", content: "Stopping", stopReason: "aborted" } },
  ]);

  const digest = buildSessionDigest(content, "/home/bob/.pi/agent/sessions/proj/s1.jsonl", 1000, 120);
  assert.equal(digest.sessionId, "sess-friction");
  assert.equal(digest.cwd, "~/app");
  assert.equal(digest.toolErrorCount, 1);

  const kinds = new Set(digest.frictionSignals.map((s) => s.kind));
  assert.ok(kinds.has("tool_error"));
  assert.ok(kinds.has("repeated_tool"));
  assert.ok(kinds.has("user_correction"));
  assert.ok(kinds.has("abort"));

  const combined = digest.excerpts.join("\n");
  assert.ok(!combined.includes("sk-proj-secret"));
  assert.ok(digest.excerpts[0]!.length <= 130); // "USER: " + 120 chars
});

test("collectSessions scans nested project dirs and respects lastRunIso + processedSessions", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-retro-sessions-"));
  try {
    const projDir = path.join(tmpDir, "project-a");
    fs.mkdirSync(projDir, { recursive: true });

    const oldFile = path.join(projDir, "old.jsonl");
    const newFile = path.join(projDir, "new.jsonl");
    const sample = jsonl([
      { type: "session", version: 3, id: "s-old" },
      { type: "message", id: "1", parentId: null, message: { role: "user", content: "hello" } },
    ]);
    fs.writeFileSync(oldFile, sample, "utf8");
    fs.writeFileSync(newFile, sample.replace("s-old", "s-new"), "utf8");

    const oldTime = new Date("2026-11-20T10:00:00Z");
    const newTime = new Date("2026-11-24T12:00:00Z");
    fs.utimesSync(oldFile, oldTime, oldTime);
    fs.utimesSync(newFile, newTime, newTime);

    const first = collectSessions({
      sessionsDir: tmpDir,
      lastRunIso: "2026-11-22T00:00:00Z",
      maxExcerptChars: 200,
    });
    assert.equal(first.digests.length, 1);
    assert.equal(first.digests[0]?.sessionId, "s-new");

    // Re-running with processedMap should skip already-processed file
    const second = collectSessions({
      sessionsDir: tmpDir,
      lastRunIso: "2026-11-22T00:00:00Z",
      processedSessions: first.processedMap,
      maxExcerptChars: 200,
    });
    assert.equal(second.digests.length, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
