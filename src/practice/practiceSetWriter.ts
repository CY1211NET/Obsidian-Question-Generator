import { App, normalizePath, TFile, Vault } from "obsidian";
import type { ReviewFilters } from "../types/models";
import { stringifyJson, tryParseJson } from "../utils/json";
import { normalizeCategory } from "../utils/category";

/**
 * Practice Set writer
 *
 * Saves practice set markdown files into the question bank folder:
 *   <questionBankRoot>/PracticeSets/<name>.md
 *
 * The practice set file contains a machine-readable JSON block:
 *   <!--PRACTICE_SET:{...}-->
 *
 * And a human-readable summary below it.
 *
 * Design choices (per your requirements):
 * - Practice set stores filters + seed + count. It does NOT store fixed questionIds,
 *   because you want each open/start to re-randomize based on seed + current bank contents.
 * - Practice sessions should write into SRS (handled by review workflow, not here).
 */

export const PRACTICE_SET_FOLDER_NAME = "PracticeSets";
export const PRACTICE_SET_MARKER_PREFIX = "<!--PRACTICE_SET:";
export const PRACTICE_SET_MARKER_SUFFIX = "-->";

export type PracticeSetSpec = {
  version: 1;

  id: string;
  name: string;

  /** created time (epoch ms) */
  createdAt: number;

  /** Question bank root folder (vault-relative) used when creating this set */
  questionBankRoot: string;

  /** Review-like filters used to select candidate questions from index */
  filters: ReviewFilters;

  /** Number of questions to sample from candidates */
  count: number;

  /** Seed used for deterministic random ordering */
  seed: number;

  /** Optional notes */
  note?: string;
};

export type PracticeSetWriteResult = {
  filePath: string;
  createdNewFile: boolean;
  overwritten: boolean;
};

export type PracticeSetWriteOptions = {
  /**
   * If true, overwrite an existing file with the same path.
   * Default: false (we will auto-suffix the filename instead).
   */
  overwriteIfExists?: boolean;

  /**
   * If true, open the file after saving (handled by caller typically).
   * Present here for convenience as a signal, but this writer does not open files.
   */
  openAfterWrite?: boolean;
};

const DEFAULT_WRITE_OPTIONS: Required<
  Pick<PracticeSetWriteOptions, "overwriteIfExists">
> = {
  overwriteIfExists: false,
};

export class PracticeSetWriter {
  private readonly vault: Vault;

  constructor(private readonly app: App) {
    this.vault = app.vault;
  }

  /**
   * Write a practice set markdown file under:
   *   <questionBankRoot>/PracticeSets/
   */
  public async writePracticeSet(
    spec: PracticeSetSpec,
    options?: PracticeSetWriteOptions,
  ): Promise<PracticeSetWriteResult> {
    const opt = { ...DEFAULT_WRITE_OPTIONS, ...(options ?? {}) };

    const questionBankRoot =
      normalizeCategory(spec.questionBankRoot, { outputSeparator: "/" }) ||
      "QuestionBank";

    const folderPath = normalizePath(
      `${questionBankRoot}/${PRACTICE_SET_FOLDER_NAME}`,
    );

    await ensureFolderRecursive(this.vault, folderPath);

    const safeBaseName = fileNameSafe(spec.name || "practice-set");
    let targetPath = normalizePath(`${folderPath}/${safeBaseName}.md`);

    let existsOnDisk = await this.vault.adapter.exists(targetPath);

    if (existsOnDisk && !opt.overwriteIfExists) {
      targetPath = await this.findAvailablePath(folderPath, safeBaseName);
      existsOnDisk = false; // findAvailablePath guarantees it doesn't exist
    }

    const content = renderPracticeSetMarkdown(spec);
    const existingCache = this.vault.getAbstractFileByPath(targetPath);

    if (existingCache instanceof TFile && opt.overwriteIfExists) {
      await this.vault.modify(existingCache, content);
      return { filePath: targetPath, createdNewFile: false, overwritten: true };
    }

    if (existsOnDisk && opt.overwriteIfExists) {
      // Exists on disk but NOT in cache (or not a TFile). Use adapter to overwrite to bypass cache issues.
      await this.vault.adapter.write(targetPath, content);
      return { filePath: targetPath, createdNewFile: false, overwritten: true };
    }

    // Otherwise, create it!
    await this.vault.create(targetPath, content);
    return { filePath: targetPath, createdNewFile: true, overwritten: false };
  }

  /**
   * Writes a practice set to a specific path (vault-relative).
   * This is useful if you want to control naming externally.
   */
  public async writePracticeSetToPath(
    filePath: string,
    spec: PracticeSetSpec,
    options?: PracticeSetWriteOptions,
  ): Promise<PracticeSetWriteResult> {
    const opt = { ...DEFAULT_WRITE_OPTIONS, ...(options ?? {}) };

    const targetPath = normalizePath(filePath);
    const parent = parentDir(targetPath);
    if (parent) await ensureFolderRecursive(this.vault, parent);

    const existsOnDisk = await this.vault.adapter.exists(targetPath);
    const content = renderPracticeSetMarkdown(spec);
    const existingCache = this.vault.getAbstractFileByPath(targetPath);

    if (existingCache instanceof TFile && opt.overwriteIfExists) {
      await this.vault.modify(existingCache, content);
      return { filePath: targetPath, createdNewFile: false, overwritten: true };
    }

    if (existsOnDisk && opt.overwriteIfExists) {
      await this.vault.adapter.write(targetPath, content);
      return { filePath: targetPath, createdNewFile: false, overwritten: true };
    }

    if (existsOnDisk && !opt.overwriteIfExists) {
      // auto-suffix
      const base = stripExt(pathBasename(targetPath), ".md");
      const folder = parent || "";
      const nextPath = await this.findAvailablePath(folder, base);
      await this.vault.create(nextPath, content);
      return { filePath: nextPath, createdNewFile: true, overwritten: false };
    }

    await this.vault.create(targetPath, content);
    return { filePath: targetPath, createdNewFile: true, overwritten: false };

    // folder exists at path
    const base = fileNameSafe(spec.name || "practice-set");
    const nextPath = await this.findAvailablePath(parent || "", base);
    await this.vault.create(nextPath, content);
    return { filePath: nextPath, createdNewFile: true, overwritten: false };
  }

  private async findAvailablePath(folderPath: string, baseName: string) {
    for (let i = 2; i < 10_000; i++) {
      const candidate = normalizePath(`${folderPath}/${baseName} (${i}).md`);
      if (!(await this.vault.adapter.exists(candidate))) return candidate;
    }
    // Extremely unlikely
    return normalizePath(`${folderPath}/${baseName} (${Date.now()}).md`);
  }
}

/**
 * Render practice set markdown:
 * - machine block first
 * - human text after
 */
export function renderPracticeSetMarkdown(spec: PracticeSetSpec): string {
  const machine = `${PRACTICE_SET_MARKER_PREFIX}${JSON.stringify(
    sanitizePracticeSetSpec(spec),
  )}${PRACTICE_SET_MARKER_SUFFIX}`;

  const lines: string[] = [];
  lines.push(machine);
  lines.push(`# Practice Set: ${spec.name || spec.id}`);
  lines.push("");
  lines.push(`- id: \`${spec.id}\``);
  lines.push(`- createdAt: \`${new Date(spec.createdAt).toISOString()}\``);
  lines.push(`- questionBankRoot: \`${spec.questionBankRoot}\``);
  lines.push(`- count: \`${spec.count}\``);
  lines.push(`- seed: \`${spec.seed}\``);
  lines.push("");
  lines.push("## Filters");
  lines.push("");
  lines.push(`- categories: ${fmtList(spec.filters.categories)}`);
  lines.push(`- tagsAny: ${fmtList(spec.filters.tagsAny)}`);
  lines.push(`- tagsAll: ${fmtList(spec.filters.tagsAll)}`);
  lines.push(`- types: ${fmtList(spec.filters.types as unknown as string[])}`);
  lines.push(`- dueOnly: \`${spec.filters.dueOnly}\``);
  lines.push(`- limit: \`${spec.filters.limit}\``);
  lines.push(`- sort: \`${spec.filters.sort ?? "dueAtAsc"}\``);
  lines.push("");

  if (spec.note?.trim()) {
    lines.push("## Note");
    lines.push("");
    lines.push(spec.note.trim());
    lines.push("");
  }

  lines.push("---");
  lines.push("");
  lines.push(
    "This file is generated/maintained by the Question Generator & Review plugin.",
  );
  lines.push(
    "Do not remove the `<!--PRACTICE_SET:{...}-->` block, as it is used to start the practice set.",
  );
  lines.push("");

  return lines.join("\n");
}

/**
 * Extract a PracticeSetSpec from raw markdown content.
 * This is a best-effort helper (useful for starting practice set from current file).
 */
export function tryParsePracticeSetSpecFromMarkdown(
  markdown: string,
): PracticeSetSpec | null {
  const re = /<!--PRACTICE_SET:\s*([\s\S]*?)\s*-->/;
  const m = re.exec(markdown);
  if (!m) {
    console.debug("[qgr] tryParsePracticeSetSpecFromMarkdown: no comment marker found.");
    return null;
  }

  const raw = (m[1] ?? "").trim();
  if (!raw) {
    console.debug("[qgr] tryParsePracticeSetSpecFromMarkdown: empty marker found.");
    return null;
  }

  const parsed = tryParseJson<unknown>(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    console.debug("[qgr] tryParsePracticeSetSpecFromMarkdown: JSON parse failed or not an object.", raw);
    return null;
  }

  // Minimal validation/coercion for version 1 spec
  const o = parsed as any;

  if (o.version !== 1) return null;

  if (typeof o.id !== "string" || !o.id.trim()) return null;
  if (typeof o.name !== "string") return null;
  if (typeof o.createdAt !== "number" || !Number.isFinite(o.createdAt))
    return null;
  if (typeof o.questionBankRoot !== "string") return null;
  if (typeof o.count !== "number" || !Number.isFinite(o.count)) return null;
  if (typeof o.seed !== "number" || !Number.isFinite(o.seed)) return null;
  if (!o.filters || typeof o.filters !== "object" || Array.isArray(o.filters))
    return null;

  // Coerce filters with safe defaults
  const f = o.filters as any;
  const filters: ReviewFilters = {
    categories: Array.isArray(f.categories)
      ? f.categories.filter((x: any) => typeof x === "string")
      : [],
    tagsAny: Array.isArray(f.tagsAny)
      ? f.tagsAny.filter((x: any) => typeof x === "string")
      : [],
    tagsAll: Array.isArray(f.tagsAll)
      ? f.tagsAll.filter((x: any) => typeof x === "string")
      : [],
    types: Array.isArray(f.types)
      ? f.types.filter((x: any) => typeof x === "string")
      : [],
    dueOnly: typeof f.dueOnly === "boolean" ? f.dueOnly : false,
    limit:
      typeof f.limit === "number" && Number.isFinite(f.limit)
        ? Math.trunc(f.limit)
        : 0,
    sort: f.sort === "random" ? "random" : "dueAtAsc",
  } as any;

  const spec: PracticeSetSpec = {
    version: 1,
    id: o.id,
    name: o.name,
    createdAt: o.createdAt,
    questionBankRoot: o.questionBankRoot,
    filters,
    count: Math.trunc(o.count),
    seed: Math.trunc(o.seed),
    note: typeof o.note === "string" ? o.note : undefined,
  };

  return spec;
}

/** Ensure spec fields are stable and safe before embedding into marker. */
function sanitizePracticeSetSpec(spec: PracticeSetSpec): PracticeSetSpec {
  const safeName = (spec.name ?? "").trim() || spec.id;
  const qbRoot =
    normalizeCategory(spec.questionBankRoot, { outputSeparator: "/" }) ||
    "QuestionBank";

  return {
    version: 1,
    id: String(spec.id),
    name: safeName,
    createdAt: Number.isFinite(spec.createdAt) ? spec.createdAt : Date.now(),
    questionBankRoot: qbRoot,
    filters: sanitizeFilters(spec.filters),
    count: Math.max(1, Math.trunc(spec.count)),
    seed: Math.trunc(spec.seed) || 0,
    note: spec.note,
  };
}

function sanitizeFilters(filters: ReviewFilters): ReviewFilters {
  const f = filters ?? ({} as any);
  return {
    categories: Array.isArray(f.categories)
      ? f.categories
          .filter((x: any) => typeof x === "string")
          .map((x: string) => x.trim())
          .filter(Boolean)
      : [],
    tagsAny: Array.isArray(f.tagsAny)
      ? f.tagsAny
          .filter((x: any) => typeof x === "string")
          .map((x: string) => x.trim())
          .filter(Boolean)
      : [],
    tagsAll: Array.isArray(f.tagsAll)
      ? f.tagsAll
          .filter((x: any) => typeof x === "string")
          .map((x: string) => x.trim())
          .filter(Boolean)
      : [],
    types: Array.isArray(f.types)
      ? f.types
          .filter((x: any) => typeof x === "string")
          .map((x: string) => x.trim())
          .filter(Boolean)
      : ([] as any),
    dueOnly: !!f.dueOnly,
    limit:
      typeof f.limit === "number" && Number.isFinite(f.limit)
        ? Math.max(0, Math.trunc(f.limit))
        : 0,
    sort: f.sort === "random" ? "random" : "dueAtAsc",
  } as any;
}

function fmtList(arr: string[] | undefined): string {
  const a = (arr ?? []).map((s) => s.trim()).filter(Boolean);
  if (a.length === 0) return "`(all)`";
  return a.map((x) => `\`${x}\``).join(", ");
}

/**
 * Very conservative filename sanitizer for Windows/macOS/Linux:
 * - replace forbidden characters with '_'
 * - trim and collapse whitespace
 */
function fileNameSafe(input: string): string {
  const s = (input ?? "")
    .trim()
    .replace(/\s+/g, " ")
    .replace(/[\\/:*?"<>|]/g, "_")
    .replace(/\.+$/g, ""); // avoid trailing dots
  return s.length ? s : `practice-set-${Date.now()}`;
}

function parentDir(p: string): string {
  const s = normalizePath(p);
  const idx = s.lastIndexOf("/");
  if (idx <= 0) return "";
  return s.slice(0, idx);
}

function pathBasename(p: string): string {
  const s = normalizePath(p);
  const idx = s.lastIndexOf("/");
  return idx >= 0 ? s.slice(idx + 1) : s;
}

function stripExt(name: string, ext: string): string {
  if (name.toLowerCase().endsWith(ext.toLowerCase())) {
    return name.slice(0, name.length - ext.length);
  }
  return name;
}

async function ensureFolderRecursive(
  vault: Vault,
  folderPath: string,
): Promise<void> {
  const target = normalizePath(folderPath);
  const parts = target.split("/").filter(Boolean);

  let cur = "";
  for (const seg of parts) {
    cur = cur ? `${cur}/${seg}` : seg;
    const existsOnDisk = await vault.adapter.exists(cur);
    if (existsOnDisk) continue;
    try {
      await vault.createFolder(cur);
    } catch (e: any) {
      // Ignore "Folder already exists" errors. 
      // Obsidian's cache might be stale (getAbstractFileByPath returned null), 
      // but the folder actually exists on the OS disk.
      // If it's a real permission issue, file creation later will fail and throw properly.
      console.warn(`[qgr] ensureFolderRecursive: could not create folder '${cur}', it might already exist.`, String(e));
    }
  }
}
