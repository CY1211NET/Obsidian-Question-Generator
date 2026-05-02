/**
 * ID + hashing helpers
 *
 * Goals:
 * - Stable IDs for questions (deterministic, content-based)
 * - Human-friendly short IDs for headings/labels
 * - No Node crypto dependency (Obsidian plugin runs in a browser-like environment)
 *
 * NOTE:
 * - This file intentionally uses a small non-cryptographic hash (FNV-1a 32-bit).
 * - It is NOT suitable for security-sensitive uses. It's for dedupe + stable IDs.
 */

export type HashHex = string;

export function normalizeForHash(input: string): string {
  // Stable normalization for IDs/dedupe:
  // - unify line endings
  // - trim
  // - collapse whitespace
  // - keep case (case can matter in code/terms)
  const s = (input ?? "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .trim()
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n");
  return s;
}

/**
 * FNV-1a 32-bit hash, returned as 8-char lowercase hex.
 * Deterministic and fast.
 */
export function fnv1a32Hex(input: string): HashHex {
  const str = normalizeForHash(input);

  // FNV-1a 32-bit parameters
  let hash = 0x811c9dc5; // offset basis

  for (let i = 0; i < str.length; i++) {
    hash ^= str.charCodeAt(i);
    // multiply by FNV prime 16777619 (via bit ops to keep 32-bit)
    hash = (hash + ((hash << 1) + (hash << 4) + (hash << 7) + (hash << 8) + (hash << 24))) >>> 0;
  }

  return hash.toString(16).padStart(8, "0");
}

/**
 * Create a stable question ID.
 *
 * Prefer passing fields that meaningfully identify the question and its origin.
 * Example input:
 *  - sourcePath + heading + type + stem + choices + correctIdx
 */
export function makeStableId(parts: Array<string | number | boolean | null | undefined>): string {
  const joined = parts
    .map((p) => {
      if (p === null || p === undefined) return "";
      if (typeof p === "string") return p;
      return String(p);
    })
    .join("\u241F"); // unit separator-like (␟), reduces accidental collisions vs plain '|'

  const hex = fnv1a32Hex(joined);
  return `q_${hex}`;
}

/**
 * A short, human-friendly ID for UI labels that does not need to be stable.
 */
export function makeShortId(prefix = "id"): string {
  const t = Date.now().toString(36);
  const r = Math.floor(Math.random() * 0xffffffff)
    .toString(36)
    .padStart(7, "0");
  return `${prefix}_${t}_${r}`;
}

/**
 * Normalizes a tag value to a canonical form.
 * - strips leading '#'
 * - trims
 * - lowercases
 */
export function normalizeTag(tag: string): string {
  return (tag ?? "").trim().replace(/^#+/, "").trim().toLowerCase();
}

/**
 * Dedupe + normalize tags; removes empty entries.
 */
export function normalizeTags(tags: string[] | undefined | null): string[] {
  if (!tags) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const t of tags) {
    const nt = normalizeTag(t);
    if (!nt) continue;
    if (seen.has(nt)) continue;
    seen.add(nt);
    out.push(nt);
  }
  return out;
}
