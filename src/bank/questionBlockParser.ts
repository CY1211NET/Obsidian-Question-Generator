/**
 * Canonical question block parser.
 *
 * Provides a single source of truth for parsing `<!--QUESTION:{...}-->` blocks
 * from `.questions.md` files. Previously duplicated in:
 *   - src/index/indexBuilder.ts
 *   - src/bank/questionBankWriter.ts
 *   - src/main.ts
 */

export const QUESTION_BLOCK_PREFIX = "<!--QUESTION:";
export const QUESTION_BLOCK_SUFFIX = "-->";

/** Regex that matches `<!--QUESTION: {...} -->` (multiline tolerant) */
const QUESTION_BLOCK_RE = /<!--QUESTION:\s*([\s\S]*?)\s*-->/g;

/**
 * Extract all raw parsed JSON objects from a bank markdown file.
 * Invalid / empty blocks are silently skipped.
 */
export function extractQuestionObjects(
  markdown: string,
): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  const re = new RegExp(QUESTION_BLOCK_RE.source, "g");
  let m: RegExpExecArray | null;
  while ((m = re.exec(markdown)) !== null) {
    const raw = (m[1] ?? "").trim();
    if (!raw) continue;
    try {
      const obj = JSON.parse(raw);
      if (obj && typeof obj === "object" && !Array.isArray(obj)) {
        out.push(obj as Record<string, unknown>);
      }
    } catch {
      // ignore malformed block
    }
  }
  return out;
}

/**
 * Extract all question IDs present in a bank markdown file.
 * Useful for deduplication before appending new questions.
 */
export function extractQuestionIds(markdown: string): Set<string> {
  const ids = new Set<string>();
  for (const obj of extractQuestionObjects(markdown)) {
    if (typeof obj.id === "string" && obj.id) ids.add(obj.id);
  }
  return ids;
}

/**
 * Result from extracting question blocks (with stats for IndexBuilder).
 */
export interface ExtractBlocksResult {
  blocks: Record<string, unknown>[];
  skippedCount: number;
}

/**
 * Extract question blocks and count how many were skipped due to malformed JSON.
 */
export function extractQuestionBlocksWithStats(
  markdown: string,
): ExtractBlocksResult {
  const blocks: Record<string, unknown>[] = [];
  let skippedCount = 0;
  const re = new RegExp(QUESTION_BLOCK_RE.source, "g");
  let m: RegExpExecArray | null;
  while ((m = re.exec(markdown)) !== null) {
    const raw = (m[1] ?? "").trim();
    if (!raw) {
      skippedCount++;
      continue;
    }
    try {
      const obj = JSON.parse(raw);
      if (obj && typeof obj === "object" && !Array.isArray(obj)) {
        blocks.push(obj as Record<string, unknown>);
      } else {
        skippedCount++;
      }
    } catch {
      skippedCount++;
    }
  }
  return { blocks, skippedCount };
}
