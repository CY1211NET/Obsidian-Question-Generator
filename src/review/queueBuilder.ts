import type {
  IndexedQuestionInfo,
  QuestionIndexFile,
  ReviewFilters,
  ReviewStateFile,
} from "../types/models";

export type QueueItem = {
  id: string;
  info: IndexedQuestionInfo;
  dueAt: number;
  intervalDays: number;
  ease: number;
  reps: number;
  lapses: number;
  /** True if question has no persisted state yet (treated as due). */
  isNew: boolean;
};

export type BuildQueueResult = {
  items: QueueItem[];
  stats: {
    totalIndexed: number;
    matchedByFilter: number;
    missingFromIndex: number;
    dueConsidered: number;
    dueIncluded: number;
  };
};

export type BuildQueueOptions = {
  nowMs?: number;
  /** If true, missing states are created as due (dueAt=0). Default: true */
  treatMissingStateAsDue?: boolean;
  /** If true and filters.sort=random, randomize with deterministic seed. */
  randomSeed?: number;
};

/**
 * Build a review queue from:
 * - `filters` (category/tags/type/dueOnly/limit/sort)
 * - `index` (cached metadata of all questions)
 * - `reviewState` (SRS schedule and stats)
 *
 * Notes:
 * - This function is pure (does not mutate inputs).
 * - Missing review state is treated as "new" and due immediately by default.
 * - Tag matching:
 *   - tagsAny: question matches if it has ANY of these tags
 *   - tagsAll: question matches if it has ALL of these tags
 */
export function buildReviewQueue(params: {
  filters: ReviewFilters;
  index: QuestionIndexFile;
  reviewState: ReviewStateFile;
  options?: BuildQueueOptions;
}): BuildQueueResult {
  const { filters, index, reviewState } = params;
  const nowMs = params.options?.nowMs ?? Date.now();
  const treatMissingStateAsDue = params.options?.treatMissingStateAsDue ?? true;

  const all = Object.values(index.questions ?? {});

  const normalizedFilters = normalizeFilters(filters);

  const items: QueueItem[] = [];
  let matchedByFilter = 0;
  let dueConsidered = 0;
  let dueIncluded = 0;

  for (const info of all) {
    if (!info || typeof info.id !== "string") continue;

    if (!matchesFilters(info, normalizedFilters)) continue;
    matchedByFilter++;

    const st = (reviewState.states ?? {})[info.id];

    const isNew = !st;
    const dueAt = st?.dueAt ?? (treatMissingStateAsDue ? 0 : Number.POSITIVE_INFINITY);

    const intervalDays = st?.intervalDays ?? 0;
    const ease = st?.ease ?? 2.5;
    const reps = st?.reps ?? 0;
    const lapses = st?.lapses ?? 0;

    // dueOnly handling
    if (normalizedFilters.dueOnly) {
      dueConsidered++;
      if (dueAt <= nowMs) {
        dueIncluded++;
      } else {
        continue;
      }
    }

    items.push({
      id: info.id,
      info,
      dueAt,
      intervalDays,
      ease,
      reps,
      lapses,
      isNew,
    });
  }

  // Sorting
  const sorted = sortQueueItems(items, normalizedFilters, {
    nowMs,
    seed: params.options?.randomSeed,
  });

  // Limit
  const limited =
    normalizedFilters.limit > 0 ? sorted.slice(0, normalizedFilters.limit) : sorted;

  return {
    items: limited,
    stats: {
      totalIndexed: all.length,
      matchedByFilter,
      missingFromIndex: 0,
      dueConsidered,
      dueIncluded,
    },
  };
}

function matchesFilters(info: IndexedQuestionInfo, filters: ReviewFilters): boolean {
  // Category
  if (filters.categories.length > 0) {
    if (!filters.categories.includes((info.category ?? "").trim())) return false;
  }

  // Type
  if (filters.types.length > 0) {
    if (!filters.types.includes(info.type)) return false;
  }

  const tags = new Set((info.tags ?? []).map(normalizeTag).filter(Boolean));

  // tagsAll
  if (filters.tagsAll.length > 0) {
    for (const t of filters.tagsAll) {
      if (!tags.has(normalizeTag(t))) return false;
    }
  }

  // tagsAny
  if (filters.tagsAny.length > 0) {
    let any = false;
    for (const t of filters.tagsAny) {
      if (tags.has(normalizeTag(t))) {
        any = true;
        break;
      }
    }
    if (!any) return false;
  }

  return true;
}

function normalizeFilters(filters: ReviewFilters): ReviewFilters {
  return {
    categories: dedupe(filters.categories.map((c) => (c ?? "").trim()).filter(Boolean)),
    tagsAny: dedupe(filters.tagsAny.map(normalizeTag).filter(Boolean)),
    tagsAll: dedupe(filters.tagsAll.map(normalizeTag).filter(Boolean)),
    types: dedupe((filters.types ?? []).filter(Boolean)),
    dueOnly: !!filters.dueOnly,
    limit: Number.isFinite(filters.limit) ? Math.max(0, Math.trunc(filters.limit)) : 0,
    sort: filters.sort ?? "dueAtAsc",
  };
}

function sortQueueItems(
  items: QueueItem[],
  filters: ReviewFilters,
  ctx: { nowMs: number; seed?: number }
): QueueItem[] {
  const sort = filters.sort ?? "dueAtAsc";

  if (sort === "random") {
    const seed = Number.isFinite(ctx.seed as number) ? (ctx.seed as number) : ctx.nowMs;
    return shuffleDeterministic(items, seed);
  }

  // Default: dueAt ascending, then new first, then createdAt ascending as stable-ish tie-breaker
  return [...items].sort((a, b) => {
    if (a.dueAt !== b.dueAt) return a.dueAt - b.dueAt;
    if (a.isNew !== b.isNew) return a.isNew ? -1 : 1;
    const ac = a.info.createdAt ?? 0;
    const bc = b.info.createdAt ?? 0;
    if (ac !== bc) return ac - bc;
    return a.id.localeCompare(b.id);
  });
}

function normalizeTag(tag: string): string {
  return (tag ?? "").trim().replace(/^#+/, "").trim().toLowerCase();
}

function dedupe<T>(arr: T[]): T[] {
  const out: T[] = [];
  const seen = new Set<T>();
  for (const v of arr) {
    if (seen.has(v)) continue;
    seen.add(v);
    out.push(v);
  }
  return out;
}

/**
 * Deterministic shuffle (Fisher-Yates) using a simple LCG PRNG.
 * Good enough for UI ordering; not cryptographically secure.
 */
function shuffleDeterministic<T>(arr: T[], seed: number): T[] {
  const out = [...arr];
  let s = seed >>> 0;

  for (let i = out.length - 1; i > 0; i--) {
    s = lcgNext(s);
    const r = s / 0xffffffff;
    const j = Math.floor(r * (i + 1));
    const tmp = out[i];
    out[i] = out[j];
    out[j] = tmp;
  }

  return out;
}

function lcgNext(state: number): number {
  // LCG parameters from Numerical Recipes
  return (Math.imul(1664525, state) + 1013904223) >>> 0;
}
