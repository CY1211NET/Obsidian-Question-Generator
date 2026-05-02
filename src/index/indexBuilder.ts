import { App, TFile, Vault } from "obsidian";
import {
  IndexedQuestionInfo,
  Question,
  QuestionIndexFile,
} from "../types/models";
import { normalizeCategory, toPosixPath } from "../utils/category";
import { normalizeTags } from "../utils/id";
import { extractQuestionBlocksWithStats } from "../bank/questionBlockParser";

/**
 * Index builder: scans the QuestionBank folder for files ending in `.questions.md`,
 * extracts embedded question blocks, validates the payload, and builds an index file.
 *
 * Question blocks are expected to be embedded as a single-line JSON payload inside an HTML comment:
 *   <!--QUESTION:{...}-->
 *
 * Notes:
 * - The index is derived data; canonical data lives in the bank markdown files.
 * - This scanner is intentionally tolerant: it will skip malformed blocks and continue.
 */

export const QUESTION_BLOCK_PREFIX = "<!--QUESTION:";
export const QUESTION_BLOCK_SUFFIX = "-->";

export interface BuildIndexOptions {
  /** Vault-relative root folder that stores question bank files, e.g. "QuestionBank" */
  questionBankRoot: string;

  /**
   * If provided, only index files matching this predicate (after matching .questions.md).
   * Useful for testing or narrowing scope.
   */
  fileFilter?: (file: TFile) => boolean;

  /**
   * If true, include non-.questions.md markdown files under the bank root.
   * Default false (recommended).
   */
  includeNonQuestionsMd?: boolean;

  /**
   * Max number of files to scan. Helps avoid long scans in large vaults (optional).
   */
  maxFiles?: number;
}

export interface BuildIndexResult {
  index: QuestionIndexFile;
  stats: {
    scannedFiles: number;
    scannedBlocks: number;
    indexedQuestions: number;
    skippedBlocks: number;
    skippedQuestions: number;
  };
  warnings: string[];
}

export class IndexBuilder {
  constructor(private readonly app: App) {}

  public async buildIndex(options: BuildIndexOptions): Promise<BuildIndexResult> {
    const warnings: string[] = [];

    const bankRoot = normalizeCategory(options.questionBankRoot, {
      outputSeparator: "/",
    });

    const files = this.getCandidateFiles(
      this.app.vault,
      bankRoot,
      options.includeNonQuestionsMd ?? false
    ).filter((f) => (options.fileFilter ? options.fileFilter(f) : true));

    const capped =
      typeof options.maxFiles === "number" && options.maxFiles >= 0
        ? files.slice(0, options.maxFiles)
        : files;

    const index: QuestionIndexFile = {
      version: 1,
      questions: {},
    };

    let scannedFiles = 0;
    let scannedBlocks = 0;
    let indexedQuestions = 0;
    let skippedBlocks = 0;
    let skippedQuestions = 0;

    for (const f of capped) {
      scannedFiles++;

      let content: string;
      try {
        content = await this.app.vault.cachedRead(f);
      } catch (e) {
        warnings.push(
          `Failed to read bank file: ${f.path}. Error: ${String(e)}`
        );
        continue;
      }

      const extract = extractQuestionBlocksWithStats(content);
      scannedBlocks += extract.blocks.length;
      skippedBlocks += extract.skippedCount;

      for (const block of extract.blocks) {
        const q = normalizeAndValidateQuestion(block, f.path);
        if (!q) {
          skippedQuestions++;
          continue;
        }

        const info: IndexedQuestionInfo = {
          id: q.id,
          type: q.type,
          category: q.category,
          tags: q.tags,
          createdAt: q.createdAt,
          bankFilePath: toPosixPath(f.path),
          sourceFilePath: q.source?.filePath ? toPosixPath(q.source.filePath) : undefined,
        };

        // Last-write-wins (should be rare; stable ids should avoid collisions)
        index.questions[q.id] = info;
        indexedQuestions++;
      }
    }

    return {
      index,
      stats: {
        scannedFiles,
        scannedBlocks,
        indexedQuestions,
        skippedBlocks,
        skippedQuestions,
      },
      warnings,
    };
  }

  private getCandidateFiles(
    vault: Vault,
    bankRootPosix: string,
    includeNonQuestionsMd: boolean
  ): TFile[] {
    const all = vault.getMarkdownFiles();

    const rootWithSlash = bankRootPosix ? bankRootPosix + "/" : "";
    const inRoot = all.filter((f) => toPosixPath(f.path).startsWith(rootWithSlash));

    if (includeNonQuestionsMd) return inRoot;

    return inRoot.filter((f) => toPosixPath(f.path).endsWith(".questions.md"));
  }
}

// extractQuestionBlocks removed — use shared questionBlockParser.ts instead.

/**
 * Validate and normalize a Question object parsed from a bank file block.
 *
 * Returns null if invalid.
 */
export function normalizeAndValidateQuestion(
  raw: unknown,
  bankFilePath: string
): Question | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;

  const obj = raw as Record<string, unknown>;

  const id = typeof obj.id === "string" ? obj.id.trim() : "";
  const type = typeof obj.type === "string" ? obj.type.trim() : "";
  const categoryRaw =
    typeof obj.category === "string" ? obj.category.trim() : "";
  const tagsRaw = Array.isArray(obj.tags) ? obj.tags : [];

  const createdAt =
    typeof obj.createdAt === "number" && Number.isFinite(obj.createdAt)
      ? obj.createdAt
      : Date.now(); // tolerate missing createdAt in legacy blocks

  if (!id || !type) return null;

  const category =
    normalizeCategory(categoryRaw, { outputSeparator: "/" }) || "Uncategorized";

  const tags = normalizeTags(
    tagsRaw.map((t) => (typeof t === "string" ? t : ""))
  );

  // source (optional)
  const source =
    typeof obj.source === "object" && obj.source !== null && !Array.isArray(obj.source)
      ? {
          filePath:
            typeof (obj.source as any).filePath === "string"
              ? String((obj.source as any).filePath)
              : undefined,
          heading:
            typeof (obj.source as any).heading === "string"
              ? String((obj.source as any).heading)
              : undefined,
          quote:
            typeof (obj.source as any).quote === "string"
              ? String((obj.source as any).quote)
              : undefined,
        }
      : undefined;

  // meta (optional)
  const meta =
    typeof obj.meta === "object" && obj.meta !== null && !Array.isArray(obj.meta)
      ? {
          origin:
            typeof (obj.meta as any).origin === "string"
              ? String((obj.meta as any).origin)
              : undefined,
          providerId:
            typeof (obj.meta as any).providerId === "string"
              ? String((obj.meta as any).providerId)
              : undefined,
          model:
            typeof (obj.meta as any).model === "string"
              ? String((obj.meta as any).model)
              : undefined,
        }
      : undefined;

  // Type-specific validation (MVP focuses on MCQ)
  if (type === "mcq") {
    const stem = typeof obj.stem === "string" ? obj.stem.trim() : "";
    const choicesRaw = Array.isArray(obj.choices) ? obj.choices : null;
    const correctRaw = Array.isArray(obj.correctChoiceIdx)
      ? obj.correctChoiceIdx
      : null;

    if (!stem || !choicesRaw || !correctRaw) return null;

    const choices = choicesRaw
      .map((c) => (typeof c === "string" ? c.trim() : ""))
      .filter((c) => c.length > 0);

    // preserve original order as much as possible; but if filtering removed items,
    // indices may no longer be valid => treat as invalid.
    if (choices.length !== choicesRaw.length) return null;

    if (choices.length < 2) return null;

    const correctChoiceIdx: number[] = [];
    const seen = new Set<number>();
    for (const v of correctRaw) {
      if (typeof v !== "number" || !Number.isInteger(v)) return null;
      if (v < 0 || v >= choices.length) return null;
      if (seen.has(v)) continue;
      seen.add(v);
      correctChoiceIdx.push(v);
    }

    if (correctChoiceIdx.length < 1) return null;

    correctChoiceIdx.sort((a, b) => a - b);

    const explanation =
      typeof obj.explanation === "string" ? obj.explanation.trim() : undefined;

    return {
      id,
      type: "mcq",
      stem,
      choices,
      correctChoiceIdx,
      explanation,
      category,
      tags,
      source,
      createdAt,
      meta,
    };
  }

  // Future question types (basic tolerance, but validate minimum fields)
  if (type === "cloze") {
    const text = typeof obj.text === "string" ? obj.text.trim() : "";
    const answers = Array.isArray(obj.answers)
      ? obj.answers.filter((a) => typeof a === "string").map((a) => a.trim())
      : [];
    if (!text || answers.length === 0) return null;

    const explanation =
      typeof obj.explanation === "string" ? obj.explanation.trim() : undefined;

    return {
      id,
      type: "cloze",
      text,
      answers,
      explanation,
      category,
      tags,
      source,
      createdAt,
      meta,
    };
  }

  if (type === "qa") {
    const question = typeof obj.question === "string" ? obj.question.trim() : "";
    const answers = Array.isArray(obj.answers)
      ? obj.answers.filter((a) => typeof a === "string").map((a) => a.trim())
      : [];
    if (!question || answers.length === 0) return null;

    const explanation =
      typeof obj.explanation === "string" ? obj.explanation.trim() : undefined;

    return {
      id,
      type: "qa",
      question,
      answers,
      explanation,
      category,
      tags,
      source,
      createdAt,
      meta,
    };
  }

  if (type === "tf") {
    const statement =
      typeof obj.statement === "string" ? obj.statement.trim() : "";
    const answer = typeof obj.answer === "boolean" ? obj.answer : null;
    if (!statement || answer === null) return null;

    const explanation =
      typeof obj.explanation === "string" ? obj.explanation.trim() : undefined;

    return {
      id,
      type: "tf",
      statement,
      answer,
      explanation,
      category,
      tags,
      source,
      createdAt,
      meta,
    };
  }

  // Unknown type: skip. Include warning context in the future if needed.
  // bankFilePath is currently unused but kept for possible enhancements (more diagnostics).
  void bankFilePath;

  return null;
}
