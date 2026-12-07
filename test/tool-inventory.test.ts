import assert from "node:assert/strict";
import { test } from "node:test";
import {
  collectToolInventory,
  formatToolInventory,
  toInventoryRows,
  type ToolInfoLike,
} from "../extension/tool-inventory.ts";

test("toInventoryRows keeps direct/model-only tools and drops deferred/codemode/hidden", () => {
  const tools: ToolInfoLike[] = [
    { name: "bash", description: "Run bash", exposure: "direct" },
    { name: "advisor", description: "Consult", exposure: "model-only" },
    { name: "mcp_lazy", description: "Deferred MCP tool", exposure: "deferred" },
    { name: "internal", description: "Codemode only", exposure: "codemode" },
    { name: "secret", description: "Hidden", exposure: "hidden" },
    { name: "legacy", description: "No exposure field (treated as visible)" },
  ];
  const rows = toInventoryRows(tools);
  assert.deepEqual(
    rows.map((r) => r.name),
    ["advisor", "bash", "legacy"],
  );
});

test("toInventoryRows prefers promptGuidelines (string[]) over description and trims them", () => {
  const rows = toInventoryRows([
    {
      name: "ffgrep",
      description: "Grep file contents. Smart-case",
      promptGuidelines: [
        "ffgrep: prefer bare identifiers as patterns.",
        "ffgrep: use path for include.",
        "ffgrep: third line dropped",
      ],
      exposure: "direct",
    },
    { name: "odd", description: 42 as unknown as string, exposure: "direct" },
  ]);
  // "odd" has a non-string description and no guidelines → unusable → dropped.
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.name, "ffgrep");
  assert.match(rows[0]!.description, /prefer bare identifiers/);
  assert.match(rows[0]!.description, /path for include/);
  assert.ok(!rows[0]!.description.includes("third line"));
});

test("toInventoryRows drops tools with no usable description", () => {
  const rows = toInventoryRows([{ name: "silent", exposure: "direct" }]);
  assert.equal(rows.length, 0);
});

test("formatToolInventory renders namespace suffix and skips empty namespace", () => {
  const text = formatToolInventory([
    { name: "ctx_read", description: "Read a file", namespace: "lean-ctx" },
    { name: "bash", description: "Run bash", namespace: "" },
  ]);
  assert.match(text, /ctx_read \[lean-ctx\] — Read a file/);
  assert.match(text, /^bash — Run bash$/m);
});

test("collectToolInventory uses live getAllTools when provided", async () => {
  const rows = await collectToolInventory({
    getAllTools: () => [{ name: "bash", description: "Run bash", exposure: "direct" }],
  });
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.name, "bash");
});

test("collectToolInventory honors precollected rows (test seam)", async () => {
  const rows = await collectToolInventory({ rows: [{ name: "x", description: "d", namespace: "" }] });
  assert.equal(rows.length, 1);
});

test("formatToolInventory output stays compact (~20 tokens per tool)", () => {
  const rows = Array.from({ length: 113 }, (_, i) => ({
    name: `tool_${i}`,
    description: "x".repeat(118),
    namespace: "",
  }));
  const text = formatToolInventory(rows);
  // 113 tools * ~125 chars ≈ 14k chars ≈ 3.5-4.5k tokens — bounded, not exploding.
  assert.ok(text.length < 16_000, `inventory too long: ${text.length}`);
});
