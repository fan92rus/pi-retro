import type {
  PiCustomEntryLike,
  PiEntryComponentLike,
  PiEntryRenderOptions,
  PiThemeLike,
} from "./pi-types.ts";
import type { RetroDiscussionEvent, RetroProgress } from "./retro.ts";

export const RETRO_ENTRY_TYPE = "pi-retro-run";

/** Durable transcript record of one /retro run (success, stop, or failure). */
export interface RetroRunEntryData {
  version: 1;
  timestamp: string;
  dryRun: boolean;
  status: "completed" | "stopped" | "failed";
  text: string;
}

export const DISCUSSION_ENTRY_TYPE = "pi-retro-discussion";

/** Readable record of the issue→proposal→judge discussion, like a normal pi call. */
export interface RetroDiscussionEntryData {
  version: 1;
  timestamp: string;
  kind: "start" | "issues" | "draft-start" | "draft" | "review" | "judge-start" | "verdict" | "skipped";
  // start
  dryRun?: boolean;
  resumed?: boolean;
  proposerModel?: string;
  judgeModel?: string;
  sessionsScanned?: number;
  maxProposals?: number;
  // per-item progress & handover
  index?: number;
  total?: number;
  model?: string;
  issueDescription?: string;
  // issues
  issues?: Array<{ id: string; title: string; description: string; evidence: string[] }>;
  raw?: string;
  thinking?: string;
  durationMs?: number;
  retries?: number;
  // draft / verdict / skipped
  proposal?: {
    action: string;
    path: string;
    title: string;
    rationale?: string;
    evidence?: string[];
    historyCheck?: string;
    content?: string | null;
  };
  issueTitle?: string;
  verdict?: "adopt" | "reject";
  reviewVerdict?: "pass" | "revise" | "reject";
  reason?: string;
  oscillationRisk?: string;
  tokenRoiBrief?: string;
}

/**
 * Word-wrap a plain (no ANSI) line to width, preserving its leading indent.
 * Used for transcript body lines so expanded reasoning stays fully readable.
 */
export function wrapPlain(text: string, width: number): string[] {
  const indent = (text.match(/^\s*/) ?? [""])[0];
  const content = text.slice(indent.length);
  const avail = Math.max(1, width - indent.length);
  const out: string[] = [];
  let line = "";
  const flush = () => {
    if (line.length) {
      out.push(indent + line);
      line = "";
    }
  };
  for (const word of content.split(" ")) {
    if (!word) {
      continue;
    }
    if (line && line.length + 1 + word.length > avail) {
      flush();
    }
    line = line ? `${line} ${word}` : word;
    while (line.length > avail) {
      out.push(indent + line.slice(0, avail));
      line = line.slice(avail);
    }
  }
  flush();
  return out.length ? out : [indent];
}

/**
 * Render a persisted retro run entry in the chat transcript so the outcome
 * survives after the blocking progress screen closes (and across reloads).
 */
export function renderRetroEntry(
  entry: PiCustomEntryLike,
  theme: PiThemeLike,
): PiEntryComponentLike | undefined {
  const data = entry.data as RetroRunEntryData | undefined;
  if (!data || typeof data.text !== "string") {
    return undefined;
  }
  const icon =
    data.status === "completed"
      ? theme.fg("success", "✓")
      : data.status === "stopped"
        ? theme.fg("warning", "■")
        : theme.fg("error", "✗");
  const when = (data.timestamp ?? "").replace("T", " ").slice(0, 19);
  const header = `${icon} ${theme.bold(`pi-retro${data.dryRun ? " (dry-run)" : ""}`)}${when ? ` ${theme.fg("dim", when)}` : ""}`;
  const body = data.text.split("\n");
  return {
    render(width: number): string[] {
      const max = Math.max(1, width - 1);
      // Header carries theme escape codes and is short; wrap plain body lines.
      const out = [` ${header}`];
      for (const l of body) {
        for (const w of wrapPlain(l, max)) {
          out.push(` ${w}`);
        }
      }
      return out;
    },
    invalidate() {},
  };
}

function formatDuration(ms?: number): string {
  if (ms === undefined) {
    return "";
  }
  return ms < 1000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms / 1000)}s`;
}

function formatItemCounter(index?: number, total?: number): string {
  if (index !== undefined && total !== undefined && total > 0) {
    return ` ${index}/${total}`;
  }
  return "";
}

/**
 * Render the discussion inline in the normal transcript flow: clear handover
 * titles before and after each step (issues list, draft topic, draft, judge
 * topic, judged), every model's thinking tokens, and per-call timing are
 * visible by default; expanding adds evidence, history, token-ROI and raw JSON.
 */
export function renderRetroDiscussion(
  entry: PiCustomEntryLike,
  options: PiEntryRenderOptions,
  theme: PiThemeLike,
): PiEntryComponentLike | undefined {
  const data = entry.data as RetroDiscussionEntryData | undefined;
  if (!data) {
    return undefined;
  }
  const expanded = options.expanded;
  interface BodyLine {
    text: string;
    dim?: boolean;
  }
  let header = "";
  const body: BodyLine[] = [];
  let hasMore = false;
  const pushRaw = (label: string, raw: string) => {
    body.push({ text: `  ${label}:` });
    for (const rl of raw.split("\n")) {
      body.push({ text: `    ${rl}` });
    }
  };
  const pushThinking = (thinking?: string) => {
    const trimmed = thinking?.trim();
    if (!trimmed) {
      return;
    }
    body.push({ text: "  thinking:", dim: true });
    for (const tl of trimmed.split("\n")) {
      body.push({ text: `    ${tl}`, dim: true });
    }
  };

  const counter = formatItemCounter(data.index, data.total);

  if (data.kind === "start") {
    const flags = `${data.dryRun ? " (dry-run)" : ""}${data.resumed ? " (resumed)" : ""}`;
    const cap = data.maxProposals ? `up to ${data.maxProposals} proposal(s)` : "no proposal cap (ROI-gated)";
    header = theme.fg(
      "accent",
      `▶ pi-retro started${flags} — ${data.sessionsScanned ?? 0} session(s) · ${cap}`,
    );
    body.push({ text: `  proposer: ${data.proposerModel ?? "?"} · judge: ${data.judgeModel ?? "?"}` });
    if (!data.resumed) {
      body.push({ text: `  spotting issues across ${data.sessionsScanned ?? 0} session(s)…`, dim: true });
    }
  } else if (data.kind === "issues" && data.issues) {
    const n = data.issues.length;
    const meta: string[] = [];
    if (data.durationMs !== undefined) {
      meta.push(`took ${formatDuration(data.durationMs)}`);
    }
    if (data.retries) {
      meta.push(`${data.retries} JSON retry`);
    }
    const metaStr = meta.length ? ` (${meta.join(", ")})` : "";
    header = theme.fg(
      "accent",
      n > 0
        ? `── Issues found (${n})${metaStr} — drafting & judging next ──`
        : `── No generalizable issues found${metaStr} ──`,
    );
    pushThinking(data.thinking);
    for (const i of data.issues) {
      body.push({ text: `  [${i.id}] ${i.title}` });
      body.push({ text: `    problem: ${i.description}` });
      if (expanded) {
        for (const e of i.evidence) {
          body.push({ text: `    evidence: ${e}` });
        }
      }
    }
    if (expanded && data.raw) {
      pushRaw("raw issue output", data.raw);
    }
    hasMore = Boolean(data.raw) || data.issues.some((i) => i.evidence.length > 0);
  } else if (data.kind === "draft-start" && data.issueTitle) {
    const modelTag = data.model ? ` (${data.model})` : "";
    header = theme.fg("accent", `── Draft topic${counter}: ${data.issueTitle}${modelTag} ──`);
    if (data.issueDescription) {
      body.push({ text: `    problem: ${data.issueDescription}`, dim: true });
    }
  } else if (data.kind === "draft" && data.proposal) {
    const took = data.durationMs !== undefined ? ` (took ${formatDuration(data.durationMs)})` : "";
    const retry = data.retries ? `, ${data.retries} JSON retry` : "";
    header = theme.fg(
      "accent",
      `── Draft${counter}${took}${retry}: [${data.proposal.action}] ${data.proposal.title} (${data.proposal.path}) ──`,
    );
    pushThinking(data.thinking);
    if (data.issueTitle) {
      body.push({ text: `    addresses issue: ${data.issueTitle}` });
    }
    if (data.proposal.rationale) {
      body.push({ text: `    why: ${data.proposal.rationale}` });
    }
    if (expanded) {
      for (const e of data.proposal.evidence ?? []) {
        body.push({ text: `    evidence: ${e}` });
      }
      if (data.proposal.historyCheck) {
        body.push({ text: `    history: ${data.proposal.historyCheck}` });
      }
      if (data.proposal.content) {
        pushRaw("proposed file content", data.proposal.content);
      }
      if (data.raw) {
        pushRaw("raw draft output", data.raw);
      }
    }
    hasMore = Boolean(data.raw || data.proposal.content || (data.proposal.evidence ?? []).length || data.proposal.historyCheck);
  } else if (data.kind === "review" && data.proposal) {
    const icon =
      data.reviewVerdict === "pass"
        ? theme.fg("success", "✓")
        : data.reviewVerdict === "revise"
          ? theme.fg("warning", "✎")
          : theme.fg("error", "✗");
    const took = data.durationMs !== undefined ? ` (took ${formatDuration(data.durationMs)})` : "";
    header = `${icon} ${theme.fg("accent", `Reviewed${counter} — ${data.reviewVerdict ?? "?"}${took}: ${data.proposal.title} (${data.proposal.path})`)}`;
    pushThinking(data.thinking);
    if (data.reason) {
      body.push({ text: `    reason: ${data.reason}` });
    }
    if (expanded && data.raw) {
      pushRaw("raw review output", data.raw);
    }
    hasMore = Boolean(data.raw);
  } else if (data.kind === "judge-start" && data.proposal) {
    const modelTag = data.model ? ` (${data.model})` : "";
    header = theme.fg(
      "accent",
      `── Judge topic${counter}: [${data.proposal.action}] ${data.proposal.title} (${data.proposal.path})${modelTag} ──`,
    );
    if (data.proposal.rationale) {
      body.push({ text: `    why: ${data.proposal.rationale}`, dim: true });
    }
  } else if (data.kind === "verdict" && data.proposal) {
    const adopt = data.verdict === "adopt";
    const icon = adopt ? theme.fg("success", "✓") : theme.fg("error", "✗");
    const took = data.durationMs !== undefined ? ` (took ${formatDuration(data.durationMs)})` : "";
    header = `${icon} ${theme.fg("accent", `Judged${counter} — ${adopt ? "adopted" : "rejected"}${took}: ${data.proposal.title} (${data.proposal.path})`)}`;
    pushThinking(data.thinking);
    if (data.reason) {
      body.push({ text: `    reason: ${data.reason}` });
    }
    if (data.oscillationRisk) {
      body.push({ text: `    oscillation risk: ${data.oscillationRisk}` });
    }
    if (expanded && data.tokenRoiBrief) {
      pushRaw("token cost / past-savings brief", data.tokenRoiBrief);
    }
    if (expanded && data.raw) {
      pushRaw("raw judge output", data.raw);
    }
    hasMore = Boolean(data.raw || data.tokenRoiBrief);
  } else if (data.kind === "skipped" && data.proposal) {
    header = `${theme.fg("warning", "!")} ${theme.fg("accent", `Skipped${counter}: ${data.proposal.title} (${data.proposal.path})`)}`;
    if (data.reason) {
      body.push({ text: `    reason: ${data.reason}` });
    }
  } else {
    return undefined;
  }

  if (!expanded && hasMore && options.keyHint) {
    header += ` ${theme.fg("dim", `(${options.keyHint("app.tools.expand", "to expand")})`)}`;
  }

  return {
    render(width: number): string[] {
      const max = Math.max(1, width - 1);
      const out = [` ${header}`];
      for (const item of body) {
        for (const w of wrapPlain(item.text, max)) {
          out.push(item.dim ? theme.fg("dim", ` ${w}`) : ` ${w}`);
        }
      }
      return out;
    },
    invalidate() {},
  };
}

export function discussionEventToEntry(event: RetroDiscussionEvent): RetroDiscussionEntryData {
  const timestamp = new Date().toISOString();
  const lean = (p: { action: string; path: string; title: string }) => ({
    action: p.action,
    path: p.path,
    title: p.title,
  });
  switch (event.type) {
    case "start":
      return {
        version: 1,
        timestamp,
        kind: "start",
        dryRun: event.dryRun,
        resumed: event.resumed,
        proposerModel: event.proposerModel,
        judgeModel: event.judgeModel,
        sessionsScanned: event.sessionsScanned,
        maxProposals: event.maxProposals,
      };
    case "issues":
      return {
        version: 1,
        timestamp,
        kind: "issues",
        issues: event.issues.map((i) => ({
          id: i.id,
          title: i.title,
          description: i.description,
          evidence: i.evidence,
        })),
        raw: event.raw,
        thinking: event.thinking,
        durationMs: event.durationMs,
        retries: event.retries,
      };
    case "draft-start":
      return {
        version: 1,
        timestamp,
        kind: "draft-start",
        index: event.index,
        total: event.total,
        model: event.model,
        issueTitle: event.issue.title,
        issueDescription: event.issue.description,
      };
    case "draft":
      return {
        version: 1,
        timestamp,
        kind: "draft",
        index: event.index,
        total: event.total,
        proposal: {
          ...lean(event.proposal),
          rationale: event.proposal.rationale,
          evidence: event.proposal.evidence,
          historyCheck: event.proposal.historyCheck,
          content: event.proposal.content,
        },
        issueTitle: event.issue.title,
        raw: event.raw,
        thinking: event.thinking,
        durationMs: event.durationMs,
        retries: event.retries,
      };
    case "review":
      return {
        version: 1,
        timestamp,
        kind: "review",
        index: event.index,
        total: event.total,
        proposal: lean(event.proposal),
        reviewVerdict: event.review.verdict,
        reason: event.review.reason,
        raw: event.raw,
        thinking: event.thinking,
        durationMs: event.durationMs,
      };
    case "judge-start":
      return {
        version: 1,
        timestamp,
        kind: "judge-start",
        index: event.index,
        total: event.total,
        model: event.model,
        proposal: {
          ...lean(event.proposal),
          rationale: event.proposal.rationale,
        },
      };
    case "verdict":
      return {
        version: 1,
        timestamp,
        kind: "verdict",
        index: event.index,
        total: event.total,
        proposal: lean(event.proposal),
        verdict: event.verdict.verdict,
        reason: event.verdict.reason,
        oscillationRisk: event.verdict.oscillationRisk,
        raw: event.raw,
        thinking: event.thinking,
        durationMs: event.durationMs,
        tokenRoiBrief: event.tokenRoiBrief,
      };
    case "skipped":
      return {
        version: 1,
        timestamp,
        kind: "skipped",
        index: event.index,
        total: event.total,
        proposal: lean(event.proposal),
        reason: event.reason,
      };
  }
}

/**
 * pi's ui.input shows no default value (its 2nd arg is an ignored placeholder),
 * and Enter on an empty field submits "". Show the default in the title, prefill
 * the field, and treat an empty submit as accepting the default. Only an explicit
 * cancel (undefined, e.g. Esc) aborts.
 */
export async function inputWithDefault(
  ui: {
    input(
      prompt: string,
      placeholder?: string,
      opts?: { initialValue?: string },
    ): Promise<string | undefined>;
  },
  prompt: string,
  defaultValue: string,
): Promise<string | undefined> {
  const raw = await ui.input(
    defaultValue ? `${prompt} [${defaultValue}]` : prompt,
    defaultValue,
    { initialValue: defaultValue },
  );
  if (raw === undefined) {
    return undefined;
  }
  return raw.trim() || defaultValue;
}

export function formatRetroStatus(p: RetroProgress, elapsedMs: number): string {
  const elapsed = Math.floor(elapsedMs / 1000);
  // The label carries the phase ("proposer …", "judging proposal i/n"); a global
  // step/capacity fraction here reads like a proposal count and misleads, so omit it.
  const parts = ["retro", p.label, `${elapsed}s`];
  if (p.remainingCalls > 0) {
    if (p.avgCallMs !== undefined) {
      const eta = Math.max(0, Math.round((p.remainingCalls * p.avgCallMs - elapsedMs) / 1000));
      parts.push(`~${eta}s left`);
    } else if (p.timeoutMs !== undefined) {
      parts.push(`max ${Math.round(p.timeoutMs / 1000)}s/call`);
    }
  }
  return parts.join(" · ");
}
