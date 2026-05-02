import { normalizePath } from "obsidian";

/**
 * Shared filesystem path helpers.
 * Extracted from: indexStore.ts, questionBankWriter.ts, reviewStateStore.ts, practiceSetWriter.ts
 */

/**
 * Returns the parent directory of a vault-relative file path.
 * Returns "" if the file is at the root level.
 */
export function parentDir(p: string): string {
  const s = normalizePath(p);
  const idx = s.lastIndexOf("/");
  if (idx <= 0) return "";
  return s.slice(0, idx);
}

/**
 * Basename without extension for a posix-like path.
 * Example: "a/b/c.md" => "c"
 */
export function basenameNoExt(p: string): string {
  const s = normalizePath(p);
  const slash = s.lastIndexOf("/");
  const base = slash >= 0 ? s.slice(slash + 1) : s;
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return base;
  return base.slice(0, dot);
}

/**
 * Basename (with extension) for a path.
 */
export function pathBasename(p: string): string {
  const s = normalizePath(p);
  const idx = s.lastIndexOf("/");
  return idx >= 0 ? s.slice(idx + 1) : s;
}
