export type QuestionType = "mcq" | "cloze" | "qa" | "tf";
export type Rating = "Again" | "Hard" | "Good" | "Easy";

/**
 * UI locale selection for the plugin.
 * - "auto": follow Obsidian (best-effort) / fallback to en-US
 * - "zh-CN": Simplified Chinese
 * - "en-US": English
 */
export type UiLocale = "auto" | "zh-CN" | "en-US";

// ---------------------------------------------------------------------------
// Provider profiles (multi-model support)
// ---------------------------------------------------------------------------

/**
 * A single provider profile (one named endpoint + model).
 * Users can create as many as they like: GPT-4o, Claude 3.5, local Ollama, etc.
 */
export interface ProviderProfile {
  /** Unique identifier (nanoid-like string, generated once). */
  id: string;
  /** Human-readable display name (e.g. "GPT-4o Mini", "Local Ollama"). */
  name: string;
  /**
   * Base URL for OpenAI-compatible API.
   * Examples:
   *   - https://api.openai.com/v1
   *   - https://api.anthropic.com/v1   (via proxy / compatible layer)
   *   - http://localhost:11434/v1       (Ollama)
   *   - http://localhost:1234/v1        (LM Studio)
   */
  baseUrl: string;
  /** API key (may be empty for local servers). */
  apiKey: string;
  /** Model name as accepted by the endpoint (e.g. "gpt-4o-mini", "claude-3-5-sonnet"). */
  model: string;
}

export interface ProviderSettings {
  /** ID of the currently active ProviderProfile. */
  activeProfileId: string;
  /** All saved provider profiles. */
  profiles: ProviderProfile[];
}

// ---------------------------------------------------------------------------
// Legacy types (kept only for migration in loadSettings)
// ---------------------------------------------------------------------------

/** @deprecated Use ProviderProfile instead. */
export interface OpenAICompatibleProviderProfile {
  baseUrl: string;
  apiKey: string;
  model: string;
}

/** @deprecated Use ProviderSettings instead. */
export type LegacyProviderId = "cloud" | "local";

// ---------------------------------------------------------------------------
// Generation settings
// ---------------------------------------------------------------------------

export interface GenerationSettings {
  /** Default types to generate. */
  defaultTypes: QuestionType[];
  /** Total questions requested from a source note. */
  questionCount: number;
  /** Temperature passed to the provider (if supported). */
  temperature: number;
  /** MCQ: preferred total number of choices. */
  mcqChoiceCount: number;
  /** MCQ: multi-select correct count range (used by prompt). */
  mcqMultiCorrectMin: number;
  mcqMultiCorrectMax: number;
  /**
   * Rough target ratio (0..1) of multi-select questions among MCQ.
   * (Used in prompt; model may not follow exactly.)
   */
  mcqMultiRatio: number;
  /** Custom system prompt instructions to append. */
  customPrompt: string;
}

// ---------------------------------------------------------------------------
// Review settings
// ---------------------------------------------------------------------------

export interface ReviewSuggestThresholds {
  again: number;
  hard: number;
  good: number;
}

export interface ReviewFilters {
  /** Empty means all categories. */
  categories: string[];
  /** Match if question has ANY tag in this list. */
  tagsAny: string[];
  /** Match if question has ALL tags in this list. */
  tagsAll: string[];
  /** Empty means all types. */
  types: QuestionType[];
  /** Default true: only due questions (new questions treated as due). */
  dueOnly: boolean;
  /** Max questions in a session. */
  limit: number;
  /** Sorting strategy for session queue. */
  sort: "dueAtAsc" | "random";
}

export interface ReviewSettings {
  defaultDueOnly: boolean;
  defaultLimit: number;
  suggestThresholds: ReviewSuggestThresholds;
  lastReviewFilters: ReviewFilters;
}

// ---------------------------------------------------------------------------
// UI settings
// ---------------------------------------------------------------------------

export interface UiSettings {
  locale: UiLocale;
}

// ---------------------------------------------------------------------------
// Plugin settings (top-level)
// ---------------------------------------------------------------------------

export interface PluginSettings {
  /** Vault-relative folder for all question bank files. */
  questionBankRoot: string;
  /**
   * Optional vault-relative root folder for notes, used when inferring category from path.
   * Example: "Notes" to map "Notes/Java/Concurrency/foo.md" => "Java/Concurrency"
   */
  notesRootForCategory: string;

  ui: UiSettings;
  providers: ProviderSettings;
  generation: GenerationSettings;
  review: ReviewSettings;
}

// ---------------------------------------------------------------------------
// Defaults
// ---------------------------------------------------------------------------

/** Generate a simple time-based unique ID for new profiles. */
export function generateProfileId(): string {
  return `p_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
}

export const DEFAULT_PROVIDER_PROFILES: ProviderProfile[] = [
  {
    id: "default_openai",
    name: "OpenAI GPT-4o Mini",
    baseUrl: "https://api.openai.com/v1",
    apiKey: "",
    model: "gpt-4o-mini",
  },
  {
    id: "default_local",
    name: "Local (LM Studio / Ollama)",
    baseUrl: "http://localhost:1234/v1",
    apiKey: "",
    model: "local-model",
  },
];

export const DEFAULT_REVIEW_FILTERS: ReviewFilters = {
  categories: [],
  tagsAny: [],
  tagsAll: [],
  types: ["mcq"],
  dueOnly: true,
  limit: 30,
  sort: "dueAtAsc",
};

export const DEFAULT_SETTINGS: PluginSettings = {
  questionBankRoot: "QuestionBank",
  notesRootForCategory: "",

  ui: {
    locale: "auto",
  },

  providers: {
    activeProfileId: "default_local",
    profiles: DEFAULT_PROVIDER_PROFILES,
  },

  generation: {
    defaultTypes: ["mcq"],
    questionCount: 10,
    temperature: 0.3,
    mcqChoiceCount: 6,
    mcqMultiCorrectMin: 2,
    mcqMultiCorrectMax: 4,
    mcqMultiRatio: 0.4,
    customPrompt: "",
  },

  review: {
    defaultDueOnly: true,
    defaultLimit: 30,
    suggestThresholds: {
      again: 0.25,
      hard: 0.7,
      good: 0.95,
    },
    lastReviewFilters: { ...DEFAULT_REVIEW_FILTERS },
  },
};

// ---------------------------------------------------------------------------
// Migration: old format => new format
// ---------------------------------------------------------------------------

/**
 * Migrate legacy provider settings (cloud/local) to the new profiles array.
 * Called in plugin.loadSettings() to preserve existing user config.
 */
export function migrateProviderSettings(raw: any): ProviderSettings | null {
  // Already new format
  if (raw?.providers?.profiles && Array.isArray(raw.providers.profiles)) {
    return null; // no migration needed
  }

  // Old format: providers.cloud / providers.local
  const oldProviders = raw?.providers as any;
  if (!oldProviders) return null;

  const profiles: ProviderProfile[] = [...DEFAULT_PROVIDER_PROFILES];

  // Patch default_openai profile with old cloud settings
  if (oldProviders.cloud) {
    const c = oldProviders.cloud;
    const idx = profiles.findIndex((p) => p.id === "default_openai");
    if (idx >= 0) {
      profiles[idx] = {
        ...profiles[idx],
        baseUrl: c.baseUrl || profiles[idx].baseUrl,
        apiKey: c.apiKey || "",
        model: c.model || profiles[idx].model,
      };
    }
  }

  // Patch default_local profile with old local settings
  if (oldProviders.local) {
    const l = oldProviders.local;
    const idx = profiles.findIndex((p) => p.id === "default_local");
    if (idx >= 0) {
      profiles[idx] = {
        ...profiles[idx],
        baseUrl: l.baseUrl || profiles[idx].baseUrl,
        apiKey: l.apiKey || "",
        model: l.model || profiles[idx].model,
      };
    }
  }

  // Map old activeProviderId to new activeProfileId
  const oldActive = oldProviders.activeProviderId as string | undefined;
  const activeProfileId =
    oldActive === "cloud" ? "default_openai" : "default_local";

  return { activeProfileId, profiles };
}
