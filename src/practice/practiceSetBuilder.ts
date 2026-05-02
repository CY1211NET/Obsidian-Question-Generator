import type {
  IndexedQuestionInfo,
  QuestionIndexFile,
  ReviewFilters,
  ReviewStateFile,
} from "../types/models";

/**
 * Practice set builder
 *
 * Goals:
 * - Filter candidate questions from the index using the same semantics as review filters:
 *   - categories: empty => all
 *   - tagsAny: match if ANY present
 *   - tagsAll: match if ALL present
 *   - types: empty => all
 * - Pick N questions using deterministic seeded randomization (no replacement)
 * - Optionally respect dueOnly (mostly false for practice sets, but supported)
 *
 * IMPORTANT (your chosen product behavior):
 * - Practice set stores filters + seed + count
 * - Each time you start it, you rebuild the randomized selection from CURRENT bank/index
 *   using the stored seed. That means:
 *   - If candidate pool changes, the resulting selection can change too.
 */

export type PracticeSetBuildOptions = {
  /** Current time in ms for due-only filtering. Default: Date.now() */
  nowMs?: number;

  /** If true and filters.dueOnly=true, treat missing review state as due. Default: true */
  treatMissingStateAsDue?: boolean;

  /**
   * If true, when filters.types is empty, default to ["mcq"].
   * For practice sets you may want all types, so default false.
   */
  defaultToMcqWhenNoType?: boolean;
};

export type PracticeSetBuildResult = {
  seed: number;
  requestedCount: number;
  pickedIds: string[];
  stats: {
    totalIndexed: number;
    matchedByFilter: number;
    consideredAfterDue: number;
    picked: number;
    truncatedBecauseNotEnoughCandidates: boolean;
  };
};

export function buildPracticeSet(params: {
  index: QuestionIndexFile;
  reviewState?: ReviewStateFile;
  filters: ReviewFilters;
  count: number;
  seed: number;
  options?: PracticeSetBuildOptions;
}): PracticeSetBuildResult {
  const nowMs = params.options?.nowMs ?? Date.now();
  const treatMissingStateAsDue = params.options?.treatMissingStateAsDue ?? true;

  const normalizedFilters = normalizeFilters(params.filters, {
    defaultToMcqWhenNoType: params.options?.defaultToMcqWhenNoType ?? false,
  });
  const requestedCount =
    Number.isFinite(params.count) && params.count > 0
      ? Math.trunc(params.count)
      : 20;

  const seed = Number.isFinite(params.seed) ? Math.trunc(params.seed) : nowMs;

  const all = Object.values(params.index.questions ?? {});
  const candidates: IndexedQuestionInfo[] = [];

  for (const info of all) {
    if (!info || typeof info.id !== "string") continue;
    if (!matchesFilters(info, normalizedFilters)) continue;
    candidates.push(info);
  }

  const matchedByFilter = candidates.length;

  const filteredByDue: IndexedQuestionInfo[] = [];
  if (normalizedFilters.dueOnly) {
    const states = params.reviewState?.states ?? {};
    for (const info of candidates) {
      const st = states[info.id];
      const dueAt =
        st?.dueAt ?? (treatMissingStateAsDue ? 0 : Number.POSITIVE_INFINITY);
      if (dueAt <= nowMs) filteredByDue.push(info);
    }
  } else {
    filteredByDue.push(...candidates);
  }

  const consideredAfterDue = filteredByDue.length;

  // Deterministic shuffle by seed, then take first N (no replacement).
  const shuffled = shuffleDeterministic(filteredByDue, seed);
  const picked = shuffled.slice(0, requestedCount).map((x) => x.id);

  return {
    seed,
    requestedCount,
    pickedIds: picked,
    stats: {
      totalIndexed: all.length,
      matchedByFilter,
      consideredAfterDue,
      picked: picked.length,
      truncatedBecauseNotEnoughCandidates: picked.length < requestedCount,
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

  const tagsSet = new Set((info.tags ?? []).map(normalizeTag).filter(Boolean));

  // tagsAll
  if (filters.tagsAll.length > 0) {
    for (const t of filters.tagsAll) {
      if (!tagsSet.has(normalizeTag(t))) return false;
    }
  }

  // tagsAny
  if (filters.tagsAny.length > 0) {
    let any = false;
    for (const t of filters.tagsAny) {
      if (tagsSet.has(normalizeTag(t))) {
        any = true;
        break;
      }
    }
    if (!any) return false;
  }

  return true;
}

function normalizeFilters(
  filters: ReviewFilters,
  opts: { defaultToMcqWhenNoType: boolean }
): ReviewFilters {
  const categories = dedupe(
    (filters.categories ?? []).map((c) => (c ?? "").trim()).filter(Boolean)
  );

  const tagsAny = dedupe(
    (filters.tagsAny ?? []).map(normalizeTag).filter(Boolean)
  );
  const tagsAll = dedupe(
    (filters.tagsAll ?? []).map(normalizeTag).filter(Boolean)
  );

  const types = dedupe((filters.types ?? []).filter(Boolean));
  const normalizedTypes =
    types.length === 0 && opts.defaultToMcqWhenNoType ? (["mcq"] as any) : types;

  const dueOnly = !!filters.dueOnly;

  // For practice sets, sort is not used here; shuffle is always deterministic by seed.
  // Still keep it normalized in case callers display it.
  const sort = filters.sort ?? "random";

  return {
    categories,
    tagsAny,
    tagsAll,
    types: normalizedTypes,
    dueOnly,
    limit:
      typeof filters.limit === "number" && Number.isFinite(filters.limit)
        ? Math.max(0, Math.trunc(filters.limit))
        : 0,
    sort,
  } as ReviewFilters;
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
 * Not cryptographically secure; good enough for stable random practice ordering.
 */
function shuffleDeterministic<T>(arr: T[], seed: number): T[] {
  const out = [...arr];
  let s = (seed >>> 0) || 1;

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
