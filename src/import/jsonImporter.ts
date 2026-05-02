import type { App } from "obsidian";
import type {
  ImportQuestion,
  ImportQuestionsFile,
  PluginSettings as ModelsPluginSettings,
  Question,
  QuestionType,
} from "../types/models";
import type { PluginSettings } from "../types/settings";
import { inferCategory, normalizeCategory } from "../utils/category";
import { parseJson } from "../utils/json";
import { makeStableId, normalizeForHash, normalizeTags } from "../utils/id";

/**
 * JSON Importer
 *
 * Goal:
 * - Import a JSON array of questions (MCQ multi-select supported) into the canonical `Question` model.
 * - Validate & normalize fields:
 *   - Ensure id/category/tags/createdAt exist
 *   - Normalize tags/category
 *   - Validate indices and choice shapes for MCQ
 *   - Optionally infer `category` from `source.filePath` using:
 *       frontmatterCategory (if present on the source note) else path inference
 *
 * Notes:
 * - This importer only parses/normalizes; writing to QuestionBank files is done by QuestionBankWriter.
 * - This importer does NOT touch the global index/review-state.
 */

export type ImporterOptions = {
  /**
   * If true, importer will try to resolve frontmatter.category from source notes (when source.filePath exists).
   * Requires reading source files via Obsidian metadata cache.
   * Default: true
   */
  resolveSourceFrontmatterCategory?: boolean;

  /**
   * Default category for questions lacking category and source info.
   * Default: "Uncategorized"
   */
  defaultCategory?: string;

  /**
   * Default tags added to every imported question (merged + deduped).
   * Example: ["manual-import"]
   */
  defaultTags?: string[];

  /**
   * If true, enforce that import file is a JSON array (recommended).
   * Default: true
   */
  requireArrayRoot?: boolean;

  /**
   * If provided, only accept these question types.
   * Default: undefined (accepts all supported types)
   */
  allowTypes?: QuestionType[];
};

export type ImportIssue = {
  index: number; // question index in the JSON array
  message: string;
  raw?: unknown;
};

export type JsonImportResult = {
  questions: Question[];
  issues: ImportIssue[];
  stats: {
    total: number;
    imported: number;
    skipped: number;
    byType: Record<string, number>;
  };
};

const DEFAULT_IMPORTER_OPTIONS: Required<
  Pick<
    ImporterOptions,
    "resolveSourceFrontmatterCategory" | "defaultCategory" | "requireArrayRoot"
  >
> = {
  resolveSourceFrontmatterCategory: true,
  defaultCategory: "Uncategorized",
  requireArrayRoot: true,
};

export class JsonQuestionImporter {
  constructor(private readonly app: App) {}

  /**
   * Import from raw JSON string (file content / clipboard).
   */
  public async importFromJsonString(
    rawJson: string,
    settings: PluginSettings,
    options?: ImporterOptions
  ): Promise<JsonImportResult> {
    const opt = { ...DEFAULT_IMPORTER_OPTIONS, ...(options ?? {}) };

    const parsed = parseJson<unknown>(rawJson, "import questions JSON");
    if (opt.requireArrayRoot && !Array.isArray(parsed)) {
      return {
        questions: [],
        issues: [
          {
            index: -1,
            message: "Import file must be a JSON array of question objects.",
            raw: parsed,
          },
        ],
        stats: { total: 0, imported: 0, skipped: 0, byType: {} },
      };
    }

    const arr: unknown[] = Array.isArray(parsed) ? parsed : [parsed];

    return await this.importFromParsedArray(arr, settings, options);
  }

  /**
   * Import from already parsed JSON array.
   */
  public async importFromParsedArray(
    arr: unknown[],
    settings: PluginSettings,
    options?: ImporterOptions
  ): Promise<JsonImportResult> {
    const opt = { ...DEFAULT_IMPORTER_OPTIONS, ...(options ?? {}) };

    const issues: ImportIssue[] = [];
    const questions: Question[] = [];
    const byType: Record<string, number> = {};

    for (let i = 0; i < arr.length; i++) {
      const raw = arr[i];
      const normalized = await this.normalizeOne(raw, i, settings, opt, issues);
      if (!normalized) continue;

      // Optional allow-list
      if (opt.allowTypes && !opt.allowTypes.includes(normalized.type)) {
        issues.push({
          index: i,
          message: `Question type "${normalized.type}" is not allowed by current import options.`,
          raw,
        });
        continue;
      }

      questions.push(normalized);
      byType[normalized.type] = (byType[normalized.type] ?? 0) + 1;
    }

    return {
      questions,
      issues,
      stats: {
        total: arr.length,
        imported: questions.length,
        skipped: arr.length - questions.length,
        byType,
      },
    };
  }

  private async normalizeOne(
    raw: unknown,
    index: number,
    settings: PluginSettings,
    opt: ImporterOptions,
    issues: ImportIssue[]
  ): Promise<Question | null> {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      issues.push({
        index,
        message: "Expected a question object.",
        raw,
      });
      return null;
    }

    const q = raw as Record<string, unknown>;
    const type = typeof q.type === "string" ? (q.type.trim() as QuestionType) : "";
    if (!type) {
      issues.push({ index, message: "Missing required field: type", raw });
      return null;
    }

    const now = Date.now();
    const createdAt =
      typeof q.createdAt === "number" && Number.isFinite(q.createdAt) ? q.createdAt : now;

    // Normalize tags
    const mergedTags = normalizeTags([
      ...(opt.defaultTags ?? []),
      ...(Array.isArray(q.tags) ? q.tags.filter((t) => typeof t === "string") : []),
      "manual-import",
      type, // type tag (mcq, qa, ...)
    ]);

    // Normalize/Infer category
    let category = typeof q.category === "string" ? q.category.trim() : "";
    category = normalizeCategory(category, { outputSeparator: "/" });

    // Pull source (optional)
    const source = this.normalizeSource(q.source);

    // If category missing, try infer from source file path and its frontmatter.category
    if (!category) {
      category = await this.inferCategoryFromSource(source?.filePath, settings, opt);
      if (!category) category = opt.defaultCategory ?? "Uncategorized";
    }

    // Ensure id (stable if missing)
    let id = typeof q.id === "string" ? q.id.trim() : "";
    if (!id) {
      id = this.makeStableImportId({
        type,
        sourceFilePath: source?.filePath ?? "",
        sourceHeading: source?.heading ?? "",
        category,
        rawQuestion: q,
      });
    }

    // Meta: keep if object; otherwise drop
    const meta = this.normalizeMeta(q.meta);

    // Type-specific normalization & validation
    switch (type) {
      case "mcq":
        return this.normalizeMcq({
          index,
          raw,
          q,
          id,
          category,
          tags: mergedTags,
          source,
          createdAt,
          meta,
          issues,
        });

      case "cloze":
        return this.normalizeCloze({
          index,
          raw,
          q,
          id,
          category,
          tags: mergedTags,
          source,
          createdAt,
          meta,
          issues,
        });

      case "qa":
        return this.normalizeQa({
          index,
          raw,
          q,
          id,
          category,
          tags: mergedTags,
          source,
          createdAt,
          meta,
          issues,
        });

      case "tf":
        return this.normalizeTf({
          index,
          raw,
          q,
          id,
          category,
          tags: mergedTags,
          source,
          createdAt,
          meta,
          issues,
        });

      default:
        issues.push({
          index,
          message: `Unsupported question type: ${type}`,
          raw,
        });
        return null;
    }
  }

  private normalizeSource(sourceRaw: unknown): Question["source"] | undefined {
    if (!sourceRaw || typeof sourceRaw !== "object" || Array.isArray(sourceRaw)) return undefined;
    const s = sourceRaw as Record<string, unknown>;
    const filePath = typeof s.filePath === "string" ? s.filePath.trim() : undefined;
    const heading = typeof s.heading === "string" ? s.heading.trim() : undefined;
    const quote = typeof s.quote === "string" ? s.quote.trim() : undefined;

    const out = {
      filePath: filePath || undefined,
      heading: heading || undefined,
      quote: quote || undefined,
    };

    if (!out.filePath && !out.heading && !out.quote) return undefined;
    return out;
  }

  private normalizeMeta(metaRaw: unknown): Question["meta"] | undefined {
    if (!metaRaw || typeof metaRaw !== "object" || Array.isArray(metaRaw)) return undefined;
    const m = metaRaw as Record<string, unknown>;
    const origin = typeof m.origin === "string" ? m.origin.trim() : undefined;
    const providerId = typeof m.providerId === "string" ? m.providerId.trim() : undefined;
    const model = typeof m.model === "string" ? m.model.trim() : undefined;

    const out = {
      origin: origin || undefined,
      providerId: providerId || undefined,
      model: model || undefined,
    };

    if (!out.origin && !out.providerId && !out.model) return undefined;
    return out;
  }

  private async inferCategoryFromSource(
    sourceFilePath: string | undefined,
    settings: PluginSettings,
    opt: ImporterOptions
  ): Promise<string> {
    if (!sourceFilePath) return "";

    let frontmatterCategory: unknown = undefined;

    if (opt.resolveSourceFrontmatterCategory ?? DEFAULT_IMPORTER_OPTIONS.resolveSourceFrontmatterCategory) {
      const file = this.app.vault.getAbstractFileByPath(sourceFilePath);
      // If the file exists and is a markdown file, read metadata cache frontmatter
      // We keep this best-effort; if not accessible, we fall back to path inference.
      if (file && "path" in file) {
        const cache = this.app.metadataCache.getCache(sourceFilePath);
        frontmatterCategory = cache?.frontmatter?.category;
      }
    }

    const inferred = inferCategory(sourceFilePath, frontmatterCategory, {
      notesRootForCategory: settings.notesRootForCategory,
      uncategorizedName: opt.defaultCategory ?? "Uncategorized",
      outputSeparator: "/",
    });

    return inferred;
  }

  private makeStableImportId(params: {
    type: QuestionType;
    sourceFilePath: string;
    sourceHeading: string;
    category: string;
    rawQuestion: Record<string, unknown>;
  }): string {
    const { type, sourceFilePath, sourceHeading, category, rawQuestion } = params;

    // Type-specific signature (stable across equivalent imports)
    let signature = "";
    if (type === "mcq") {
      const stem = typeof rawQuestion.stem === "string" ? rawQuestion.stem : "";
      const choices = Array.isArray(rawQuestion.choices) ? rawQuestion.choices : [];
      const correct = Array.isArray(rawQuestion.correctChoiceIdx)
        ? rawQuestion.correctChoiceIdx
        : [];

      signature =
        "stem:" +
        normalizeForHash(String(stem)) +
        "\nchoices:" +
        choices.map((c) => normalizeForHash(typeof c === "string" ? c : String(c))).join("\n") +
        "\ncorrect:" +
        correct.map((n) => String(n)).join(",");
    } else {
      signature = normalizeForHash(JSON.stringify(rawQuestion));
    }

    return makeStableId([sourceFilePath, sourceHeading, category, type, signature]);
  }

  private normalizeMcq(args: {
    index: number;
    raw: unknown;
    q: Record<string, unknown>;
    id: string;
    category: string;
    tags: string[];
    source?: Question["source"];
    createdAt: number;
    meta?: Question["meta"];
    issues: ImportIssue[];
  }): Question | null {
    const { index, raw, q, id, category, tags, source, createdAt, meta, issues } = args;

    const stem = typeof q.stem === "string" ? q.stem.trim() : "";
    if (!stem) {
      issues.push({ index, message: "MCQ missing required field: stem", raw });
      return null;
    }

    const choicesRaw = Array.isArray(q.choices) ? q.choices : null;
    if (!choicesRaw) {
      issues.push({ index, message: "MCQ missing required field: choices (array)", raw });
      return null;
    }

    const choices = choicesRaw.map((c) => (typeof c === "string" ? c.trim() : String(c).trim()));
    if (choices.length < 2 || choices.some((c) => !c)) {
      issues.push({
        index,
        message: "MCQ invalid choices: require at least 2 non-empty strings.",
        raw,
      });
      return null;
    }

    const correctRaw = Array.isArray(q.correctChoiceIdx) ? q.correctChoiceIdx : null;
    if (!correctRaw) {
      issues.push({
        index,
        message: "MCQ missing required field: correctChoiceIdx (array of indices)",
        raw,
      });
      return null;
    }

    const correctSet = new Set<number>();
    for (const v of correctRaw) {
      if (typeof v !== "number" || !Number.isFinite(v)) {
        issues.push({
          index,
          message: "MCQ correctChoiceIdx must be an array of numbers (indices).",
          raw,
        });
        return null;
      }
      const n = Math.trunc(v);
      if (n < 0 || n >= choices.length) {
        issues.push({
          index,
          message: `MCQ correctChoiceIdx out of range: ${n} (choices length=${choices.length})`,
          raw,
        });
        return null;
      }
      correctSet.add(n);
    }

    const correctChoiceIdx = Array.from(correctSet).sort((a, b) => a - b);
    if (correctChoiceIdx.length < 1) {
      issues.push({
        index,
        message: "MCQ correctChoiceIdx must contain at least 1 index.",
        raw,
      });
      return null;
    }

    const explanation = typeof q.explanation === "string" ? q.explanation.trim() : undefined;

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

  private normalizeCloze(args: {
    index: number;
    raw: unknown;
    q: Record<string, unknown>;
    id: string;
    category: string;
    tags: string[];
    source?: Question["source"];
    createdAt: number;
    meta?: Question["meta"];
    issues: ImportIssue[];
  }): Question | null {
    const { index, raw, q, id, category, tags, source, createdAt, meta, issues } = args;

    const text = typeof q.text === "string" ? q.text.trim() : "";
    const answersRaw = Array.isArray(q.answers) ? q.answers : null;
    const answers = answersRaw
      ? answersRaw.filter((a) => typeof a === "string").map((a) => a.trim()).filter(Boolean)
      : [];

    if (!text || answers.length === 0) {
      issues.push({
        index,
        message: "Cloze requires fields: text (string), answers (string[] length>=1).",
        raw,
      });
      return null;
    }

    const explanation = typeof q.explanation === "string" ? q.explanation.trim() : undefined;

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

  private normalizeQa(args: {
    index: number;
    raw: unknown;
    q: Record<string, unknown>;
    id: string;
    category: string;
    tags: string[];
    source?: Question["source"];
    createdAt: number;
    meta?: Question["meta"];
    issues: ImportIssue[];
  }): Question | null {
    const { index, raw, q, id, category, tags, source, createdAt, meta, issues } = args;

    const question = typeof q.question === "string" ? q.question.trim() : "";
    const answersRaw = Array.isArray(q.answers) ? q.answers : null;
    const answers = answersRaw
      ? answersRaw.filter((a) => typeof a === "string").map((a) => a.trim()).filter(Boolean)
      : [];

    if (!question || answers.length === 0) {
      issues.push({
        index,
        message: "QA requires fields: question (string), answers (string[] length>=1).",
        raw,
      });
      return null;
    }

    const explanation = typeof q.explanation === "string" ? q.explanation.trim() : undefined;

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

  private normalizeTf(args: {
    index: number;
    raw: unknown;
    q: Record<string, unknown>;
    id: string;
    category: string;
    tags: string[];
    source?: Question["source"];
    createdAt: number;
    meta?: Question["meta"];
    issues: ImportIssue[];
  }): Question | null {
    const { index, raw, q, id, category, tags, source, createdAt, meta, issues } = args;

    const statement = typeof q.statement === "string" ? q.statement.trim() : "";
    const answer = typeof q.answer === "boolean" ? q.answer : null;

    if (!statement || answer === null) {
      issues.push({
        index,
        message: "TF requires fields: statement (string), answer (boolean).",
        raw,
      });
      return null;
    }

    const explanation = typeof q.explanation === "string" ? q.explanation.trim() : undefined;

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
}

/**
 * Convenience function: normalize settings typing mismatch across modules.
 * Some modules refer to `../types/models`.PluginSettings and others to `../types/settings`.PluginSettings.
 * They are intended to be compatible, but we keep signatures explicit.
 */
export function asModelSettings(settings: PluginSettings): ModelsPluginSettings {
  return settings as unknown as ModelsPluginSettings;
}
