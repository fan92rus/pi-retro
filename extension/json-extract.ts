import { scrubSecrets } from "./scrub.ts";

/**
 * Extracts and parses a JSON payload from raw LLM text (supports raw JSON or ```json fenced blocks).
 * Tolerates common model slips: prose around the JSON, inner code fences inside JSON strings,
 * raw newlines/tabs or invalid backslash escapes inside strings, trailing commas, // or /* comments,
 * and truncated JSON arrays (recovering any complete leading objects).
 * On failure, throws a descriptive error with a scrubbed snippet around the parse position.
 */
export function extractJson(rawText: string): unknown {
  const trimmed = rawText.trim();
  if (!trimmed) {
    throw new Error("Empty LLM response.");
  }

  const candidates: string[] = [];
  const pushCandidate = (c: string | undefined) => {
    const s = c?.trim();
    if (s && !candidates.includes(s)) {
      candidates.push(s);
    }
  };

  pushCandidate(trimmed);

  // Strip an outer ```json ... ``` fence using the LAST closing ``` so inner markdown
  // code fences inside JSON string values (e.g. proposal content) don't truncate it.
  const outerOpen = trimmed.match(/```(?:json)?\s*\r?\n?/i);
  if (outerOpen && outerOpen.index !== undefined) {
    const afterOpen = outerOpen.index + outerOpen[0].length;
    const lastClose = trimmed.lastIndexOf("```");
    if (lastClose > afterOpen) {
      pushCandidate(trimmed.slice(afterOpen, lastClose));
    }
  }

  const fenceMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch && fenceMatch[1]) {
    pushCandidate(fenceMatch[1]);
  }

  const tryParseList = (list: string[]): { ok: true; value: unknown } | { ok: false } => {
    for (const candidate of list) {
      const variants = [candidate];
      const repaired = repairJson(candidate);
      if (repaired !== candidate) {
        variants.push(repaired);
      }
      for (const variant of variants) {
        try {
          return { ok: true, value: JSON.parse(variant) };
        } catch (err) {
          lastError = {
            message: err instanceof Error ? err.message : String(err),
            text: variant,
          };
        }
      }
    }
    return { ok: false };
  };

  let lastError: { message: string; text: string } | undefined;
  const primary = tryParseList(candidates);
  if (primary.ok) {
    return primary.value;
  }

  // Try balanced top-level spans (largest first), preferring full arrays/objects
  // embedded in prose (e.g. "Note [1]: [{...}]"). If the input is a truncated JSON
  // array (starts with `[` with no complete top-level `[...]`), recover all complete
  // leading objects instead of picking just the first inner `{...}`.
  const balancedSpans = extractAllBalancedJson(trimmed);
  const fullArraySpans = balancedSpans.filter((s) => s.startsWith("["));
  if (fullArraySpans.length > 0) {
    const arrRes = tryParseList(fullArraySpans);
    if (arrRes.ok) {
      return arrRes.value;
    }
  }
  for (const candidate of candidates) {
    if (candidate.startsWith("[")) {
      const recovered = recoverTruncatedArray(candidate);
      if (recovered && recovered.length > 0) {
        return recovered;
      }
    }
  }
  const otherSpans = balancedSpans.filter((s) => !s.startsWith("["));
  if (otherSpans.length > 0) {
    const spanRes = tryParseList(otherSpans);
    if (spanRes.ok) {
      return spanRes.value;
    }
  }

  // Last-resort recovery for a truncated JSON array preceded by prose.
  for (const candidate of candidates) {
    const recovered = recoverTruncatedArray(candidate);
    if (recovered && recovered.length > 0) {
      return recovered;
    }
  }

  const message = scrubSecrets(lastError?.message ?? "no JSON found");
  let detail = "";
  if (lastError) {
    const posMatch = message.match(/position (\d+)/);
    const pos = posMatch ? Number(posMatch[1]) : 0;
    const snippet = lastError.text.slice(Math.max(0, pos - 80), pos + 160).replace(/\s+/g, " ");
    detail = ` Near: …${scrubSecrets(snippet)}…`;
  }
  throw new Error(`Could not parse LLM JSON (${message}).${detail}`);
}

/** String-aware scan from `start` (must be `open`) for its matching `close`, or -1. */
function findBalancedEnd(text: string, start: number, open: string, close: string): number {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (c === "\\") {
        escaped = true;
      } else if (c === '"') {
        inString = false;
      }
      continue;
    }
    if (c === '"') {
      inString = true;
    } else if (c === open) {
      depth++;
    } else if (c === close) {
      depth--;
      if (depth === 0) {
        return i;
      }
    }
  }
  return -1;
}

/** String-aware scan for all complete top-level object/array spans, largest first. */
function extractAllBalancedJson(text: string): string[] {
  const spans: string[] = [];
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch !== "{" && ch !== "[") {
      i++;
      continue;
    }
    const foundEnd = findBalancedEnd(text, i, ch, ch === "{" ? "}" : "]");
    if (foundEnd !== -1) {
      spans.push(text.slice(i, foundEnd + 1));
      i = foundEnd + 1;
    } else {
      i++;
    }
  }
  return spans.sort((a, b) => b.length - a.length);
}

/**
 * If a JSON array was truncated mid-element (e.g. hit max_tokens), recover all
 * complete top-level JSON objects that appeared before the cutoff.
 */
function recoverTruncatedArray(text: string): unknown[] | undefined {
  const arrayStart = text.indexOf("[");
  if (arrayStart === -1) {
    return undefined;
  }
  const items: unknown[] = [];
  let i = arrayStart + 1;
  while (i < text.length) {
    while (i < text.length && /[\s,]/.test(text[i] ?? "")) {
      i++;
    }
    if (text[i] !== "{") {
      break;
    }
    const end = findBalancedEnd(text, i, "{", "}");
    if (end === -1) {
      break;
    }
    try {
      items.push(JSON.parse(repairJson(text.slice(i, end + 1))));
    } catch {
      break;
    }
    i = end + 1;
  }
  return items.length > 0 ? items : undefined;
}

const VALID_JSON_ESCAPES = new Set(['"', "\\", "/", "b", "f", "n", "r", "t"]);

/**
 * Repairs common LLM JSON slips:
 * - raw control characters (\n, \r, \t, etc.) inside string literals
 * - invalid backslash escapes (e.g. \_, \d, \$, \') inside string literals
 * - trailing commas and // or /* comments outside string literals
 */
function repairJson(text: string): string {
  let out = "";
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inString) {
      if (escaped) {
        escaped = false;
        out += ch;
        continue;
      }
      if (ch === "\\") {
        const next = text[i + 1];
        if (
          next !== undefined &&
          (VALID_JSON_ESCAPES.has(next) ||
            (next === "u" && /^[0-9a-fA-F]{4}$/.test(text.slice(i + 2, i + 6))))
        ) {
          escaped = true;
          out += ch;
        } else {
          // Escape invalid backslash (e.g. \_, \d, \$, Windows path) so JSON.parse succeeds.
          out += "\\\\";
        }
        continue;
      }
      if (ch === '"') {
        inString = false;
        out += ch;
        continue;
      }
      const code = ch.charCodeAt(0);
      if (code < 0x20) {
        if (ch === "\n") {
          out += "\\n";
        } else if (ch === "\r") {
          out += "\\r";
        } else if (ch === "\t") {
          out += "\\t";
        } else {
          out += `\\u${code.toString(16).padStart(4, "0")}`;
        }
        continue;
      }
      out += ch;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") {
        i++;
      }
      if (i < text.length) {
        out += "\n";
      }
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) {
        i++;
      }
      i++;
      continue;
    }
    if (ch === ",") {
      let j = i + 1;
      while (j < text.length && /\s/.test(text[j] ?? "")) {
        j++;
      }
      if (text[j] === "}" || text[j] === "]") {
        continue;
      }
    }
    out += ch;
  }
  return out;
}
