import type { App, TFile, Vault } from "obsidian";
import type { IndexedQuestionInfo, Question } from "../types/models";
import { inferBankFilePath } from "../utils/category";
import { t } from "../i18n/i18n";
import { makeStableId, normalizeForHash, normalizeTags } from "../utils/id";
import { extractQuestionIds } from "../bank/questionBlockParser";

/**
 * A small, focused writer for question bank (.questions.md) files.
 *
 * Responsibilities:
 * - Ensure QuestionBank category folders exist
 * - Append new questions as blocks to the appropriate bank file
 * - Avoid duplicates in a target bank file (by id)
 * - Return indexable metadata for appended questions (for index updates)
 *
 * Storage format:
 * - Each question is stored as a machine-readable JSON block inside an HTML comment:
 *     <!--QUESTION:{...}-->
 * - Followed by a human-readable rendering to make it edit-friendly
 *
 * Notes:
 * - This module does NOT update the global question index file or review-state file.
 *   Callers should update index separately using returned infos.
 */

export interface BankWriteContext {
  app: App;
  /** Vault-relative path of the source note that generated/will own this bank file. */
  sourceFilePath: string;

  /** QuestionBank root folder in vault (default "QuestionBank"). */
  questionBankRoot: string;

  /**
   * The computed category for this source note. Used for bank placement and stored on each question.
   * Example: "Java/Concurrency"
   */
  category: string;

  /**
   * Default tags to apply to questions (merged with question.tags).
   * Example: ["java","concurrency","ai-generated"]
   */
  defaultTags?: string[];

  /** Optional metadata to stamp onto each question.meta */
  meta?: {
    origin?: string; // "ai" | "import"
    providerId?: string; // "cloud" | "local"
    model?: string;
  };
}

export interface BankWriteResult {
  bankFilePath: string;
  createdNewFile: boolean;
  appendedCount: number;
  skippedCount: number;
  skippedIds: string[];
  appended: IndexedQuestionInfo[];
}

export interface AppendOptions {
  /**
   * If true, writer will de-dupe against existing question blocks in the bank file by id.
   * Default: true.
   */
  dedupeById?: boolean;

  /**
   * If true, ensure trailing newline formatting consistent.
   * Default: true.
   */
  ensureTrailingNewline?: boolean;
}

const DEFAULT_APPEND_OPTIONS: Required<AppendOptions> = {
  dedupeById: true,
  ensureTrailingNewline: true,
};

export class QuestionBankWriter {
  private readonly vault: Vault;

  constructor(private readonly app: App) {
    this.vault = app.vault;
  }

  /**
   * Appends questions to the bank file for the given source note/category.
   *
   * - Ensures each question has:
   *   - id (stable if missing)
   *   - createdAt
   *   - category
   *   - tags normalized (merged with defaults)
   * - Appends only new questions (by id) if dedupe enabled.
   */
  async appendQuestions(
    ctx: BankWriteContext,
    questions: Question[],
    options?: AppendOptions,
  ): Promise<BankWriteResult> {
    const opts = { ...DEFAULT_APPEND_OPTIONS, ...(options ?? {}) };

    const bankFilePath = inferBankFilePath({
      questionBankRoot: ctx.questionBankRoot,
      category: ctx.category,
      sourceFilePath: ctx.sourceFilePath,
    });

    await this.ensureParentFolderExists(bankFilePath);

    const existingFile = this.vault.getAbstractFileByPath(bankFilePath);
    let bankFile: TFile;
    let createdNewFile = false;

    if (existingFile && existingFile instanceof TFile) {
      bankFile = existingFile;
    } else {
      const initial = this.renderBankFileHeader(ctx, bankFilePath);
      bankFile = await this.vault.create(bankFilePath, initial);
      createdNewFile = true;
    }

    const currentContent = await this.vault.read(bankFile);

    const existingIds = opts.dedupeById
      ? extractQuestionIds(currentContent)
      : new Set<string>();

    const appendedInfos: IndexedQuestionInfo[] = [];
    const skippedIds: string[] = [];

    const blocksToAppend: string[] = [];
    for (const q0 of questions) {
      const q = this.normalizeQuestion(q0, ctx);

      if (opts.dedupeById && existingIds.has(q.id)) {
        skippedIds.push(q.id);
        continue;
      }

      blocksToAppend.push(renderQuestionBlock(q));
      appendedInfos.push(this.toIndexedInfo(q, bankFilePath));
      existingIds.add(q.id);
    }

    if (blocksToAppend.length === 0) {
      return {
        bankFilePath,
        createdNewFile,
        appendedCount: 0,
        skippedCount: skippedIds.length,
        skippedIds,
        appended: appendedInfos,
      };
    }

    const appendText = blocksToAppend.join("\n\n");
    const nextContent = appendWithSpacing(
      currentContent,
      appendText,
      opts.ensureTrailingNewline,
    );

    await this.vault.modify(bankFile, nextContent);

    return {
      bankFilePath,
      createdNewFile,
      appendedCount: blocksToAppend.length,
      skippedCount: skippedIds.length,
      skippedIds,
      appended: appendedInfos,
    };
  }

  private normalizeQuestion(q: Question, ctx: BankWriteContext): Question {
    const now = Date.now();

    // Merge/normalize tags
    const mergedTags = normalizeTags([
      ...(ctx.defaultTags ?? []),
      ...(q.tags ?? []),
    ]);

    // Fill basic fields
    const category =
      q.category && q.category.trim() ? q.category.trim() : ctx.category;

    // Ensure createdAt
    const createdAt =
      typeof q.createdAt === "number" && !Number.isNaN(q.createdAt)
        ? q.createdAt
        : now;

    // Ensure id (stable)
    const id =
      q.id && q.id.trim() ? q.id : this.makeStableQuestionId(q, ctx, category);

    // Merge meta (ctx wins, but preserve existing if set and ctx doesn't provide)
    const meta = {
      ...(q.meta ?? {}),
      ...(ctx.meta ?? {}),
      origin: ctx.meta?.origin ?? q.meta?.origin,
      providerId: ctx.meta?.providerId ?? q.meta?.providerId,
      model: ctx.meta?.model ?? q.meta?.model,
    };

    // Normalize source paths if present
    const source = q.source
      ? {
          ...q.source,
          filePath: q.source.filePath ?? ctx.sourceFilePath,
        }
      : q.source;

    // Return a new object to avoid mutating caller input
    return {
      ...q,
      id,
      category,
      tags: mergedTags,
      createdAt,
      source,
      meta,
    } as Question;
  }

  private makeStableQuestionId(
    q: Question,
    ctx: BankWriteContext,
    category: string,
  ): string {
    // Use fields most likely to be stable across generations/imports.
    // Source file path anchors IDs per-note, reducing accidental collisions across notes.
    const sourcePath = q.source?.filePath ?? ctx.sourceFilePath ?? "";
    const heading = q.source?.heading ?? "";
    const type = q.type ?? "";
    const cat = category ?? "";

    // Type-specific content signature
    let contentSig = "";
    if (q.type === "mcq") {
      const stem = normalizeForHash(q.stem ?? "");
      const choices = (q.choices ?? [])
        .map((c) => normalizeForHash(c))
        .join("\n");
      const correct = (q.correctChoiceIdx ?? []).join(",");
      contentSig = `stem:${stem}\nchoices:${choices}\ncorrect:${correct}`;
    } else if (q.type === "cloze") {
      // @ts-expect-error future types
      const text = normalizeForHash(q.text ?? "");
      // @ts-expect-error future types
      const answers = (q.answers ?? [])
        .map((a: string) => normalizeForHash(a))
        .join("|");
      contentSig = `text:${text}\nanswers:${answers}`;
    } else if (q.type === "qa") {
      // @ts-expect-error future types
      const question = normalizeForHash(q.question ?? "");
      // @ts-expect-error future types
      const answers = (q.answers ?? [])
        .map((a: string) => normalizeForHash(a))
        .join("|");
      contentSig = `q:${question}\nanswers:${answers}`;
    } else if (q.type === "tf") {
      // @ts-expect-error future types
      const statement = normalizeForHash(q.statement ?? "");
      // @ts-expect-error future types
      const ans = String((q as any).answer ?? "");
      contentSig = `s:${statement}\na:${ans}`;
    } else {
      contentSig = normalizeForHash(JSON.stringify(q));
    }

    return makeStableId([sourcePath, heading, cat, type, contentSig]);
  }

  private toIndexedInfo(
    q: Question,
    bankFilePath: string,
  ): IndexedQuestionInfo {
    return {
      id: q.id,
      type: q.type,
      category: q.category,
      tags: q.tags,
      createdAt: q.createdAt,
      bankFilePath,
      sourceFilePath: q.source?.filePath,
    };
  }

  private renderBankFileHeader(
    ctx: BankWriteContext,
    bankFilePath: string,
  ): string {
    const lines: string[] = [];
    lines.push(`# ${t("bank.question_bank_title")}`);
    lines.push(``);
    lines.push(`- ${t("bank.source_label")}: \`${ctx.sourceFilePath}\``);
    lines.push(`- ${t("bank.category_label")}: \`${ctx.category}\``);
    lines.push(`- ${t("bank.bank_file_label")}: \`${bankFilePath}\``);
    lines.push(``);
    lines.push(`> ${t("bank.header_generated_notice")}`);
    lines.push(`> ${t("bank.header_keep_marker_notice")}`);
    lines.push(``);
    lines.push(`---`);
    lines.push(``);
    return lines.join("\n");
  }

  private async ensureParentFolderExists(filePath: string): Promise<void> {
    const parent = parentFolderOf(filePath);
    if (!parent) return;

    // We'll create segments progressively.
    const parts = parent.split("/").filter(Boolean);
    let cur = "";
    for (const seg of parts) {
      cur = cur ? `${cur}/${seg}` : seg;
      if (await this.vault.adapter.exists(cur)) continue;
      try {
        await this.vault.createFolder(cur);
      } catch (e: any) {
        console.warn(`[qgr] ensureParentFolderExists: could not create folder '${cur}', it might already exist.`, String(e));
      }
    }
  }
}

/**
 * Render a question to a machine-readable block + a human-readable section.
 */
export function renderQuestionBlock(q: Question): string {
  const json = JSON.stringify(q);
  const header = `<!--QUESTION:${json}-->`;

  const readable = renderReadableQuestion(q);
  return `${header}\n${readable}`.trimEnd();
}

function renderReadableQuestion(q: Question): string {
  const lines: string[] = [];
  lines.push(`### Q: ${q.id}`);
  lines.push(
    `- ${t("bank.type_label")}: ${q.type}${q.type === "mcq" ? (isMulti(q) ? ` (${t("bank.type_multi")})` : ` (${t("bank.type_single")})`) : ""}`,
  );
  lines.push(`- ${t("bank.category_label")}: \`${q.category}\``);

  if (q.tags?.length) {
    const tagStr = q.tags.map((t) => `#${t}`).join(" ");
    lines.push(`- ${t("bank.tags_label")}: ${tagStr}`);
  } else {
    lines.push(`- ${t("bank.tags_label")}: ${t("bank.none_value")}`);
  }

  if (q.type === "mcq") {
    lines.push(`- ${t("bank.stem_label")}: ${q.stem}`);
    lines.push(`- ${t("bank.choices_label")}:`);
    q.choices.forEach((c, i) => {
      lines.push(`  - ${toChoiceLabel(i)}) ${c}`);
    });
    lines.push(
      `- ${t("bank.answer_label")}: ${formatChoiceLabels(q.correctChoiceIdx)}`,
    );
    if (q.explanation)
      lines.push(`- ${t("bank.explanation_label")}: ${q.explanation}`);
  } else if (q.type === "cloze") {
    // @ts-expect-error future types
    lines.push(`- ${t("bank.text_label")}: ${q.text}`);
    // @ts-expect-error future types
    const answers: string[] = Array.isArray((q as any).answers)
      ? (q as any).answers
      : [];
    if (answers.length)
      lines.push(`- ${t("bank.answers_label")}: ${answers.join(", ")}`);
    // @ts-expect-error future types
    if (q.explanation)
      lines.push(`- ${t("bank.explanation_label")}: ${q.explanation}`);
  } else if (q.type === "qa") {
    // @ts-expect-error future types
    lines.push(`- ${t("bank.question_label")}: ${q.question}`);
    // @ts-expect-error future types
    const answers: string[] = Array.isArray((q as any).answers)
      ? (q as any).answers
      : [];
    if (answers.length)
      lines.push(`- ${t("bank.answers_label")}: ${answers.join(", ")}`);
    // @ts-expect-error future types
    if (q.explanation)
      lines.push(`- ${t("bank.explanation_label")}: ${q.explanation}`);
  } else if (q.type === "tf") {
    // @ts-expect-error future types
    lines.push(`- ${t("bank.statement_label")}: ${q.statement}`);
    // @ts-expect-error future types
    lines.push(
      `- ${t("bank.answer_label")}: ${(q as any).answer ? t("bank.true_value") : t("bank.false_value")}`,
    );
    // @ts-expect-error future types
    if (q.explanation)
      lines.push(`- ${t("bank.explanation_label")}: ${q.explanation}`);
  }

  if (q.source?.filePath || q.source?.heading) {
    const src = q.source?.filePath
      ? `[[${q.source.filePath}]]`
      : t("bank.no_file_value");
    const h = q.source?.heading
      ? ` > ${q.source.heading.replace(/\n/g, " ").trim()}`
      : "";
    lines.push(`- ${t("bank.source_label")}: ${src}${h}`);
  }

  if (q.source?.quote) {
    lines.push(`- ${t("bank.quote_label")}: ${quoteAsInline(q.source.quote)}`);
  }

  if (q.meta?.origin || q.meta?.providerId || q.meta?.model) {
    const meta = [
      q.meta?.origin ? `origin=${q.meta.origin}` : null,
      q.meta?.providerId ? `provider=${q.meta.providerId}` : null,
      q.meta?.model ? `model=${q.meta.model}` : null,
    ]
      .filter(Boolean)
      .join(", ");
    if (meta) lines.push(`- ${t("bank.meta_label")}: ${meta}`);
  }

  lines.push(``);
  return lines.join("\n");
}

function isMulti(q: Question): boolean {
  return (
    q.type === "mcq" &&
    Array.isArray(q.correctChoiceIdx) &&
    q.correctChoiceIdx.length > 1
  );
}

function toChoiceLabel(idx: number): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
  if (idx >= 0 && idx < alphabet.length) return alphabet[idx];
  return String(idx + 1);
}

function formatChoiceLabels(indices: number[]): string {
  const sorted = [...(indices ?? [])].sort((a, b) => a - b);
  return sorted.map((i) => toChoiceLabel(i)).join(", ");
}

function quoteAsInline(s: string): string {
  const oneLine = s.replace(/\s+/g, " ").trim();
  // Keep it readable; avoid huge lines
  const max = 240;
  const clipped =
    oneLine.length > max ? oneLine.slice(0, max - 1) + "…" : oneLine;
  return `"${clipped.replace(/"/g, '\\"')}"`;
}

function appendWithSpacing(
  current: string,
  appendText: string,
  ensureTrailingNewline: boolean,
): string {
  let base = current ?? "";
  if (ensureTrailingNewline && base.length > 0 && !base.endsWith("\n"))
    base += "\n";

  // Ensure there is a blank line before appending to separate from previous block.
  if (base.trim().length > 0 && !base.endsWith("\n\n")) {
    if (base.endsWith("\n")) base += "\n";
    else base += "\n\n";
  }

  let out = base + appendText;
  if (ensureTrailingNewline && !out.endsWith("\n")) out += "\n";
  return out;
}

function parentFolderOf(filePath: string): string {
  const p = filePath.replaceAll("\\", "/");
  const idx = p.lastIndexOf("/");
  if (idx <= 0) return "";
  return p.slice(0, idx);
}

// extractQuestionIds and extractQuestionBlocks have been moved to
// src/bank/questionBlockParser.ts (canonical shared implementation).
