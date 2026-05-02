export type InferCategoryOptions = {
  /**
   * If provided, and the inferred path-based category starts with this prefix,
   * the prefix will be stripped.
   *
   * Example:
   *  - sourceFilePath: "Notes/Java/Concurrency/thread-pool.md"
   *  - notesRootForCategory: "Notes"
   *  => category: "Java/Concurrency"
   */
  notesRootForCategory?: string;

  /**
   * Fallback category name when inference yields an empty category.
   * Default: "Uncategorized"
   */
  uncategorizedName?: string;

  /**
   * Path separator to use in returned category (Obsidian paths use "/").
   * Default: "/"
   */
  outputSeparator?: "/" | "\\";

  /**
   * Normalize case for category segments.
   * Default: "preserve"
   */
  case?: "preserve" | "lower" | "upper";
};

/**
 * Infer category for a source note:
 * 1) frontmatterCategory (if present and non-empty) wins
 * 2) otherwise, derive from the note's directory path
 * 3) optionally strip notesRootForCategory prefix from the derived path
 */
export function inferCategory(
  sourceFilePath: string,
  frontmatterCategory: unknown,
  options?: InferCategoryOptions,
): string {
  const uncategorizedName = options?.uncategorizedName ?? "Uncategorized";

  const fm = normalizeFrontmatterCategory(frontmatterCategory);
  if (fm) return normalizeCategory(fm, options);

  const dir = dirnamePosix(sourceFilePath);
  if (!dir) return uncategorizedName;

  const stripped = stripNotesRootPrefix(dir, options?.notesRootForCategory);
  const normalized = normalizeCategory(stripped, options);

  return normalized || uncategorizedName;
}

export function normalizeFrontmatterCategory(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const s = value.trim();
  if (!s) return null;
  return s;
}

/**
 * Directory name for an Obsidian vault-relative path (always uses "/").
 * Returns "" if there is no directory component.
 */
export function dirnamePosix(p: string): string {
  const posix = toPosixPath(p);
  const idx = posix.lastIndexOf("/");
  if (idx <= 0) return "";
  return posix.slice(0, idx);
}

/**
 * Convert any path separators to "/" (Obsidian internal paths).
 */
export function toPosixPath(p: string): string {
  return p.replaceAll("\\", "/");
}

export function stripNotesRootPrefix(
  dirPosix: string,
  notesRoot?: string,
): string {
  if (!notesRoot) return dirPosix;

  const root = normalizeCategory(notesRoot, { outputSeparator: "/" });
  if (!root) return dirPosix;

  const dir = normalizeCategory(dirPosix, { outputSeparator: "/" });
  if (!dir) return dirPosix;

  // exact match => empty
  if (dir === root) return "";

  // prefix match on segment boundary
  if (dir.startsWith(root + "/")) {
    return dir.slice(root.length + 1);
  }

  return dirPosix;
}

/**
 * Normalize a category path:
 * - trims
 * - converts "\\" to "/"
 * - removes leading/trailing separators
 * - collapses consecutive separators
 * - optionally change case
 * - outputs with chosen separator (default "/")
 */
export function normalizeCategory(
  input: string,
  options?: InferCategoryOptions,
): string {
  const outputSeparator = options?.outputSeparator ?? "/";

  let s = (input ?? "").toString().trim();
  if (!s) return "";

  // normalize to posix separators
  s = toPosixPath(s);

  // collapse duplicate slashes
  s = s.replace(/\/{2,}/g, "/");

  // strip leading/trailing slashes
  s = s.replace(/^\/+/, "").replace(/\/+$/, "");

  if (!s) return "";

  // remove "." segments (keep ".." as-is; user might want it, though usually not expected)
  const segments = s
    .split("/")
    .map((seg) => seg.trim())
    .filter((seg) => seg.length > 0 && seg !== ".");

  if (segments.length === 0) return "";

  const c = options?.case ?? "preserve";
  const cased =
    c === "lower"
      ? segments.map((x) => x.toLowerCase())
      : c === "upper"
        ? segments.map((x) => x.toUpperCase())
        : segments;

  return cased.join(outputSeparator);
}

/**
 * Convenience helper: infer the QuestionBank file path for a given source note.
 * This keeps all bank files in a dedicated root folder, grouped by category.
 *
 * Example:
 *  sourceFilePath: "Notes/Java/Concurrency/thread-pool.md"
 *  category: "Java/Concurrency"
 *  sourceBaseName: "thread-pool"
 *  => "QuestionBank/Java/Concurrency/thread-pool.questions.md"
 */
export function inferBankFilePath(params: {
  questionBankRoot: string;
  category: string;
  sourceFilePath: string;
}): string {
  const questionBankRoot =
    normalizeCategory(params.questionBankRoot, { outputSeparator: "/" }) ||
    "QuestionBank";
  const category = normalizeCategory(params.category, { outputSeparator: "/" });

  const sourcePosixPath = toPosixPath(params.sourceFilePath);
  const sourceBase = basenameNoExtPosix(sourcePosixPath);
  const name = `${sourceBase}.questions.md`;

  if (!category) return `${questionBankRoot}/${name}`;
  return `${questionBankRoot}/${category}/${name}`;
}

/**
 * Basename without extension for a posix-like path.
 * Example: "a/b/c.md" => "c"
 */
function basenameNoExtPosix(posixPath: string): string {
  const p = toPosixPath(posixPath);
  const slash = p.lastIndexOf("/");
  const base = slash >= 0 ? p.slice(slash + 1) : p;
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return base;
  return base.slice(0, dot);
}
