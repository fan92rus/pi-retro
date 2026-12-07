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

/** One compact inventory row for the LLM prompts. */
export interface ToolInventoryRow {
  name: string;
  description: string;
  namespace: string;
}

/** Structural subset of pi's ToolInfo — no dependency on the pi package. */
export interface ToolInfoLike {
  name: string;
  description?: unknown;
  promptGuidelines?: unknown;
  exposure?: string;
  namespace?: string;
}

const VISIBLE_EXPOSURES = new Set(["direct", "model-only"]);
const MAX_DESCRIPTION_CHARS = 120;
const MAX_GUIDELINE_LINES = 2;

function firstLine(text: unknown, maxChars: number): string {
  const raw = typeof text === "string" ? text : "";
  const line = raw
    .split("\n")
    .map((l) => l.trim())
    .find((l) => l.length > 0) ?? "";
  return line.length > maxChars ? line.slice(0, maxChars - 1) + "…" : line;
}

/**
 * Compact a tool's guidance for the prompt: pi's promptGuidelines (string[] of
 * "when to prefer this tool" rules written by the extension authors) if
 * present, else the description's first line.
 */
function toolGuidance(tool: ToolInfoLike): string {
  const pg = tool.promptGuidelines;
  if (Array.isArray(pg)) {
    const lines = pg
      .filter((l): l is string => typeof l === "string" && l.trim().length > 0)
      .map((l) => (l.length > MAX_DESCRIPTION_CHARS ? l.slice(0, MAX_DESCRIPTION_CHARS - 1) + "…" : l))
      .slice(0, MAX_GUIDELINE_LINES);
    if (lines.length > 0) {
      return lines.join(" | ");
    }
  }
  return firstLine(tool.description, MAX_DESCRIPTION_CHARS);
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
    rows.push({ name: tool.name, description, namespace: tool.namespace ?? "" });
  }
  rows.sort((a, b) => a.name.localeCompare(b.name));
  return rows;
}

/**
 * Render rows as a compact prompt section body (~20 tokens per tool).
 * Deferred MCP tools are excluded upstream: they are not visible to the model
 * in live sessions either.
 */
export function formatToolInventory(rows: ToolInventoryRow[]): string {
  return rows
    .map((r) => (r.namespace ? `${r.name} [${r.namespace}] — ${r.description}` : `${r.name} — ${r.description}`))
    .join("\n");
}

interface PiSdkModule {
  createAgentSession: (options?: Record<string, unknown>) => Promise<{
    session: { getAllTools: () => ToolInfoLike[]; dispose?: () => void };
  }>;
}

const execAsync = promisify(execCb);

/** Candidate pi SDK entry points, most specific first. */
async function piSdkCandidates(explicitPath?: string): Promise<string[]> {
  const candidates: string[] = [];
  if (explicitPath) {
    candidates.push(explicitPath);
  }
  // Windows npm shims (pi.cmd) live next to node_modules; resolve via `where`/`which`.
  try {
    const probe = process.platform === "win32" ? "where pi" : "which pi";
    const { stdout } = await execAsync(probe, { timeout: 10_000, maxBuffer: 1024 * 1024 });
    for (const line of stdout.split(/\r?\n/)) {
      const bin = line.trim();
      if (!bin) continue;
      const dir = path.dirname(path.resolve(bin));
      candidates.push(
        path.join(dir, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "index.js"),
      );
    }
  } catch {
    // pi not on PATH: fall through to explicit-path error.
  }
  return candidates;
}

/**
 * Resolve the installed pi SDK without a package dependency: pi-retro always
 * runs inside or beside a pi installation, so the npm tree next to the `pi`
 * binary is the same package. Throws with an actionable message otherwise.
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
    `Cannot locate the pi SDK for tool inventory${candidates.length ? ` (tried ${candidates.join(", ")})` : ""}: ${lastError instanceof Error ? lastError.message : String(lastError)}`,
  );
}

/**
 * Collect the live tool inventory. Prefers a provided pi session / extension
 * context (`getAllTools`, 0ms); falls back to a throwaway headless pi session
 * (createAgentSession, ~15s) so node drivers without a live session get the
 * same data. Accepts a pre-collected row list to keep callers testable.
 */
import { exec as execCb } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import { pathToFileURL } from "node:url";

export async function collectToolInventory(
  options: {
    /** Live session tools (extension context) — preferred, zero cost. */
    getAllTools?: () => ToolInfoLike[];
    /** Pre-collected rows (tests / precomputed). */
    rows?: ToolInventoryRow[];
    /** Explicit pi SDK module URL for the headless fallback. */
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
