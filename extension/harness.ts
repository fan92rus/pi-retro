import fs from "node:fs";
import path from "node:path";

export interface HarnessFile {
  path: string;
  content: string;
}

export interface ResolvedHarnessPath {
  absolutePath: string;
  relativePath: string;
}

export function resolveHarnessPath(
  harnessRepo: string,
  candidatePath: string,
): ResolvedHarnessPath {
  if (typeof candidatePath !== "string" || candidatePath.trim().length === 0) {
    throw new Error("Harness path must be a non-empty relative path.");
  }
  if (candidatePath.includes("\0")) {
    throw new Error("Harness path contains invalid null byte.");
  }

  const normalizedInput = candidatePath.replace(/\\/g, "/").trim();
  if (
    normalizedInput.startsWith("/") ||
    normalizedInput.startsWith("~") ||
    /^[a-zA-Z]:/.test(normalizedInput)
  ) {
    throw new Error(`Harness path must be relative, got: ${candidatePath}`);
  }

  const segments = normalizedInput.split("/").filter((s) => s.length > 0);
  if (segments.length === 0) {
    throw new Error("Harness path must refer to a file inside harnessRepo.");
  }
  for (const seg of segments) {
    if (seg === "." || seg === "..") {
      throw new Error(`Harness path contains disallowed traversal segment: ${candidatePath}`);
    }
    if (seg === ".git") {
      throw new Error(`Harness path may not target .git: ${candidatePath}`);
    }
  }

  const repoRoot = fs.existsSync(harnessRepo)
    ? fs.realpathSync(harnessRepo)
    : path.resolve(harnessRepo);
  const relPosix = segments.join("/");
  const resolved = path.resolve(repoRoot, ...segments);

  if (resolved === repoRoot || !resolved.startsWith(repoRoot + path.sep)) {
    throw new Error(`Harness path escapes repository root: ${candidatePath}`);
  }

  // Guard against symlinks inside harnessRepo pointing outside repoRoot
  let ancestor = resolved;
  while (ancestor !== repoRoot && !fs.existsSync(ancestor)) {
    ancestor = path.dirname(ancestor);
  }
  if (fs.existsSync(ancestor)) {
    const realAncestor = fs.realpathSync(ancestor);
    if (realAncestor !== repoRoot && !realAncestor.startsWith(repoRoot + path.sep)) {
      throw new Error(`Harness path resolves outside repository via symlink: ${candidatePath}`);
    }
  }

  return {
    absolutePath: resolved,
    relativePath: relPosix,
  };
}

export function readHarnessTree(harnessRepo: string): HarnessFile[] {
  const repoRoot = path.resolve(harnessRepo);
  if (!fs.existsSync(repoRoot)) {
    return [];
  }

  const files: HarnessFile[] = [];

  function walk(currentDir: string, relPrefix: string): void {
    const entries = fs.readdirSync(currentDir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (entry.name === ".git" || entry.name === ".gitkeep") {
        continue;
      }
      const fullPath = path.join(currentDir, entry.name);
      const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;

      if (entry.isDirectory()) {
        walk(fullPath, relPath);
      } else if (entry.isFile()) {
        const content = fs.readFileSync(fullPath, "utf8");
        files.push({ path: relPath, content });
      }
    }
  }

  walk(repoRoot, "");
  return files;
}

export function applyHarnessEdit(
  harnessRepo: string,
  edit: { path: string; content: string | null },
): ResolvedHarnessPath {
  const target = resolveHarnessPath(harnessRepo, edit.path);

  if (edit.content === null) {
    if (target.relativePath === "DECISIONS.md") {
      throw new Error("Refusing to delete DECISIONS.md (anti-oscillation log is protected).");
    }
    if (fs.existsSync(target.absolutePath)) {
      fs.unlinkSync(target.absolutePath);
    }
    return target;
  }

  fs.mkdirSync(path.dirname(target.absolutePath), { recursive: true });
  const normalizedContent = edit.content.endsWith("\n") ? edit.content : edit.content + "\n";
  fs.writeFileSync(target.absolutePath, normalizedContent, "utf8");
  return target;
}

export function formatHarnessTree(files: HarnessFile[]): string {
  if (files.length === 0) {
    return "(Harness repository is empty)";
  }
  return files
    .map((f) => `--- FILE: ${f.path} ---\n${f.content.trimEnd()}\n--- END FILE: ${f.path} ---`)
    .join("\n\n");
}
