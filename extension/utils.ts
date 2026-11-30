import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function assertValidSha(sha: string): string {
  const trimmed = sha.trim();
  if (!/^[0-9a-fA-F]{4,40}$/.test(trimmed)) {
    throw new Error(`Invalid commit SHA: ${sha}`);
  }
  return trimmed;
}

/**
 * Atomically write a UTF-8 file by writing to a sibling temp file and renaming.
 * Prevents truncated/corrupted JSON state or checkpoint files if interrupted mid-write.
 */
export function writeFileAtomic(filePath: string, content: string): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`,
  );
  try {
    fs.writeFileSync(tmpPath, content, "utf8");
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

/** Collapse whitespace and cut at a word boundary so insights stay short and readable. */
export function truncateText(text: string, maxChars: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= maxChars) {
    return clean;
  }
  const cut = clean.slice(0, maxChars);
  const lastSpace = cut.lastIndexOf(" ");
  const end = lastSpace > maxChars * 0.6 ? lastSpace : maxChars;
  return `${cut.slice(0, end).trimEnd()}…`;
}
