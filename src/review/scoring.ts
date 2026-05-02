import type { McqQuestion, McqScore, ReviewRating } from "../types/models";
import type { ReviewSuggestThresholds } from "../types/settings";

/**
 * Compute MCQ partial-credit score using set-based precision/recall and F1 score.
 *
 * Definitions:
 *  - C: correct set
 *  - S: selected set
 *  - tp = |S ∩ C|
 *  - fp = |S \ C|
 *  - fn = |C \ S|
 *
 * precision = tp / (tp + fp)  (if tp+fp==0 => 0)
 * recall    = tp / (tp + fn)  (if tp+fn==0 => 0; should not happen unless C empty)
 * f1        = 2PR/(P+R)       (if P+R==0 => 0)
 *
 * Notes:
 *  - For single-select, this yields f1=1 if correct, else 0.
 *  - If user submits with no selection (S empty), precision=0, recall=0 => f1=0.
 */
export function scoreMcq(params: { correctIdx: number[]; selectedIdx: number[] }): McqScore {
  const correct = toUniqueIndexSet(params.correctIdx);
  const selected = toUniqueIndexSet(params.selectedIdx);

  // tp/fp/fn
  let tp = 0;
  let fp = 0;
  let fn = 0;

  for (const s of selected) {
    if (correct.has(s)) tp++;
    else fp++;
  }
  for (const c of correct) {
    if (!selected.has(c)) fn++;
  }

  const precision = tp + fp === 0 ? 0 : tp / (tp + fp);
  const recall = tp + fn === 0 ? 0 : tp / (tp + fn);
  const f1 = precision + recall === 0 ? 0 : (2 * precision * recall) / (precision + recall);

  return {
    tp,
    fp,
    fn,
    precision: clamp01(precision),
    recall: clamp01(recall),
    f1: clamp01(f1),
  };
}

/**
 * Suggest a review rating based on MCQ score (F1) and configured thresholds.
 *
 * Mapping:
 *  - f1 < thresholds.again => Again
 *  - f1 < thresholds.hard  => Hard
 *  - f1 < thresholds.good  => Good
 *  - else                  => Easy
 */
export function suggestRatingFromScore(
  f1: number,
  thresholds: ReviewSuggestThresholds
): ReviewRating {
  const s = clamp01(f1);

  // Defensive: thresholds could be misconfigured; normalize monotonicity.
  const againT = clamp01(thresholds.again);
  const hardT = clamp01(Math.max(againT, thresholds.hard));
  const goodT = clamp01(Math.max(hardT, thresholds.good));

  if (s < againT) return "Again";
  if (s < hardT) return "Hard";
  if (s < goodT) return "Good";
  return "Easy";
}

/**
 * Convenience wrapper for MCQ questions.
 * Validates indices and computes score + suggested rating.
 */
export function scoreAndSuggestMcq(params: {
  question: McqQuestion;
  selectedIdx: number[];
  thresholds: ReviewSuggestThresholds;
}): { score: McqScore; suggested: ReviewRating } {
  const { question, selectedIdx, thresholds } = params;

  const correctIdx = sanitizeIdxList(question.correctChoiceIdx, question.choices.length);
  const selected = sanitizeIdxList(selectedIdx, question.choices.length);

  const score = scoreMcq({ correctIdx, selectedIdx: selected });
  const suggested = suggestRatingFromScore(score.f1, thresholds);

  return { score, suggested };
}

/**
 * Returns true when user's selection is an exact match of correct answers.
 */
export function isExactCorrectMcq(params: { correctIdx: number[]; selectedIdx: number[] }): boolean {
  const correct = toUniqueIndexSet(params.correctIdx);
  const selected = toUniqueIndexSet(params.selectedIdx);
  if (correct.size !== selected.size) return false;
  for (const c of correct) {
    if (!selected.has(c)) return false;
  }
  return true;
}

/**
 * Sanitize an index list:
 * - keeps only integers in range [0, choiceCount-1]
 * - unique + ascending
 */
export function sanitizeIdxList(idx: number[], choiceCount: number): number[] {
  const set = new Set<number>();
  for (const v of idx ?? []) {
    if (!Number.isFinite(v)) continue;
    const n = Math.trunc(v);
    if (n < 0 || n >= choiceCount) continue;
    set.add(n);
  }
  return Array.from(set).sort((a, b) => a - b);
}

function toUniqueIndexSet(idx: number[]): Set<number> {
  const set = new Set<number>();
  for (const v of idx ?? []) {
    if (!Number.isFinite(v)) continue;
    set.add(Math.trunc(v));
  }
  return set;
}

function clamp01(n: number): number {
  if (!Number.isFinite(n)) return 0;
  if (n < 0) return 0;
  if (n > 1) return 1;
  return n;
}
