/**
 * Live tool inventory for retro prompts.
 *
 * The retro LLM phases (spotter, drafter, reviewer, judge) see the harness tree
 * but never the machine's real tool arsenal, so tool-choice friction cannot be
 * mapped to actually available tools. This module collects the inventory from
 * the pi SDK — the same source every pi session uses — so live `/retro` runs
 * (via ExtensionContext.getAllTools) and headless drivers (via a throwaway
 * createAgentSession) feed identical data.
 */
import { exec as execCb } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";

import { scrubSecrets } from "./scrub.ts";

const execAsync = promisify(execCb);

/** One compact inventory row for the LLM prompts. */
export interface ToolInventoryRow {
  name: string;
  description: string;
  namespace: string;
}

/** Structural subset of pi's ToolNamespace — pi exposes it as `{ name }`. */
export interface ToolNamespaceLike {
  name: string;
}

/** Structural subset of pi's ToolInfo — no dependency on the pi package. */
export interface ToolInfoLike {
  name: string;
  description?: unknown;
  promptGuidelines?: unknown;
  exposure?: string;
  namespace?: string | ToolNamespaceLike;
}

const VISIBLE_EXPOSURES = new Set(["direct", "model-only"]);
// pi's ToolInfo always carries exposure; treat hand-built fixtures without one as visible.
const MAX_DESCRIPTION_CHARS = 120;
const MAX_GUIDELINE_LINES = 2;
/** Purpose first, then the first usage rule — guidelines alone lose the "what is this". */
const MAX_ROWS = 150;
const MAX_INVENTORY_CHARS = 16_000;

function firstLine(text: unknown, maxChars: number): string {
  const raw = typeof text === "string" ? text : "";
  const line = raw
    .split("\n")
    .map((l) => l.trim())
    .find((l) => l.length > 0) ?? "";
  return line.length > maxChars ? line.slice(0, maxChars - 1) + "…" : line;
}

function normalizeNamespace(ns: ToolInfoLike["namespace"]): string {
  if (typeof ns === "string") {
    return ns;
  }
  return ns && typeof ns === "object" && typeof ns.name === "string" ? ns.name : "";
}

/**
 * Compact a tool's guidance for the prompt: purpose (description first line)
 * plus the first pi promptGuideline (extension-authored "when to prefer"
 * rule). Guidelines alone lose the purpose half; description alone loses the
 * usage rule.
 */
function toolGuidance(tool: ToolInfoLike): string {
  const purpose = firstLine(tool.description, MAX_DESCRIPTION_CHARS);
  const pg = tool.promptGuidelines;
  let rule = "";
  if (Array.isArray(pg)) {
    const first = pg.find((l): l is string => typeof l === "string" && l.trim().length > 0);
    if (first) {
      rule = first.length > MAX_DESCRIPTION_CHARS ? first.slice(0, MAX_DESCRIPTION_CHARS - 1) + "…" : first.trim();
    }
  }
  if (purpose && rule) {
    return `${purpose}. Use when: ${rule}`;
  }
  return purpose || rule;
}

/** Filter and compact raw pi ToolInfo entries into prompt rows. */
export function toInventoryRows(tools: ToolInfoLike[]): ToolInventoryRow[] {
  const rows: ToolInventoryRow[] = [];
  for (const tool of tools) {
    if (tool.exposure !== undefined && !VISIBLE_EXPOSURES.has(tool.exposure)) {
      continue;
    }
    const description = toolGuidance(tool);
    if (!description) {
      continue;
    }
    rows.push({ name: tool.name, description, namespace: normalizeNamespace(tool.namespace) });
  }
  rows.sort((a, b) => a.name.localeCompare(b.name));
  return rows;
}

/**
 * Render rows as a compact prompt section body. Hard caps: MAX_ROWS rows and
 * MAX_INVENTORY_CHARS characters (~4k tokens) so a machine with hundreds of
 * direct MCP tools cannot silently multiply per-phase prompt cost. Truncation
 * is marked so the model knows the list is partial. Output is scrubbed —
 * descriptions come from extensions/MCP servers (untrusted author text).
 */
export function formatToolInventory(rows: ToolInventoryRow[]): string {
  const capped = rows.slice(0, MAX_ROWS);
  const lines = capped.map((r) =>
    r.namespace ? `${r.name} [${r.namespace}] — ${r.description}` : `${r.name} — ${r.description}`,
  );
  let text = lines.join("\n");
  let truncated = rows.length > capped.length;
  if (text.length > MAX_INVENTORY_CHARS) {
    text = text.slice(0, MAX_INVENTORY_CHARS);
    truncated = true;
  }
  if (truncated) {
    text += `\n(+${rows.length - capped.length} more tools omitted — list capped for budget)`;
  }
  return scrubSecrets(text);
}

interface PiSdkModule {
  createAgentSession: (options?: Record<string, unknown>) => Promise<{
    session: { getAllTools: () => ToolInfoLike[]; dispose?: () => void };
  }>;
}

/** Candidate pi SDK entry points, most specific first. Only real pi installs pass. */
async function piSdkCandidates(explicitPath?: string): Promise<string[]> {
  const candidates: string[] = [];
  if (explicitPath) {
    candidates.push(explicitPath);
  }
  // Windows npm shims (pi.cmd) live next to node_modules; resolve via `where`/`which`.
  try {
    const probe = process.platform === "win32" ? "where pi" : "which pi";
    const { stdout } = await execAsync(probe, { timeout: 10_000, maxBuffer: 1024 * 1024 });
    const seen = new Set<string>();
    for (const line of stdout.split(/\r?\n/)) {
      const bin = line.trim();
      if (!bin) continue;
      // Symlinked POSIX installs: /usr/local/bin/pi -> /usr/local/lib/..., so also
      // resolve the real location before deriving the sibling node_modules path.
      for (const dir of new Set([path.dirname(path.resolve(bin)), path.dirname(fs.realpathSync(path.resolve(bin)))])) {
        const candidate = path.join(dir, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "index.js");
        if (!seen.has(candidate)) {
          seen.add(candidate);
          candidates.push(candidate);
        }
      }
    }
  } catch {
    // pi not on PATH or realpath unavailable: explicit-path candidates only.
  }
  // Trust boundary: a PATH entry named "pi" must actually BE pi — verify the
  // sibling package manifest before importing (a same-named file in a writable
  // PATH directory would otherwise turn into code execution).
  return candidates.filter((candidate) => {
    try {
      const manifest = JSON.parse(fs.readFileSync(path.resolve(candidate, "../../package.json"), "utf8")) as {
        name?: unknown;
      };
      return manifest.name === "@earendil-works/pi-coding-agent" && fs.existsSync(candidate);
    } catch {
      return false;
    }
  });
}

/**
 * Resolve the installed pi SDK without a package dependency: pi-retro always
 * runs inside or beside a pi installation, so the npm tree next to the `pi`
 * binary is the same package (verified by package manifest). Throws with an
 * actionable message otherwise.
 */
export async function importPiSdk(piPackagePath?: string): Promise<PiSdkModule> {
  const candidates = await piSdkCandidates(piPackagePath);
  let lastError: unknown;
  for (const candidate of candidates) {
    try {
      const fileUrl = pathToFileURL(candidate).href;
      return (await import(fileUrl)) as PiSdkModule;
    } catch (err) {
      lastError = err;
    }
  }
  throw new Error(
    `Cannot locate the pi SDK for tool inventory${candidates.length ? ` (tried ${candidates.join(", ")})` : " (pi not found on PATH)"}: ${lastError instanceof Error ? lastError.message : String(lastError)}`,
  );
}

/**
 * Collect the live tool inventory. Prefers a provided pi session / extension
 * context (`getAllTools`, 0ms); falls back to a throwaway headless pi session
 * (createAgentSession, ~15s) so node drivers without a live session get the
 * same data. Accepts a pre-collected row list to keep callers testable.
 */
export async function collectToolInventory(
  options: {
    /** Live session tools (extension context) — preferred, zero cost. */
    getAllTools?: () => ToolInfoLike[];
    /** Pre-collected rows (tests / precomputed). */
    rows?: ToolInventoryRow[];
    /** Explicit pi SDK module path for the headless fallback. */
    piPackagePath?: string;
    cwd?: string;
    agentDir?: string;
  } = {},
): Promise<ToolInventoryRow[]> {
  if (options.rows) {
    return options.rows;
  }
  if (options.getAllTools) {
    return toInventoryRows(options.getAllTools());
  }
  const pi = await importPiSdk(options.piPackagePath);
  const sessionOptions: Record<string, unknown> = { cwd: options.cwd ?? process.cwd() };
  if (options.agentDir !== undefined) {
    sessionOptions.agentDir = options.agentDir;
  }
  const { session } = await pi.createAgentSession(sessionOptions);
  try {
    return toInventoryRows(session.getAllTools());
  } finally {
    session.dispose?.();
  }
}
