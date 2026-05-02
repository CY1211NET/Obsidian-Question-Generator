/**
 * Shared type definitions for questions, indexing, importing, and review (SRS).
 *
 * Design goals:
 * - Single canonical Question model for both AI-generated and imported questions.
 * - MCQ supports single- and multi-select via `correctChoiceIdx: number[]`.
 * - Review supports 4 ratings (Again/Hard/Good/Easy) with partial credit scoring for MCQ.
 */

export type QuestionType = "mcq" | "cloze" | "qa" | "tf";

/**
 * Rating buttons shown after answering.
 * These map to SRS update rules.
 */
export type ReviewRating = "Again" | "Hard" | "Good" | "Easy";

/**
 * Where a question came from (optional but recommended for AI-generated questions).
 */
export interface QuestionSource {
  /**
   * Source markdown file path in the vault, e.g. "Notes/Java/Concurrency/线程池.md".
   * Optional for manually imported questions.
   */
  filePath?: string;

  /** Optional heading within the source note, e.g. "## ThreadPoolExecutor 参数". */
  heading?: string;

  /**
   * Evidence quote from the source note.
   * For AI generation, try to make this mandatory to reduce hallucinations.
   */
  quote?: string;
}

/**
 * Base properties shared by all question types.
 */
export interface QuestionBase {
  /** Stable unique id (hash is fine). */
  id: string;

  type: QuestionType;

  /** Category used for classification and bank file placement, e.g. "Java/Concurrency". */
  category: string;

  /** Free-form tags (without leading '#'), e.g. ["java","concurrency","mcq","ai-generated"]. */
  tags: string[];

  /** Source/tracing info; can be missing for imported questions. */
  source?: QuestionSource;

  /** Unix epoch ms. */
  createdAt: number;

  /** Provider/creation metadata (optional). */
  meta?: {
    /** "ai" | "import" | "manual" etc. */
    origin?: string;
    /** Provider id used for AI generation, e.g. "cloud" | "local". */
    providerId?: string;
    /** Model name (AI generation). */
    model?: string;
  };
}

/**
 * Multiple choice question (single or multi).
 * - Single-select => correctChoiceIdx.length === 1
 * - Multi-select  => correctChoiceIdx.length > 1
 */
export interface McqQuestion extends QuestionBase {
  type: "mcq";

  /** Question text. */
  stem: string;

  /** Choice string list (display order is authoritative). */
  choices: string[];

  /**
   * Correct choice indices into `choices`.
   * Must be sorted ascending and unique.
   */
  correctChoiceIdx: number[];

  /** Explanation/rationale shown after answering (optional but recommended). */
  explanation?: string;
}

/**
 * Cloze (fill-in-the-blank) question.
 * Minimal placeholder for future expansion.
 */
export interface ClozeQuestion extends QuestionBase {
  type: "cloze";
  /** Prompt with blanks. */
  text: string;
  /** Acceptable answer(s). */
  answers: string[];
  explanation?: string;
}

/**
 * Short answer / Q&A question.
 * Minimal placeholder for future expansion.
 */
export interface QaQuestion extends QuestionBase {
  type: "qa";
  question: string;
  answers: string[];
  explanation?: string;
}

/**
 * True/False question.
 * Minimal placeholder for future expansion.
 */
export interface TfQuestion extends QuestionBase {
  type: "tf";
  statement: string;
  answer: boolean;
  explanation?: string;
}

export type Question = McqQuestion | ClozeQuestion | QaQuestion | TfQuestion;

/**
 * Minimal representation used in the index.
 * The bank file is the canonical storage; the index accelerates filtering/querying.
 */
export interface IndexedQuestionInfo {
  id: string;
  type: QuestionType;
  category: string;
  tags: string[];
  createdAt: number;

  /** Path to the .questions.md file in the vault. */
  bankFilePath: string;

  /** Optional source note path (if known). */
  sourceFilePath?: string;
}

export interface QuestionIndexFile {
  version: number;
  questions: Record<string, IndexedQuestionInfo>;
}

/**
 * Review scheduling state for SRS.
 *
 * - dueAt: next scheduled timestamp (ms)
 * - intervalDays: current interval in days (can be fractional)
 * - ease: ease factor (like SM-2); keep within a reasonable range, e.g. [1.3, 3.5]
 */
export interface ReviewState {
  questionId: string;

  dueAt: number;
  intervalDays: number;
  ease: number;

  reps: number;
  lapses: number;

  lastReviewedAt?: number;

  /** Last scored value (0..1), mainly for MCQ partial credit; optional for other types. */
  lastScore?: number;

  lastRating?: ReviewRating;
}

export interface ReviewStateFile {
  version: number;
  states: Record<string, ReviewState>;
}

/**
 * Review filters for building a review queue.
 *
 * Semantics:
 * - categories: empty => all categories
 * - tagsAny: match if question has ANY of these tags
 * - tagsAll: match if question has ALL of these tags
 * - types: empty => all types
 */
export interface ReviewFilters {
  categories: string[];
  tagsAny: string[];
  tagsAll: string[];
  types: QuestionType[];

  /** If true, only include questions with dueAt <= now. */
  dueOnly: boolean;

  /** Max number of questions included in a session. */
  limit: number;

  /** Optional: sorting strategy. */
  sort?: "dueAtAsc" | "random";
}

/**
 * MCQ scoring details for partial credit.
 * Use F1 with tp/fp/fn based on sets.
 */
export interface McqScore {
  tp: number;
  fp: number;
  fn: number;
  precision: number;
  recall: number;
  f1: number;
}

/**
 * Import file format (JSON) accepted by the importer.
 * This is intentionally looser than the internal Question model:
 * - id/category/tags/source/createdAt may be missing and will be filled/defaulted.
 */
export type ImportQuestion =
  | (Partial<Omit<McqQuestion, keyof QuestionBase>> &
      Pick<McqQuestion, "type" | "stem" | "choices" | "correctChoiceIdx"> &
      Partial<QuestionBase>)
  | (Partial<Omit<ClozeQuestion, keyof QuestionBase>> &
      Pick<ClozeQuestion, "type" | "text" | "answers"> &
      Partial<QuestionBase>)
  | (Partial<Omit<QaQuestion, keyof QuestionBase>> &
      Pick<QaQuestion, "type" | "question" | "answers"> &
      Partial<QuestionBase>)
  | (Partial<Omit<TfQuestion, keyof QuestionBase>> &
      Pick<TfQuestion, "type" | "statement" | "answer"> &
      Partial<QuestionBase>);

export type ImportQuestionsFile = ImportQuestion[];

/**
 * Provider configuration (OpenAI-compatible) used by both cloud and local profiles.
 * Note: API keys should be stored only in Obsidian plugin settings, never in the vault.
 */
export interface OpenAiCompatibleProfile {
  baseUrl: string; // should include /v1
  apiKey?: string;
  model: string;
}

/**
 * Note: PluginSettings is defined in types/settings.ts (canonical).
 * Import from there instead of this file.
 */
