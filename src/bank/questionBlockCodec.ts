import { JsonParseError, tryParseJson } from "../utils/json";
import type { Question } from "../types/models";
import { t } from "../i18n/i18n";

/**
 * Question block codec
 *
 * Canonical machine-readable representation inside a markdown bank file:
 *
 *   <!--QUESTION:{...json...}-->
 *
 * Notes:
 * - The JSON must be a single JSON object (not an array).
 * - We keep it on a single line for easier scanning, but the decoder is tolerant:
 *   it will also accept multiline JSON between the markers.
 *
 * This module is responsible for:
 * - encoding a Question to a markdown block (machine + human-readable)
 * - decoding Question blocks from a markdown file content
 * - extracting just the machine JSON blocks (for indexing)
 */

export const QUESTION_BLOCK_PREFIX = "<!--QUESTION:";
export const QUESTION_BLOCK_SUFFIX = "-->";

export type DecodeIssue = {
  /** 0-based index in file text where the issue is associated (best-effort). */
  offset: number;
  message: string;
};

export type DecodedQuestionBlock = {
  /** Parsed question JSON (validated minimally). */
  question: Question;
  /** Raw JSON text extracted from the marker. */
  rawJson: string;
  /** Full matched marker text, including <!--QUESTION: ... --> */
  fullMarker: string;
  /** Byte/char offset of the marker start in the document. */
  offset: number;
};

export type DecodeResult = {
  blocks: DecodedQuestionBlock[];
  issues: DecodeIssue[];
};

export type EncodeOptions = {
  /**
   * If true, include a human-readable rendered section after the machine marker.
   * Default: true
   */
  renderHumanReadable?: boolean;

  /**
   * If true, include the `### Q: <id>` heading in the rendered section.
   * Default: true
   */
  renderHeading?: boolean;

  /**
   * If true, render a compact single-line marker (recommended).
   * Default: true
   */
  singleLineMarker?: boolean;
};

const DEFAULT_ENCODE_OPTIONS: Required<EncodeOptions> = {
  renderHumanReadable: true,
  renderHeading: true,
  singleLineMarker: true,
};

/**
 * Encode a Question into a markdown block. The first line is always the machine marker.
 */
export function encodeQuestionBlock(
  q: Question,
  options?: EncodeOptions,
): string {
  const opt = { ...DEFAULT_ENCODE_OPTIONS, ...(options ?? {}) };

  // Make JSON stable-ish: we don't enforce key ordering, but we do make it single-line if requested.
  const json = opt.singleLineMarker
    ? JSON.stringify(q)
    : JSON.stringify(q, null, 2);

  const marker = `${QUESTION_BLOCK_PREFIX}${json}${QUESTION_BLOCK_SUFFIX}`;

  if (!opt.renderHumanReadable) return marker + "\n";

  const rendered = renderHumanReadable(q, { renderHeading: opt.renderHeading });
  return marker + "\n" + rendered.trimEnd() + "\n";
}

function renderHumanReadable(
  q: Question,
  opts: { renderHeading: boolean },
): string {
  const lines: string[] = [];

  if (opts.renderHeading) {
    lines.push(`### Q: ${q.id}`);
  }

  lines.push(
    `- ${t("bank.type_label")}: ${q.type}${q.type === "mcq" ? ` (${q.correctChoiceIdx.length > 1 ? t("bank.type_multi") : t("bank.type_single")})` : ""}`,
  );
  lines.push(`- ${t("bank.category_label")}: ${q.category}`);
  if (q.tags?.length) {
    lines.push(
      `- ${t("bank.tags_label")}: ${q.tags.map((t0) => `#${t0}`).join(" ")}`,
    );
  }

  if (q.type === "mcq") {
    lines.push(`- ${t("bank.stem_label")}: ${q.stem}`);
    lines.push(`- ${t("bank.choices_label")}:`);
    const letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
    q.choices.forEach((c, idx) => {
      const label = idx < letters.length ? letters[idx] : String(idx + 1);
      lines.push(`  - ${label}) ${c}`);
    });

    const ans = q.correctChoiceIdx
      .slice()
      .sort((a, b) => a - b)
      .map((i) => (i < letters.length ? letters[i] : String(i + 1)))
      .join(", ");
    lines.push(`- ${t("bank.answer_label")}: ${ans}`);

    if (q.explanation)
      lines.push(`- ${t("bank.explanation_label")}: ${q.explanation}`);
  } else if (q.type === "cloze") {
    lines.push(`- ${t("bank.text_label")}: ${q.text}`);
    lines.push(
      `- ${t("bank.answers_label")}: ${(q.answers ?? []).join(" | ")}`,
    );
    if (q.explanation)
      lines.push(`- ${t("bank.explanation_label")}: ${q.explanation}`);
  } else if (q.type === "qa") {
    lines.push(`- ${t("bank.question_label")}: ${q.question}`);
    lines.push(
      `- ${t("bank.answers_label")}: ${(q.answers ?? []).join(" | ")}`,
    );
    if (q.explanation)
      lines.push(`- ${t("bank.explanation_label")}: ${q.explanation}`);
  } else if (q.type === "tf") {
    lines.push(`- ${t("bank.statement_label")}: ${q.statement}`);
    lines.push(
      `- ${t("bank.answer_label")}: ${q.answer ? t("bank.true_value") : t("bank.false_value")}`,
    );
    if (q.explanation)
      lines.push(`- ${t("bank.explanation_label")}: ${q.explanation}`);
  }

  if (q.source?.filePath) {
    const heading = q.source.heading
      ? ` > ${stripHeadingHashes(q.source.heading)}`
      : "";
    lines.push(
      `- ${t("bank.source_label")}: [[${q.source.filePath}]]${heading}`,
    );
  }
  if (q.source?.quote) {
    // Keep quote single-line for readability; preserve if user wants multi-line quote they can edit the md.
    const quote = q.source.quote.replace(/\s+/g, " ").trim();
    if (quote) lines.push(`- ${t("bank.quote_label")}: "${quote}"`);
  }

  return lines.join("\n") + "\n";
}

function stripHeadingHashes(h: string): string {
  return (h ?? "").trim().replace(/^#+\s*/, "");
}

/**
 * Decode all question markers from a markdown bank file content.
 *
 * This is a tolerant parser:
 * - It scans for <!--QUESTION: ... --> occurrences.
 * - It extracts the JSON substring and parses it.
 * - It performs minimal structural validation and reports issues rather than throwing.
 */
export function decodeQuestionBlocks(markdown: string): DecodeResult {
  const blocks: DecodedQuestionBlock[] = [];
  const issues: DecodeIssue[] = [];

  if (!markdown) return { blocks, issues };

  const matches = findAllQuestionMarkers(markdown);
  for (const m of matches) {
    const parsed = tryParseJson<Record<string, unknown>>(m.rawJson);
    if (!parsed || typeof parsed !== "object") {
      issues.push({
        offset: m.offset,
        message: t("codec.question_marker_parse_failed"),
      });
      continue;
    }

    const validation = validateQuestionObject(parsed);
    if (!validation.ok) {
      issues.push({ offset: m.offset, message: validation.message });
      continue;
    }

    blocks.push({
      question: parsed as unknown as Question,
      rawJson: m.rawJson,
      fullMarker: m.fullMarker,
      offset: m.offset,
    });
  }

  return { blocks, issues };
}

/**
 * Extract raw JSON objects from QUESTION markers (no validation).
 * Useful for debugging.
 */
export function extractQuestionMarkerJson(markdown: string): string[] {
  return findAllQuestionMarkers(markdown).map((m) => m.rawJson);
}

/**
 * Replace (or insert) a question marker+rendered block for a specific question id.
 *
 * Behavior:
 * - If a marker exists with matching parsed id, replace from marker line up to the next marker (or EOF).
 * - If not found, append at end with two newlines separation.
 *
 * This is a convenience helper; bank writer may prefer a more controlled approach.
 */
export function upsertQuestionBlock(
  markdown: string,
  question: Question,
  options?: EncodeOptions,
): string {
  const encoded = encodeQuestionBlock(question, options);
  const markers = findAllQuestionMarkers(markdown);

  for (const m of markers) {
    const obj = tryParseJson<Record<string, unknown>>(m.rawJson);
    const id = obj && typeof obj === "object" ? (obj as any).id : undefined;
    if (typeof id === "string" && id === question.id) {
      const start = m.offset;
      const end = findEndOfBlock(markdown, m.offset + m.fullMarker.length);
      return markdown.slice(0, start) + encoded + markdown.slice(end);
    }
  }

  const trimmed = markdown.trimEnd();
  if (!trimmed) return encoded;
  return trimmed + "\n\n" + encoded;
}

function findEndOfBlock(markdown: string, searchFrom: number): number {
  // We replace until next marker start or EOF. This assumes each question's
  // human-readable section sits between markers (which is how we encode).
  const nextIdx = markdown.indexOf(QUESTION_BLOCK_PREFIX, searchFrom);
  if (nextIdx === -1) return markdown.length;
  return nextIdx;
}

type MarkerMatch = {
  offset: number;
  fullMarker: string;
  rawJson: string;
};

/**
 * Find all QUESTION markers in the markdown text.
 * Supports single- or multi-line JSON payloads.
 */
function findAllQuestionMarkers(markdown: string): MarkerMatch[] {
  const out: MarkerMatch[] = [];

  // Use a non-greedy capture between prefix and suffix, including newlines.
  // Technically HTML comments cannot contain '--' sequence reliably, but we assume
  // question JSON won't contain '-->' etc.
  const re = /<!--QUESTION:([\s\S]*?)-->/g;

  let m: RegExpExecArray | null;
  while ((m = re.exec(markdown)) !== null) {
    const fullMarker = m[0];
    const rawJson = (m[1] ?? "").trim();
    const offset = m.index;
    out.push({ offset, fullMarker, rawJson });
  }

  return out;
}

type ValidationOk = { ok: true };
type ValidationErr = { ok: false; message: string };
type ValidationResult = ValidationOk | ValidationErr;

function validateQuestionObject(
  obj: Record<string, unknown>,
): ValidationResult {
  const id = obj["id"];
  const type = obj["type"];
  const category = obj["category"];
  const tags = obj["tags"];
  const createdAt = obj["createdAt"];

  if (typeof id !== "string" || !id.trim())
    return { ok: false, message: t("codec.question_json_missing_id") };
  if (typeof type !== "string")
    return { ok: false, message: t("codec.question_json_missing_type") };
  if (typeof category !== "string")
    return { ok: false, message: t("codec.question_json_missing_category") };
  if (!Array.isArray(tags) || tags.some((t) => typeof t !== "string")) {
    return { ok: false, message: t("codec.question_json_missing_tags") };
  }
  if (typeof createdAt !== "number" || Number.isNaN(createdAt)) {
    return { ok: false, message: t("codec.question_json_missing_created_at") };
  }

  switch (type) {
    case "mcq":
      return validateMcq(obj);
    case "cloze":
      return validateCloze(obj);
    case "qa":
      return validateQa(obj);
    case "tf":
      return validateTf(obj);
    default:
      return {
        ok: false,
        message: t("codec.question_json_unsupported_type", {
          type: String(type),
        }),
      };
  }
}

function validateMcq(obj: Record<string, unknown>): ValidationResult {
  const stem = obj["stem"];
  const choices = obj["choices"];
  const correct = obj["correctChoiceIdx"];

  if (typeof stem !== "string" || !stem.trim())
    return { ok: false, message: t("codec.mcq_missing_stem") };
  if (
    !Array.isArray(choices) ||
    choices.length < 2 ||
    choices.some((c) => typeof c !== "string")
  ) {
    return { ok: false, message: t("codec.mcq_missing_choices") };
  }
  if (
    !Array.isArray(correct) ||
    correct.length < 1 ||
    correct.some((n) => typeof n !== "number" || Number.isNaN(n))
  ) {
    return { ok: false, message: t("codec.mcq_missing_correct_choice_idx") };
  }

  const uniqueSorted = Array.from(
    new Set((correct as number[]).map((n) => Math.trunc(n))),
  ).sort((a, b) => a - b);
  // Validate indices in range
  const max = (choices as unknown[]).length - 1;
  for (const idx of uniqueSorted) {
    if (idx < 0 || idx > max) {
      return {
        ok: false,
        message: t("codec.mcq_correct_choice_idx_out_of_range", {
          idx,
          length: (choices as unknown[]).length,
        }),
      };
    }
  }

  return { ok: true };
}

function validateCloze(obj: Record<string, unknown>): ValidationResult {
  const text = obj["text"];
  const answers = obj["answers"];
  if (typeof text !== "string" || !text.trim())
    return { ok: false, message: t("codec.cloze_missing_text") };
  if (
    !Array.isArray(answers) ||
    answers.length < 1 ||
    answers.some((a) => typeof a !== "string")
  ) {
    return { ok: false, message: t("codec.cloze_missing_answers") };
  }
  return { ok: true };
}

function validateQa(obj: Record<string, unknown>): ValidationResult {
  const question = obj["question"];
  const answers = obj["answers"];
  if (typeof question !== "string" || !question.trim())
    return { ok: false, message: t("codec.qa_missing_question") };
  if (
    !Array.isArray(answers) ||
    answers.length < 1 ||
    answers.some((a) => typeof a !== "string")
  ) {
    return { ok: false, message: t("codec.qa_missing_answers") };
  }
  return { ok: true };
}

function validateTf(obj: Record<string, unknown>): ValidationResult {
  const statement = obj["statement"];
  const answer = obj["answer"];
  if (typeof statement !== "string" || !statement.trim())
    return { ok: false, message: t("codec.tf_missing_statement") };
  if (typeof answer !== "boolean")
    return { ok: false, message: t("codec.tf_missing_answer") };
  return { ok: true };
}

/**
 * Utility: throws if the markdown contains a QUESTION marker with invalid JSON.
 * Useful when you want hard failures (e.g. during index rebuild).
 */
export function assertAllQuestionBlocksValid(markdown: string): void {
  const { issues } = decodeQuestionBlocks(markdown);
  if (issues.length === 0) return;

  const msg =
    t("codec.invalid_question_blocks_found", { count: issues.length }) +
    "\n" +
    issues
      .slice(0, 10)
      .map((i) => `- @${i.offset}: ${i.message}`)
      .join("\n") +
    (issues.length > 10
      ? "\n" +
        t("codec.invalid_question_blocks_more", { count: issues.length - 10 })
      : "");

  throw new JsonParseError(msg);
}
