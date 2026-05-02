import type { App, TFile } from "obsidian";

/**
 * Helpers to extract category + tags from a source note.
 *
 * Design goals:
 * - Frontmatter category wins for category inference (handled elsewhere), but we still read it here.
 * - Tags can come from:
 *    - frontmatter.tags: string | string[]
 *    - frontmatter.tag: string | string[] (common alternative)
 *    - NOTE: inline #tags in markdown body are NOT parsed here (that needs metadata cache tag APIs / parsing body).
 *
 * This file keeps logic intentionally conservative to avoid surprising results.
 */

export type NoteMeta = {
  /** Frontmatter category value if present (raw string). */
  frontmatterCategory?: string;
  /** Tags extracted from frontmatter (raw, without normalization). */
  frontmatterTags: string[];
};

/**
 * Read frontmatter from the Obsidian metadata cache and extract:
 * - category (string)
 * - tags (string/string[]; also accepts "tag")
 */
export function readNoteFrontmatterMeta(app: App, file: TFile): NoteMeta {
  const cache = app.metadataCache.getFileCache(file);
  const fm = cache?.frontmatter as Record<string, unknown> | undefined;

  if (!fm) {
    return { frontmatterTags: [] };
  }

  const frontmatterCategory = readFrontmatterCategory(fm);
  const frontmatterTags = readFrontmatterTags(fm);

  return {
    frontmatterCategory,
    frontmatterTags,
  };
}

export function readFrontmatterCategory(frontmatter: Record<string, unknown>): string | undefined {
  const v = frontmatter["category"];
  if (typeof v !== "string") return undefined;

  const s = v.trim();
  return s.length ? s : undefined;
}

export function readFrontmatterTags(frontmatter: Record<string, unknown>): string[] {
  // Support both `tags` and `tag`, each may be string or string[]
  const candidates: unknown[] = [];
  candidates.push(frontmatter["tags"]);
  candidates.push(frontmatter["tag"]);

  const out: string[] = [];

  for (const c of candidates) {
    if (typeof c === "string") {
      pushTagString(out, c);
      continue;
    }
    if (Array.isArray(c)) {
      for (const item of c) {
        if (typeof item === "string") pushTagString(out, item);
      }
      continue;
    }
    // ignore other shapes
  }

  // De-dupe while preserving order (raw). Normalization happens elsewhere.
  const seen = new Set<string>();
  const deduped: string[] = [];
  for (const t of out) {
    const key = t.trim();
    if (!key) continue;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(key);
  }

  return deduped;
}

function pushTagString(out: string[], raw: string): void {
  const s = raw.trim();
  if (!s) return;

  // Allow comma-separated in a single string: "a, b, c"
  // Also allow space-separated: "a b c" (some users do this)
  // but do not split on slashes or dashes.
  const parts = s.includes(",")
    ? s.split(",")
    : s.includes(" ")
      ? s.split(/\s+/g)
      : [s];

  for (const p of parts) {
    const tag = p.trim();
    if (!tag) continue;
    out.push(tag);
  }
}
