import { tryParseJson } from "../utils/json";
import type { ReviewFilters } from "../types/models";
import { normalizeTags } from "../utils/id";

/**
 * Practice Set codec
 *
 * A Practice Set is a saved "recipe" for building a randomized question set.
 * In your chosen behavior:
 * - It stores filters + seed + count
 * - Every time you start it, you re-build a randomized selection from the *current* question bank
 *   using the saved seed (so it is deterministic for a given candidate pool, but changes if the pool changes).
 *
 * Storage format (in vault as Markdown, under QuestionBank/PracticeSets/):
 *
 *   <!--PRACTICE_SET:{...json...}-->
 *   # Practice Set: <name>
 *   - createdAt: ...
 *   - seed: ...
 *   - count: 20
 *   - filters: ...
 *
 * This module only encodes/decodes the practice set definition.
 * Building the actual list of question IDs is handled elsewhere.
 */

export const PRACTICE_SET_MARKER_PREFIX = "<!--PRACTICE_SET:";
export const PRACTICE_SET_MARKER_SUFFIX = "-->";

export type PracticeSetSort = "dueAtAsc" | "random";

/**
 * Practice set definition stored on disk.
 * It intentionally resembles ReviewFilters but is meant for random practice/paper generation.
 */
export interface PracticeSetDefinition {
  /** Stable-ish id for this practice set file/definition. */
  id: string;

  /** Optional display name; also used for file naming. */
  name?: string;

  /** Unix epoch ms. */
  createdAt: number;

  /** Deterministic seed for randomization. */
  seed: number;

  /** Requested number of questions to pick. Default is 20 (enforced at UI layer). */
  count: number;

  /** Filters applied to the question index to get candidate pool. */
  filters: {
    categories: string[];
    tagsAny: string[];
    tagsAll: string[];
    types: Array<"mcq" | "cloze" | "qa" | "tf">;

    /**
     * For practice sets, this should usually be false.
     * Keep the field for compatibility; builder can ignore or respect it.
     */
    dueOnly?: boolean;

    /**
     * Sorting hint. For practice sets, you typically want "random".
     * If omitted, builder should use "random".
     */
    sort?: PracticeSetSort;
  };

  /**
   * Optional: whether answering questions from this practice set should write into SRS.
   * Your chosen behavior is "true" (practice also writes SRS).
   * The UI/runner should default to true if missing.
   */
  writeToSrs?: boolean;

  /**
   * Optional free-form tags for organizing practice sets (not the questions).
   * Purely for future UI; safe to ignore for now.
   */
  tags?: string[];
}

export interface DecodePracticeSetResult {
  practiceSet: PracticeSetDefinition | null;
  issues: Array<{ offset: number; message: string }>;
}

/**
 * Encodes a practice set definition into markdown content.
 * The first line is the machine-readable marker.
 */
export function encodePracticeSetMarkdown(def: PracticeSetDefinition): string {
  const normalized = normalizePracticeSetDefinition(def);

  const marker = `${PRACTICE_SET_MARKER_PREFIX}${JSON.stringify(
    normalized,
  )}${PRACTICE_SET_MARKER_SUFFIX}`;

  const lines: string[] = [];
  lines.push(marker);
  lines.push(`# Practice Set${normalized.name ? `: ${normalized.name}` : ""}`);
  lines.push("");
  lines.push(`- id: \`${normalized.id}\``);
  lines.push(`- createdAt: ${new Date(normalized.createdAt).toISOString()}`);
  lines.push(`- seed: \`${normalized.seed}\``);
  lines.push(`- count: \`${normalized.count}\``);
  lines.push(`- writeToSrs: \`${String(normalized.writeToSrs ?? true)}\``);
  lines.push("");
  lines.push("## Filters");
  lines.push(`- categories: ${formatInlineList(normalized.filters.categories)}`);
  lines.push(`- tagsAny: ${formatInlineList(normalized.filters.tagsAny)}`);
  lines.push(`- tagsAll: ${formatInlineList(normalized.filters.tagsAll)}`);
  lines.push(`- types: ${formatInlineList(normalized.filters.types)}`);
  if (typeof normalized.filters.dueOnly === "boolean") {
    lines.push(`- dueOnly: \`${String(normalized.filters.dueOnly)}\``);
  }
  lines.push(`- sort: \`${normalized.filters.sort ?? "random"}\``);
  lines.push("");

  return lines.join("\n");
}

/**
 * Decodes a practice set definition from markdown content.
 * Looks for the first <!--PRACTICE_SET: ... --> marker and parses its JSON.
 */
export function decodePracticeSetMarkdown(markdown: string): DecodePracticeSetResult {
  const issues: Array<{ offset: number; message: string }> = [];

  if (!markdown || !markdown.trim()) return { practiceSet: null, issues };

  const marker = findFirstPracticeSetMarker(markdown);
  if (!marker) {
    issues.push({ offset: 0, message: "Missing PRACTICE_SET marker." });
    return { practiceSet: null, issues };
  }

  const parsed = tryParseJson<unknown>(marker.rawJson);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    issues.push({
      offset: marker.offset,
      message: "Failed to parse PRACTICE_SET JSON (not a JSON object).",
    });
    return { practiceSet: null, issues };
  }

  const coerced = coercePracticeSetDefinition(parsed);
  if (!coerced.ok) {
    issues.push({ offset: marker.offset, message: coerced.message });
    return { practiceSet: null, issues };
  }

  return { practiceSet: coerced.value, issues };
}

/**
 * Extract PRACTICE_SET definition from an Obsidian file that may contain multiple markers.
 * This returns the first valid definition; invalid ones produce issues and are skipped.
 */
export function decodeFirstValidPracticeSetMarkdown(markdown: string): DecodePracticeSetResult {
  const issues: Array<{ offset: number; message: string }> = [];
  const markers = findAllPracticeSetMarkers(markdown);

  if (markers.length === 0) {
    issues.push({ offset: 0, message: "Missing PRACTICE_SET marker." });
    return { practiceSet: null, issues };
  }

  for (const m of markers) {
    const parsed = tryParseJson<unknown>(m.rawJson);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      issues.push({
        offset: m.offset,
        message: "Failed to parse PRACTICE_SET JSON (not a JSON object).",
      });
      continue;
    }

    const coerced = coercePracticeSetDefinition(parsed);
    if (!coerced.ok) {
      issues.push({ offset: m.offset, message: coerced.message });
      continue;
    }

    return { practiceSet: coerced.value, issues };
  }

  return { practiceSet: null, issues };
}

/**
 * Normalizes a PracticeSetDefinition to keep it safe and consistent before saving.
 */
export function normalizePracticeSetDefinition(def: PracticeSetDefinition): PracticeSetDefinition {
  const createdAt =
    typeof def.createdAt === "number" && Number.isFinite(def.createdAt)
      ? def.createdAt
      : Date.now();

  const seed =
    typeof def.seed === "number" && Number.isFinite(def.seed)
      ? Math.trunc(def.seed)
      : Math.trunc(Date.now());

  const count =
    typeof def.count === "number" && Number.isFinite(def.count)
      ? Math.max(1, Math.trunc(def.count))
      : 20;

  const id = typeof def.id === "string" && def.id.trim() ? def.id.trim() : `ps_${seed}`;

  const name = typeof def.name === "string" ? def.name.trim() : undefined;

  const filters = normalizePracticeSetFilters(def.filters);

  const writeToSrs =
    typeof def.writeToSrs === "boolean" ? def.writeToSrs : true;

  const tags = normalizeTags(def.tags ?? []);

  return {
    id,
    name: name || undefined,
    createdAt,
    seed,
    count,
    filters,
    writeToSrs,
    tags: tags.length ? tags : undefined,
  };
}

export function normalizePracticeSetFilters(filters: PracticeSetDefinition["filters"]): PracticeSetDefinition["filters"] {
  const categories = dedupe(
    (filters?.categories ?? []).map((c) => String(c ?? "").trim()).filter(Boolean),
  );

  const tagsAny = normalizeTags(filters?.tagsAny ?? []);
  const tagsAll = normalizeTags(filters?.tagsAll ?? []);

  const allowedTypes = new Set(["mcq", "cloze", "qa", "tf"]);
  const types = dedupe(
    (filters?.types ?? [])
      .map((t) => String(t ?? "").trim().toLowerCase())
      .filter((t) => allowedTypes.has(t)) as Array<"mcq" | "cloze" | "qa" | "tf">,
  );

  const dueOnly = typeof filters?.dueOnly === "boolean" ? filters.dueOnly : undefined;

  const sort = filters?.sort === "dueAtAsc" || filters?.sort === "random" ? filters.sort : undefined;

  return {
    categories,
    tagsAny,
    tagsAll,
    types,
    dueOnly,
    sort,
  };
}

/**
 * Convert a PracticeSetDefinition to ReviewFilters shape for queue building,
 * if you want to reuse existing filtering logic.
 *
 * Note:
 * - Practice set builder should ignore `dueOnly` by default unless explicitly set.
 * - For practice sets, `sort` typically becomes \"random\".
 */
export function toReviewFilters(
  def: PracticeSetDefinition,
  defaults?: { dueOnly?: boolean; limit?: number; sort?: ReviewFilters["sort"] },
): ReviewFilters {
  const dueOnly =
    typeof def.filters.dueOnly === "boolean"
      ? def.filters.dueOnly
      : (defaults?.dueOnly ?? false);

  const limit =
    typeof def.count === "number" && Number.isFinite(def.count)
      ? Math.max(1, Math.trunc(def.count))
      : (defaults?.limit ?? 20);

  const sort =
    (def.filters.sort === "random" || def.filters.sort === "dueAtAsc")
      ? def.filters.sort
      : (defaults?.sort ?? "random");

  return {
    categories: [...(def.filters.categories ?? [])],
    tagsAny: [...(def.filters.tagsAny ?? [])],
    tagsAll: [...(def.filters.tagsAll ?? [])],
    types: [...(def.filters.types ?? [])] as any,
    dueOnly,
    limit,
    sort,
  };
}

type MarkerMatch = { offset: number; rawJson: string; fullMarker: string };

function findFirstPracticeSetMarker(markdown: string): MarkerMatch | null {
  const markers = findAllPracticeSetMarkers(markdown);
  return markers.length ? markers[0] : null;
}

function findAllPracticeSetMarkers(markdown: string): MarkerMatch[] {
  const out: MarkerMatch[] = [];
  const re = /<!--PRACTICE_SET:([\s\S]*?)-->/g;

  let m: RegExpExecArray | null;
  while ((m = re.exec(markdown)) !== null) {
    const fullMarker = m[0];
    const rawJson = (m[1] ?? "").trim();
    out.push({ offset: m.index, rawJson, fullMarker });
  }

  return out;
}

type CoerceOk = { ok: true; value: PracticeSetDefinition };
type CoerceErr = { ok: false; message: string };
type CoerceResult = CoerceOk | CoerceErr;

function coercePracticeSetDefinition(raw: unknown): CoerceResult {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, message: "PRACTICE_SET JSON must be an object." };
  }

  const obj = raw as Record<string, unknown>;

  const id = typeof obj.id === "string" ? obj.id.trim() : "";
  const createdAt = typeof obj.createdAt === "number" ? obj.createdAt : Date.now();
  const seed = typeof obj.seed === "number" ? obj.seed : Date.now();
  const count = typeof obj.count === "number" ? obj.count : 20;

  const name = typeof obj.name === "string" ? obj.name.trim() : undefined;
  const writeToSrs = typeof obj.writeToSrs === "boolean" ? obj.writeToSrs : undefined;

  const tags = Array.isArray(obj.tags) ? obj.tags.filter((t) => typeof t === "string") as string[] : undefined;

  const filtersRaw = obj.filters;
  if (!filtersRaw || typeof filtersRaw !== "object" || Array.isArray(filtersRaw)) {
    return { ok: false, message: "PRACTICE_SET JSON missing object field: filters" };
  }

  const f = filtersRaw as Record<string, unknown>;
  const categories = Array.isArray(f.categories) ? f.categories.filter((c) => typeof c === "string") as string[] : [];
  const tagsAny = Array.isArray(f.tagsAny) ? f.tagsAny.filter((t) => typeof t === "string") as string[] : [];
  const tagsAll = Array.isArray(f.tagsAll) ? f.tagsAll.filter((t) => typeof t === "string") as string[] : [];
  const types = Array.isArray(f.types) ? f.types.filter((t) => typeof t === "string") as string[] : [];

  const dueOnly = typeof f.dueOnly === "boolean" ? f.dueOnly : undefined;
  const sort = f.sort === "dueAtAsc" || f.sort === "random" ? (f.sort as PracticeSetSort) : undefined;

  const def: PracticeSetDefinition = normalizePracticeSetDefinition({
    id: id || `ps_${Math.trunc(seed)}`,
    name,
    createdAt,
    seed: Math.trunc(seed),
    count: Math.max(1, Math.trunc(count)),
    filters: {
      categories,
      tagsAny,
      tagsAll,
      types: types as any,
      dueOnly,
      sort,
    },
    writeToSrs,
    tags,
  });

  // Some basic sanity: require at least one type or treat as default mcq
  if (!def.filters.types.length) {
    def.filters.types = ["mcq"];
  }

  return { ok: true, value: def };
}

function formatInlineList(items: string[]): string {
  if (!items?.length) return "`(all)`";
  return items.map((x) => `\`${x}\``).join(", ");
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
