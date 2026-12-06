#!/usr/bin/env node
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";

export function buildBdLeaf(issue, parent) {
  if (!issue || issue.kind !== "code_issue") throw new Error("Expected a code_issue.");
  if (typeof parent !== "string" || !parent.trim()) throw new Error("Parent epic is required.");
  for (const key of ["title", "targetPath", "acceptance", "testCommand"]) {
    if (typeof issue[key] !== "string" || !issue[key].trim()) throw new Error(`Missing ${key}.`);
  }
  const files = issue.targetPath.trim();
  if (/[()]|\bor\b/i.test(files)) throw new Error("Files must be literal paths without alternatives.");
  if (/[\r\n]/.test(files)) throw new Error("Files must be a literal CSV value.");
  return {
    title: issue.title.trim(),
    parent: parent.trim(),
    description: `Files: ${files}\nAcceptance: ${issue.acceptance.trim()}\nTest command: ${issue.testCommand.trim()}`,
  };
}

async function main() {
  const { values, positionals } = parseArgs({ options: { parent: { type: "string" }, apply: { type: "boolean", default: false } }, allowPositionals: true });
  if (positionals.length !== 1 || !values.parent) throw new Error("Usage: retro-to-bd.mjs <issue.json> --parent <epic> [--apply]");
  const issue = JSON.parse(await (await import("node:fs/promises")).readFile(positionals[0], "utf8"));
  const payload = buildBdLeaf(issue, values.parent);
  if (!values.apply) { process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`); return; }
  const { spawnSync } = await import("node:child_process");
  const result = spawnSync("bd", ["create", "--parent", payload.parent, "--title", payload.title, "--description", payload.description], { stdio: "inherit" });
  if (result.status !== 0) process.exitCode = result.status ?? 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().catch((error) => { console.error(error.message); process.exitCode = 1; });
