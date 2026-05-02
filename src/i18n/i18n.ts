/**
 * Lightweight i18n for the plugin.
 *
 * Goals:
 * - Provide `t(key, params?)` translation lookup with fallback.
 * - Support locale selection: "auto" | explicit (e.g. "en-US", "zh-CN").
 * - Keep it framework-free and easy to extend by adding new locale JSON.
 *
 * Notes:
 * - Obsidian does not guarantee a stable public API for current UI language across versions.
 *   So "auto" uses best-effort detection and falls back to en-US.
 */

import enUS from "./locales/en-US.json";
import zhCN from "./locales/zh-CN.json";

export type SupportedLocale = "en-US" | "zh-CN";
export type LocaleSetting = "auto" | SupportedLocale;

export type TranslateParams = Record<
  string,
  string | number | boolean | null | undefined
>;

export type I18nConfig = {
  /**
   * Locale selection from settings:
   * - "auto": best-effort detect from Obsidian, else fallback
   * - "en-US" | "zh-CN": explicit
   */
  locale: LocaleSetting;

  /**
   * Optional app-like object for auto detection.
   * We keep this type loose to avoid hard dependency on Obsidian types here.
   */
  app?: unknown;

  /**
   * Default fallback locale if everything else fails.
   * Default: "en-US"
   */
  fallbackLocale?: SupportedLocale;
};

type Dictionary = Record<string, string>;

const DICTS: Record<SupportedLocale, Dictionary> = {
  "en-US": enUS as unknown as Dictionary,
  "zh-CN": zhCN as unknown as Dictionary,
};

const DEFAULT_FALLBACK: SupportedLocale = "en-US";

let currentLocaleSetting: LocaleSetting = "auto";
let currentLocaleResolved: SupportedLocale = DEFAULT_FALLBACK;
let fallbackLocale: SupportedLocale = DEFAULT_FALLBACK;

/**
 * Initialize i18n (call on plugin load, and whenever settings locale changes).
 */
export function initI18n(config: I18nConfig): void {
  currentLocaleSetting = config.locale ?? "auto";
  fallbackLocale = config.fallbackLocale ?? DEFAULT_FALLBACK;
  currentLocaleResolved = resolveLocale(
    currentLocaleSetting,
    config.app,
    fallbackLocale,
  );
}

/**
 * Get the effective resolved locale (never "auto").
 */
export function getResolvedLocale(): SupportedLocale {
  return currentLocaleResolved;
}

/**
 * Get the locale setting ("auto" or explicit).
 */
export function getLocaleSetting(): LocaleSetting {
  return currentLocaleSetting;
}

/**
 * Set locale setting and resolve immediately.
 * This is a convenience wrapper; prefer `initI18n` if you also want to pass app.
 */
export function setLocale(setting: LocaleSetting, app?: unknown): void {
  currentLocaleSetting = setting;
  currentLocaleResolved = resolveLocale(setting, app, fallbackLocale);
}

/**
 * Translate a key.
 *
 * Behavior:
 * - Look up in resolved locale dictionary
 * - Fallback to fallbackLocale dictionary
 * - If still missing, returns the key itself
 * - Supports simple "{param}" interpolation
 */
export function t(key: string, params?: TranslateParams): string {
  const dict = DICTS[currentLocaleResolved] ?? {};
  const fallbackDict = DICTS[fallbackLocale] ?? {};

  const template = dict[key] ?? fallbackDict[key] ?? key;
  return interpolate(template, params);
}

/**
 * Translate a key but return null if missing from both dictionaries.
 */
export function tOptional(
  key: string,
  params?: TranslateParams,
): string | null {
  const dict = DICTS[currentLocaleResolved] ?? {};
  const fallbackDict = DICTS[fallbackLocale] ?? {};

  const template = dict[key] ?? fallbackDict[key];
  if (template === undefined) return null;
  return interpolate(template, params);
}

/**
 * Best-effort resolve a locale from a LocaleSetting.
 */
export function resolveLocale(
  setting: LocaleSetting,
  app?: unknown,
  fallback: SupportedLocale = DEFAULT_FALLBACK,
): SupportedLocale {
  if (setting === "en-US" || setting === "zh-CN") return setting;
  // auto
  const detected = detectObsidianLocale(app);
  if (detected) return detected;
  return fallback;
}

/**
 * Try to detect Obsidian locale.
 *
 * This is intentionally defensive:
 * - Different Obsidian versions may expose locale differently.
 * - We try common patterns and normalize.
 */
export function detectObsidianLocale(app?: unknown): SupportedLocale | null {
  const raw =
    // Common pattern: app.vault.getConfig("locale")
    tryGetVaultConfigLocale(app) ??
    // Some builds may expose app.locale / app.i18n / moment locale etc.
    tryGetLooseLocaleFields(app) ??
    // Browser language as last resort
    tryGetNavigatorLanguage();

  if (!raw) return null;

  const normalized = normalizeLocale(raw);
  if (normalized === "zh-CN") return "zh-CN";
  if (normalized === "en-US") return "en-US";

  // If normalized is a more generic language, map it.
  // Example: "zh" => zh-CN, "en" => en-US.
  if (normalized === "zh") return "zh-CN";
  if (normalized === "en") return "en-US";

  return null;
}

function tryGetVaultConfigLocale(app?: unknown): string | null {
  try {
    const a: any = app as any;
    const vault = a?.vault;
    const getConfig = vault?.getConfig;
    if (typeof getConfig === "function") {
      const v = getConfig.call(vault, "locale");
      if (typeof v === "string" && v.trim()) return v.trim();
    }
  } catch {
    // ignore
  }
  return null;
}

function tryGetLooseLocaleFields(app?: unknown): string | null {
  try {
    const a: any = app as any;
    const candidates: unknown[] = [
      a?.locale,
      a?.i18n?.locale,
      a?.i18n?.currentLocale,
      a?.appId?.locale, // unlikely, but harmless
    ];

    for (const c of candidates) {
      if (typeof c === "string" && c.trim()) return c.trim();
    }
  } catch {
    // ignore
  }
  return null;
}

function tryGetNavigatorLanguage(): string | null {
  try {
    const nav: any = (globalThis as any).navigator;
    const lang = nav?.language;
    if (typeof lang === "string" && lang.trim()) return lang.trim();
  } catch {
    // ignore
  }
  return null;
}

function normalizeLocale(input: string): string {
  const s = (input ?? "").trim();
  if (!s) return "";

  // Normalize separators and case.
  // "en-us" -> "en-US"
  // "zh-cn" -> "zh-CN"
  const parts = s.replaceAll("_", "-").split("-").filter(Boolean);
  if (parts.length === 0) return "";

  const lang = parts[0].toLowerCase();
  if (parts.length === 1) return lang;

  const region = parts[1].toUpperCase();
  return `${lang}-${region}`;
}

function interpolate(template: string, params?: TranslateParams): string {
  if (!params) return template;

  // Replace {key} tokens with stringified values.
  return template.replace(/\{(\w+)\}/g, (_m, k: string) => {
    const v = params[k];
    if (v === null || v === undefined) return "";
    return String(v);
  });
}

/**
 * For diagnostics: list missing keys in a locale compared to fallback.
 * (Not used at runtime; exported for potential dev tooling.)
 */
export function listMissingKeys(
  locale: SupportedLocale,
  comparedTo: SupportedLocale = DEFAULT_FALLBACK,
): string[] {
  const base = DICTS[comparedTo] ?? {};
  const target = DICTS[locale] ?? {};
  const missing: string[] = [];
  for (const k of Object.keys(base)) {
    if (!(k in target)) missing.push(k);
  }
  return missing.sort();
}

/**
 * Simple class wrapper to allow instance-style usage in the plugin.
 * This keeps backward compatibility with module-level helpers.
 */
export class I18n {
  constructor(
    app?: unknown,
    config?: { locale?: LocaleSetting; fallbackLocale?: SupportedLocale },
  ) {
    initI18n({
      locale: config?.locale ?? "auto",
      app,
      fallbackLocale: config?.fallbackLocale,
    });
  }

  t(key: string, params?: TranslateParams): string {
    return t(key, params);
  }

  tOptional(key: string, params?: TranslateParams): string | null {
    return tOptional(key, params);
  }

  setLocale(setting: LocaleSetting, app?: unknown): void {
    setLocale(setting, app);
  }

  getResolvedLocale(): SupportedLocale {
    return getResolvedLocale();
  }

  getLocaleSetting(): LocaleSetting {
    return getLocaleSetting();
  }
}
