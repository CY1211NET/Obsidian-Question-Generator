import type { ReviewRating, ReviewState } from "../types/models";

/**
 * SRS update logic for 4-button ratings with score micro-adjustment.
 *
 * Design goals:
 * - Ratings are user-controlled: Again/Hard/Good/Easy.
 * - MCQ supports partial credit via `score` (F1 in [0..1]).
 * - The rating determines the main scheduling behavior; score gently micro-adjusts.
 * - New questions (no prior state) start due immediately.
 *
 * Notes:
 * - This is a pragmatic, easy-to-tune algorithm inspired by SM-2, not a strict SM-2 implementation.
 * - Keep ease bounded to avoid runaway intervals or stagnation.
 */

export type SrsConfig = {
  /**
   * Minimum ease factor. SM-2 commonly uses 1.3 as a floor.
   * Default: 1.3
   */
  easeMin: number;

  /**
   * Maximum ease factor. Helps prevent runaway.
   * Default: 3.5
   */
  easeMax: number;

  /**
   * Base ease for new cards.
   * Default: 2.5
   */
  initialEase: number;

  /**
   * When rating Again, schedule a short retry.
   * Default: 0.02 (~30 minutes)
   */
  againIntervalDays: number;

  /**
   * Minimum interval in days for Hard moves (once card has any history).
   * Default: 0.5 (12 hours)
   */
  hardMinIntervalDays: number;

  /**
   * Minimum interval in days when graduating to Good if the current interval is < 1 day.
   * Default: 1
   */
  goodMinIntervalDays: number;

  /**
   * Minimum interval in days when graduating to Easy if the current interval is < 1 day.
   * Default: 2
   */
  easyMinIntervalDays: number;

  /**
   * Micro-adjustment multiplier based on score:
   *   k = microKMin + microKRange * score
   *
   * Default: microKMin=0.85, microKRange=0.30 => score in [0..1] yields k in [0.85..1.15]
   */
  microKMin: number;
  microKRange: number;
};

export const DEFAULT_SRS_CONFIG: SrsConfig = {
  easeMin: 1.3,
  easeMax: 3.5,
  initialEase: 2.5,
  againIntervalDays: 0.02,
  hardMinIntervalDays: 0.5,
  goodMinIntervalDays: 1,
  easyMinIntervalDays: 2,
  microKMin: 0.85,
  microKRange: 0.3,
};

export function createInitialReviewState(questionId: string, nowMs: number, cfg: SrsConfig = DEFAULT_SRS_CONFIG): ReviewState {
  return {
    questionId,
    dueAt: nowMs,
    intervalDays: 0,
    ease: cfg.initialEase,
    reps: 0,
    lapses: 0,
    lastReviewedAt: undefined,
    lastScore: undefined,
    lastRating: undefined,
  };
}

export type ApplySrsUpdateInput = {
  /** Existing state; if missing, a new initial state will be created. */
  previous?: ReviewState;

  questionId: string;

  /** Required: explicit rating chosen by user (or defaulted to suggested). */
  rating: ReviewRating;

  /**
   * Optional score in [0..1], used for micro-adjustment.
   * For MCQ partial credit, pass F1.
   * If undefined, treated as 1 for Good/Easy, and 0 for Again/Hard? (we keep it neutral = 1.0).
   */
  score?: number;

  /** Current time in ms. */
  nowMs: number;

  /** Optional config overrides. */
  config?: Partial<SrsConfig>;
};

export type ApplySrsUpdateResult = {
  next: ReviewState;
  /**
   * Convenience fields for UI/logging.
   */
  debug: {
    scoreUsed: number;
    microK: number;
    intervalBefore: number;
    intervalAfter: number;
    easeBefore: number;
    easeAfter: number;
    dueAt: number;
  };
};

export function applySrsUpdate(input: ApplySrsUpdateInput): ApplySrsUpdateResult {
  const cfg = { ...DEFAULT_SRS_CONFIG, ...(input.config ?? {}) };

  const prev = input.previous ?? createInitialReviewState(input.questionId, input.nowMs, cfg);

  if (prev.questionId !== input.questionId) {
    // If caller passes mismatched state, favor the questionId from input.
    // Keep other fields to avoid losing scheduling history.
    prev.questionId = input.questionId;
  }

  const nowMs = input.nowMs;
  const scoreUsed = clamp01(input.score ?? 1);

  const microK = cfg.microKMin + cfg.microKRange * scoreUsed;

  // Copy previous as a starting point.
  let ease = clamp(prev.ease, cfg.easeMin, cfg.easeMax);
  let interval = Math.max(0, prev.intervalDays);

  const easeBefore = ease;
  const intervalBefore = interval;

  // Main rating-based update.
  switch (input.rating) {
    case "Again": {
      // Penalize ease more, reset interval to short retry.
      ease = clamp(ease - 0.2, cfg.easeMin, cfg.easeMax);
      interval = cfg.againIntervalDays;
      break;
    }
    case "Hard": {
      // Slight penalty to ease; gentle interval increase.
      ease = clamp(ease - 0.05, cfg.easeMin, cfg.easeMax);

      if (interval < 1) {
        interval = Math.max(cfg.hardMinIntervalDays, interval * 1.2);
      } else {
        interval = interval * 1.2;
      }

      // Apply micro-adjustment (Hard should not explode).
      interval = interval * microK;
      break;
    }
    case "Good": {
      // No ease change; scale interval by ease after graduation rules.
      if (interval < 1) {
        interval = cfg.goodMinIntervalDays;
      } else {
        interval = interval * ease;
      }

      interval = interval * microK;
      break;
    }
    case "Easy": {
      // Slightly increase ease; scale interval more aggressively.
      ease = clamp(ease + 0.1, cfg.easeMin, cfg.easeMax);

      if (interval < 1) {
        interval = cfg.easyMinIntervalDays;
      } else {
        interval = interval * ease * 1.3;
      }

      interval = interval * microK;
      break;
    }
    default: {
      // Exhaustiveness guard (TS should ensure unreachable).
      const _exhaustive: never = input.rating;
      throw new Error(`Unknown rating: ${String(_exhaustive)}`);
    }
  }

  // Ensure interval remains sensible.
  interval = clamp(interval, cfg.againIntervalDays, 36500); // cap at ~100 years to avoid nonsensical dueAt

  const dueAt = nowMs + Math.round(interval * 86400 * 1000);

  const reps = prev.reps + 1;
  const lapses = prev.lapses + (input.rating === "Again" ? 1 : 0);

  const next: ReviewState = {
    questionId: input.questionId,
    dueAt,
    intervalDays: interval,
    ease,
    reps,
    lapses,
    lastReviewedAt: nowMs,
    lastScore: scoreUsed,
    lastRating: input.rating,
  };

  return {
    next,
    debug: {
      scoreUsed,
      microK,
      intervalBefore,
      intervalAfter: interval,
      easeBefore,
      easeAfter: ease,
      dueAt,
    },
  };
}

export function clamp01(n: number): number {
  if (!Number.isFinite(n)) return 0;
  if (n < 0) return 0;
  if (n > 1) return 1;
  return n;
}

export function clamp(n: number, min: number, max: number): number {
  if (!Number.isFinite(n)) return min;
  if (n < min) return min;
  if (n > max) return max;
  return n;
}

export function isDue(state: ReviewState, nowMs: number): boolean {
  return state.dueAt <= nowMs;
}
