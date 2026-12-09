import fs from "node:fs";
import path from "node:path";
import { scrubSecrets } from "./scrub.ts";

export interface SessionHeader {
  id: string;
  cwd?: string;
  timestamp?: string;
  version?: number;
}

export interface NormalizedMessage {
  id: string;
  parentId: string | null;
  role: "user" | "assistant" | "toolResult";
  text: string;
  toolCalls: string[];
  toolCallArguments?: unknown[];
  /** Short scrubbed preview of each tool call's arguments (parallel to toolCalls). */
  toolCallPreviews?: string[];
  toolName?: string;
  isError: boolean;
  aborted: boolean;
  timestamp?: string;
  /** Provider-reported `usage.totalTokens` for this message (0 if absent). */
  tokens: number;
}

export interface FrictionSignal {
  kind: "tool_error" | "repeated_tool" | "user_correction" | "abort" | "inefficiency";
  detail: string;
}

export interface FrictionContextTurn {
  role: "user" | "assistant" | "toolResult";
  text: string;
}

export interface FrictionSnapshot {
  kind: FrictionSignal["kind"];
  detail: string;
  /** Scrubbed turns leading up to the friction event (for counterfactual replay evals). */
  context: FrictionContextTurn[];
}

export interface SessionDigest {
  sessionId: string;
  filePath: string;
  mtimeMs: number;
  cwd?: string;
  timestamp?: string;
  turnCount: number;
  /** Real provider token usage summed over the active branch (0 if the session has none). */
  totalTokens?: number;
  toolErrorCount: number;
  frictionSignals: FrictionSignal[];
  frictionSnapshots?: FrictionSnapshot[];
  excerpts: string[];
}

export interface CollectSessionsOptions {
  sessionsDir: string;
  lastRunIso: string | null;
  processedSessions?: Record<string, number>;
  maxExcerptChars: number;
  /** Max unprocessed sessions to scan per run (newest first; 0 or omitted = unlimited). */
  maxSessionsPerRun?: number;
}

interface RawEntry {
  type?: string;
  id?: string;
  parentId?: string | null;
  version?: number;
  cwd?: string;
  timestamp?: string;
  message?: {
    role?: string;
    content?: unknown;
    toolName?: string;
    isError?: boolean;
    stopReason?: string;
    errorMessage?: string;
    usage?: { totalTokens?: unknown };
  };
  role?: string;
  content?: unknown;
  toolName?: string;
  isError?: boolean;
  stopReason?: string;
}

const CORRECTION_PATTERNS: RegExp[] = [
  /^\s*(no|nope|nah|stop|wait|cancel|abort)\b[,!.\s]/i,
  /\b(don'?t|do not|never)\s+(do|run|edit|touch|change|use|modify|delete|commit)\b/i,
  /\b(instead of|rather than|not what i|you didn'?t|why did you|that'?s wrong|wrong file|try again|revert that|undo that)\b/i,
  /^\s*actually[,\s]/i,
];

/**
 * Orchestration frames are engine-to-worker instructions (taskflow/agile campaigns), not
 * owner feedback. They routinely contain rule text like "HARD RULES: never call bd, never
 * edit .beads/" that matches correction regexes and would poison friction stats with
 * protocol noise. A false negative (a real correction phrased as a task brief) is far
 * cheaper than a false positive here.
 */
function isOrchestrationFrame(text: string): boolean {
  if (/^Task: /.test(text.trim())) {
    return true;
  }
  return text.includes(".taskflow-mvp/");
}

function truncateText(text: string, maxChars: number): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (normalized.length <= maxChars) {
    return normalized;
  }
  return normalized.slice(0, Math.max(0, maxChars - 1)).trimEnd() + "…";
}

const TOOL_CALL_PREVIEW_CHARS = 80;

function summarizeToolCallArguments(args: unknown): string {
  if (args === undefined || args === null) {
    return "";
  }
  if (typeof args === "string") {
    return args.trim();
  }
  if (typeof args !== "object") {
    return "";
  }
  const entries = Object.entries(args as Record<string, unknown>).filter(
    ([, value]) => value !== undefined && value !== null && value !== "",
  );
  if (entries.length === 0) {
    return "";
  }
  return entries.map(([key, value]) => `${key}=${JSON.stringify(value)}`).join(", ");
}

function extractContent(content: unknown): {
  text: string;
  toolCalls: string[];
  toolCallPreviews: string[];
  toolCallArguments: unknown[];
} {
  if (typeof content === "string") {
    return { text: content, toolCalls: [], toolCallPreviews: [], toolCallArguments: [] };
  }
  if (!Array.isArray(content)) {
    return { text: "", toolCalls: [], toolCallPreviews: [], toolCallArguments: [] };
  }

  const textParts: string[] = [];
  const toolCalls: string[] = [];
  const toolCallPreviews: string[] = [];
  const toolCallArguments: unknown[] = [];

  for (const part of content) {
    if (typeof part === "string") {
      textParts.push(part);
      continue;
    }
    if (!part || typeof part !== "object") {
      continue;
    }
    const block = part as Record<string, unknown>;
    if (block.type === "text" && typeof block.text === "string") {
      textParts.push(block.text);
    } else if (
      (block.type === "toolCall" || block.type === "tool_use") &&
      typeof block.name === "string"
    ) {
      toolCalls.push(block.name);
      toolCallArguments.push(block.arguments ?? block.input);
      // OpenAI-style arguments (object); Anthropic-style providers may emit `input` instead.
      const summarized = summarizeToolCallArguments(block.arguments ?? block.input);
      const preview = truncateText(scrubSecrets(summarized), TOOL_CALL_PREVIEW_CHARS);
      toolCallPreviews.push(preview);
    }
  }

  return { text: textParts.join("\n"), toolCalls, toolCallPreviews, toolCallArguments };
}

/**
 * Parses a Pi JSONL v3 session file and walks backwards from the last entry
 * along parentId links to reconstruct ONLY the active branch (guarding against cycles).
 */
export function parseSessionJsonl(
  rawContent: string,
  fallbackId = "unknown-session",
): { header: SessionHeader; messages: NormalizedMessage[] } {
  const lines = rawContent.split(/\r?\n/);
  let header: SessionHeader = { id: fallbackId };
  const entriesById = new Map<string, RawEntry>();
  const orderedEntries: RawEntry[] = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    let parsed: RawEntry;
    try {
      parsed = JSON.parse(trimmed) as RawEntry;
    } catch {
      continue;
    }

    if (parsed.type === "session") {
      header = {
        id: typeof parsed.id === "string" && parsed.id.length > 0 ? parsed.id : fallbackId,
        cwd: typeof parsed.cwd === "string" ? parsed.cwd : undefined,
        timestamp: typeof parsed.timestamp === "string" ? parsed.timestamp : undefined,
        version: typeof parsed.version === "number" ? parsed.version : undefined,
      };
      continue;
    }

    orderedEntries.push(parsed);
    if (typeof parsed.id === "string" && parsed.id.length > 0) {
      entriesById.set(parsed.id, parsed);
    }
  }

  // Walk active branch backwards from the last entry that has an id
  let activeEntries: RawEntry[] = [];
  const lastWithId = [...orderedEntries].reverse().find((e) => typeof e.id === "string" && e.id.length > 0);

  if (lastWithId && lastWithId.id) {
    const visited = new Set<string>();
    let current: RawEntry | undefined = lastWithId;
    while (current) {
      if (current.id) {
        if (visited.has(current.id)) {
          break; // cycle guard
        }
        visited.add(current.id);
      }
      activeEntries.push(current);
      if (typeof current.parentId === "string" && current.parentId.length > 0) {
        current = entriesById.get(current.parentId);
      } else {
        break;
      }
    }
    activeEntries.reverse();
  } else {
    activeEntries = orderedEntries;
  }

  const messages: NormalizedMessage[] = [];
  for (let i = 0; i < activeEntries.length; i++) {
    const entry = activeEntries[i]!;
    if (entry.type !== "message") {
      continue;
    }

    const msg = entry.message ?? entry;
    const role = msg.role;
    if (role !== "user" && role !== "assistant" && role !== "toolResult") {
      continue;
    }

    const { text, toolCalls, toolCallPreviews, toolCallArguments } = extractContent(msg.content);
    const stopReason = typeof msg.stopReason === "string" ? msg.stopReason : undefined;
    const aborted = stopReason === "aborted" || stopReason === "error";

    messages.push({
      id: entry.id ?? `msg-${i}`,
      parentId: entry.parentId ?? null,
      role,
      text,
      toolCalls,
      toolCallPreviews,
      toolCallArguments,
      toolName: typeof msg.toolName === "string" ? msg.toolName : undefined,
      isError: Boolean(msg.isError),
      aborted,
      timestamp: entry.timestamp,
      tokens:
        typeof entry.message?.usage?.totalTokens === "number" ? entry.message.usage.totalTokens : 0,
    });
  }

  return { header, messages };
}

export function buildSessionDigest(
  rawContent: string,
  filePath: string,
  mtimeMs: number,
  maxExcerptChars: number,
): SessionDigest {
  const fallbackId = path.basename(filePath, ".jsonl");
  const { header, messages } = parseSessionJsonl(rawContent, fallbackId);

  const frictionSignals: FrictionSignal[] = [];
  const frictionSnapshots: FrictionSnapshot[] = [];
  const excerpts: string[] = [];
  const ineffEvents = new Map<string, { display: string; tools: Set<string>; calls: number; offsets: number[]; probes: Set<string>; probeCount: number; firstTokens: number | null; lastTokens: number | null }>();
  const recentTurns: FrictionContextTurn[] = [];
  let toolErrorCount = 0;
  let lastToolCallSignature = "";
  let consecutiveSameToolCount = 0;
  let previousWasError = false;

  const pushTurn = (role: FrictionContextTurn["role"], text: string) => {
    if (!text) {
      return;
    }
    recentTurns.push({ role, text });
    if (recentTurns.length > 6) {
      recentTurns.shift();
    }
  };

  const recordFriction = (kind: FrictionSignal["kind"], detail: string) => {
    frictionSignals.push({ kind, detail });
    if (frictionSnapshots.length < 8 && recentTurns.length > 0) {
      frictionSnapshots.push({
        kind,
        detail,
        context: recentTurns.slice(-4).map((t) => ({ ...t })),
      });
    }
  };

  for (const msg of messages) {
    const scrubbedText = scrubSecrets(msg.text);
    const shortText = truncateText(scrubbedText, maxExcerptChars);

    if (msg.role === "user") {
      if (shortText) {
        excerpts.push(`USER: ${shortText}`);
      }
      const isCorrection =
        !isOrchestrationFrame(scrubbedText) &&
        (CORRECTION_PATTERNS.some((re) => re.test(scrubbedText)) ||
          (previousWasError && scrubbedText.trim().length > 0 && scrubbedText.trim().length < 220));
      if (isCorrection && shortText) {
        recordFriction("user_correction", shortText);
      }
      pushTurn("user", shortText);
      previousWasError = false;
    } else if (msg.role === "assistant") {
      // Keep the whole excerpt inside the budget: cap the tool summary, then give the
      // remaining room to shortText. With a tiny budget (< ~30 chars for previews) fall
      // back to bare tool names so tool-choice evidence is never fully erased.
      const previewBudget = Math.max(0, maxExcerptChars - 60);
      const withPreviews = previewBudget >= 30;
      const toolSummary =
        msg.toolCalls.length > 0
          ? ` [tools: ${msg.toolCalls
              .map((name, i) => {
                const preview = withPreviews ? msg.toolCallPreviews?.[i] : undefined;
                return preview ? `${name}(${preview})` : name;
              })
              .join(", ")}]`
          : "";
      // Names-only summaries always survive (they are the floor of tool-choice evidence);
      // with-previews summaries are capped to the budget.
      const boundedSummary =
        withPreviews && toolSummary.length > previewBudget
          ? `${toolSummary.slice(0, previewBudget)}…]`
          : toolSummary;
      const textBudget = Math.max(0, maxExcerptChars - boundedSummary.length - 12);
      const boundedText = truncateText(scrubbedText, textBudget);
      if (shortText || toolSummary) {
        excerpts.push(`ASSISTANT${boundedSummary}: ${boundedText || "(tool calls only)"}`);
      }

      if (msg.toolCalls.length > 0) {
        for (let i = 0; i < msg.toolCalls.length; i++) {
          const tool = msg.toolCalls[i]!;
          const args = msg.toolCallArguments?.[i] as Record<string, unknown> | undefined;
          let target = typeof args?.path === "string" ? args.path : typeof args?.file_path === "string" ? args.file_path : "";
          let probe = "";
          if (tool === "bash" && typeof args?.command === "string") {
            const command = args.command;
            const match = command.match(/\b(?:grep|find|cat)\b[^;|&]*?(?:\s(\S+\.(?:cs|ts|js|json|md|txt)))\s*$/i);
            if (match) { target = match[1]!.replace(/^['\"]|['\"]$/g, ""); probe = command.replace(/(['\"]).*?\1/g, "TERM").replace(/\s+/g, " ").trim(); }
          }
          if (target) {
            // Normalize the comparison key: backslashes→slashes, strip the drive letter
            // ("c:/"), strip leading "./", lowercase. 'C:/repo/src/Foo.cs' and
            // './repo/src/Foo.cs' are the same file; grouping on the suffix path is a
            // cheap deterministic approximation for a diagnostic-only signal.
            const key = target
              .replaceAll("\\", "/")
              .replace(/^[a-z]:\//i, "")
              .replace(/^(\.\/)+/, "")
              .toLowerCase();
            let event = ineffEvents.get(key);
            if (!event) { event = { display: scrubSecrets(target), tools: new Set(), calls: 0, offsets: [], probes: new Set(), probeCount: 0, firstTokens: null, lastTokens: null }; ineffEvents.set(key, event); }
            event.tools.add(tool);
            event.calls += 1;
            const offset = args?.offset;
            if ((tool === "read" || tool === "ctx_read") && typeof offset === "number") event.offsets.push(offset);
            if (probe) { event.probeCount++; event.probes.add(probe); }
            if (msg.tokens > 0) { if (event.firstTokens === null) event.firstTokens = msg.tokens; event.lastTokens = msg.tokens; }
          }
        }
        const sig = msg.toolCalls.join(",");
        if (sig === lastToolCallSignature) {
          consecutiveSameToolCount += 1;
          if (consecutiveSameToolCount === 2) {
            recordFriction(
              "repeated_tool",
              `Repeated tool call pattern (${sig}) 3+ times consecutively`,
            );
          }
        } else {
          lastToolCallSignature = sig;
          consecutiveSameToolCount = 0;
        }
      }

      if (msg.aborted) {
        recordFriction("abort", shortText || "Assistant turn aborted or errored");
      }
      pushTurn("assistant", `${boundedSummary ? `${boundedSummary.trim()} ` : ""}${boundedText}`.trim());
      previousWasError = false;
    } else if (msg.role === "toolResult") {
      const toolLabel = msg.toolName ?? "tool";
      if (msg.isError) {
        toolErrorCount += 1;
        previousWasError = true;
        const detail = `${toolLabel} error: ${shortText || "(no error output)"}`;
        excerpts.push(`TOOL_ERROR(${toolLabel}): ${shortText || "(no error output)"}`);
        pushTurn("toolResult", `TOOL_ERROR(${toolLabel}): ${shortText || "(no error output)"}`);
        // The snapshot must INCLUDE the triggering error as its last context turn —
        // otherwise friction evals built from tool-only sessions get placeholder
        // context the bench runner cannot act on (retro-xud).
        recordFriction("tool_error", detail);
      } else {
        previousWasError = false;
      }
    }
  }

  for (const event of ineffEvents.values()) {
    const metrics: string[] = [];
    if (event.offsets.length >= 3) metrics.push(`paging windows=${event.offsets.length} offsets=${event.offsets.join(",")}`);
    if (event.probeCount >= 3) metrics.push(`probe repetition count=${event.probeCount}`);
    if (event.calls >= 4 && event.tools.size >= 3) metrics.push(`target churn calls=${event.calls} tools=${event.tools.size}`);
    if (event.firstTokens !== null && event.lastTokens !== null && event.lastTokens - event.firstTokens > 15000) metrics.push(`context growth tokens=${event.lastTokens - event.firstTokens}`);
    if (metrics.length) {
      // Hint picks the FIRST non-bloat metric in push order (paging -> probe -> churn);
      // that positional order is part of the contract, pinned by the paging+growth fixture test.
      const primaryMetric = metrics.find((metric) => !metric.startsWith("context growth")) ?? "";
      const hint = primaryMetric.startsWith("paging")
        ? " hint: a ranged read tool replaces offset-window paging"
        : primaryMetric.startsWith("probe")
          ? " hint: a dedicated search tool replaces repeated probes"
          : primaryMetric.startsWith("target churn")
            ? " hint: one ranged read or a targeted edit replaces tool churn"
            : "";
      const detail = `target=${event.display}; ${metrics.join("; ")}${hint ? `;${hint}` : ""}`;
      frictionSignals.push({ kind: "inefficiency", detail });
      if (frictionSnapshots.length < 8 && recentTurns.length > 0) frictionSnapshots.push({ kind: "inefficiency", detail, context: recentTurns.slice(-4).map((t) => ({ ...t })) });
    }
  }

  return {
    sessionId: header.id,
    filePath: scrubSecrets(filePath),
    mtimeMs,
    cwd: header.cwd ? scrubSecrets(header.cwd) : undefined,
    timestamp: header.timestamp,
    turnCount: messages.length,
    totalTokens: messages.reduce((sum, m) => sum + m.tokens, 0),
    toolErrorCount,
    frictionSignals,
    frictionSnapshots,
    excerpts,
  };
}

function listJsonlFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) {
    return [];
  }
  const results: string[] = [];
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const subEntries = fs.readdirSync(fullPath, { withFileTypes: true });
      for (const sub of subEntries) {
        if (sub.isFile() && sub.name.endsWith(".jsonl")) {
          results.push(path.join(fullPath, sub.name));
        }
      }
    } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
      results.push(fullPath);
    }
  }
  return results.sort();
}

/** Real token usage summed over every session file under `dir` (top-level + one level). */
export function sumSessionTokens(dir: string): number {
  let total = 0;
  for (const file of listJsonlFiles(dir)) {
    try {
      for (const m of parseSessionJsonl(fs.readFileSync(file, "utf8")).messages) {
        total += m.tokens;
      }
    } catch {
      // unreadable session file: usage is best-effort
    }
  }
  return total;
}

/** Number of session files pi-retro would scan (top-level + one project level). */
export function countSessions(sessionsDir: string): number {
  return listJsonlFiles(sessionsDir).length;
}

export function collectSessions(options: CollectSessionsOptions): {
  digests: SessionDigest[];
  processedMap: Record<string, number>;
  skippedSessionCount: number;
} {
  const files = listJsonlFiles(options.sessionsDir);
  const lastRunMs = options.lastRunIso ? Date.parse(options.lastRunIso) : null;
  const previousMap = options.processedSessions ?? {};
  const processedMap: Record<string, number> = { ...previousMap };

  const candidates: Array<{ filePath: string; mtimeMs: number }> = [];
  for (const filePath of files) {
    let stat: fs.Stats;
    try {
      stat = fs.statSync(filePath);
    } catch {
      continue;
    }

    const prevMtime = previousMap[filePath];
    if (prevMtime !== undefined && stat.mtimeMs <= prevMtime) {
      continue;
    }
    if (prevMtime === undefined && lastRunMs !== null && Number.isFinite(lastRunMs) && stat.mtimeMs <= lastRunMs) {
      continue;
    }

    candidates.push({ filePath, mtimeMs: stat.mtimeMs });
  }

  const maxSessions = options.maxSessionsPerRun ?? 0;
  let selected = candidates;
  let skippedSessionCount = 0;
  if (maxSessions > 0 && candidates.length > maxSessions) {
    // Newest sessions first so heavy users always inspect their latest friction
    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
    selected = candidates.slice(0, maxSessions);
    skippedSessionCount = candidates.length - selected.length;
  }

  const digests: SessionDigest[] = [];
  for (const { filePath, mtimeMs } of selected) {
    let rawContent: string;
    try {
      rawContent = fs.readFileSync(filePath, "utf8");
    } catch {
      continue;
    }

    const digest = buildSessionDigest(rawContent, filePath, mtimeMs, options.maxExcerptChars);
    processedMap[filePath] = mtimeMs;
    if (digest.turnCount > 0) {
      digests.push(digest);
    }
  }

  return { digests, processedMap, skippedSessionCount };
}

export function collectRecentSessionsForHistoryCheck(
  sessionsDir: string,
  maxSessions: number,
  maxExcerptChars: number,
): SessionDigest[] {
  if (maxSessions <= 0) {
    return [];
  }
  const files = listJsonlFiles(sessionsDir);
  const withMtime: Array<{ filePath: string; mtimeMs: number }> = [];
  for (const filePath of files) {
    try {
      const stat = fs.statSync(filePath);
      withMtime.push({ filePath, mtimeMs: stat.mtimeMs });
    } catch {
      continue;
    }
  }
  // Most recent N sessions only (bounded research per issue)
  withMtime.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const bounded = withMtime.slice(0, maxSessions);

  const digests: SessionDigest[] = [];
  for (const item of bounded) {
    try {
      const rawContent = fs.readFileSync(item.filePath, "utf8");
      const digest = buildSessionDigest(
        rawContent,
        item.filePath,
        item.mtimeMs,
        maxExcerptChars,
      );
      if (digest.turnCount > 0) {
        digests.push(digest);
      }
    } catch {
      continue;
    }
  }
  return digests;
}

const MAX_RENDERED_INEFFICIENCY = 20;

export function formatSessionDigests(digests: SessionDigest[]): string {
  if (digests.length === 0) {
    return "(No new sessions)";
  }

  return digests
    .map((d) => {
      const lines: string[] = [
        `=== SESSION ${d.sessionId} ===`,
        `Turns: ${d.turnCount} | Tool errors: ${d.toolErrorCount} | Friction signals: ${d.frictionSignals.length}`,
      ];
      if (d.cwd) {
        lines.push(`CWD: ${d.cwd}`);
      }
      if (d.timestamp) {
        lines.push(`Timestamp: ${d.timestamp}`);
      }
      if (d.frictionSignals.length > 0) {
        lines.push("Friction signals:");
        const inefficiencies = d.frictionSignals
          .map((sig, index) => ({ sig, index }))
          .filter(({ sig }) => sig.kind === "inefficiency")
          .sort((a, b) => {
            const growth = (detail: string) => Number(detail.match(/context growth tokens=(\d+)/)?.[1] ?? -1);
            const calls = (detail: string) => Number(detail.match(/target churn calls=(\d+)/)?.[1] ?? -1);
            return growth(b.sig.detail) - growth(a.sig.detail) || calls(b.sig.detail) - calls(a.sig.detail) || a.index - b.index;
          });
        for (const sig of d.frictionSignals) {
          if (sig.kind !== "inefficiency") lines.push(`  - [${sig.kind}] ${sig.detail}`);
        }
        for (const { sig } of inefficiencies.slice(0, MAX_RENDERED_INEFFICIENCY)) {
          lines.push(`  - [${sig.kind}] ${sig.detail}`);
        }
        const omitted = inefficiencies.slice(MAX_RENDERED_INEFFICIENCY);
        if (omitted.length > 0) {
          lines.push(`  - [inefficiency] +${omitted.length} more inefficiency signals (worst: ${omitted[0]!.sig.detail.slice(0, 100)})`);
        }
      }
      if (d.excerpts.length > 0) {
        lines.push("Active-branch excerpts:");
        for (const ex of d.excerpts) {
          lines.push(`  ${ex}`);
        }
      }
      return lines.join("\n");
    })
    .join("\n\n");
}
