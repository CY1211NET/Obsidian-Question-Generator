import { App, normalizePath, TFile } from "obsidian";
import { parseJson, stringifyJson } from "../utils/json";
import type { QuestionIndexFile } from "../types/models";
import { parentDir } from "../utils/fs";

/**
 * Index store utilities for `question-index.json`.
 *
 * The canonical data lives in QuestionBank markdown files as `<!--QUESTION:{...}-->` JSON blocks.
 * The index is a cached accelerator for filtering/searching questions quickly.
 *
 * This module provides:
 * - loadIndex(): read or create empty index
 * - saveIndex(): persist index atomically-ish (best effort)
 * - ensureIndexFileExists(): create if missing
 *
 * Notes:
 * - Obsidian vault write APIs are used (no direct fs).
 * - File is stored in the plugin data folder: `<vault>/.obsidian/plugins/<plugin-id>/question-index.json`
 */

export const INDEX_FILE_VERSION = 1;

export function getIndexFilePath(pluginId: string): string {
  // vault-relative
  return normalizePath(`.obsidian/plugins/${pluginId}/question-index.json`);
}

export function createEmptyIndex(): QuestionIndexFile {
  return {
    version: INDEX_FILE_VERSION,
    questions: {},
  };
}

export async function ensureIndexFileExists(
  app: App,
  pluginId: string,
): Promise<string> {
  const filePath = getIndexFilePath(pluginId);
  if (await app.vault.adapter.exists(filePath)) return filePath;

  // Create parent folders as needed.
  const parent = parentDir(filePath);
  if (parent) {
    await ensureFolder(app, parent);
  }

  try {
    await app.vault.create(filePath, stringifyJson(createEmptyIndex(), 2));
  } catch (e) {
    // If it still fails with already exists, ignore.
    if (!(await app.vault.adapter.exists(filePath))) throw e;
  }
  return filePath;
}

export async function loadIndex(
  app: App,
  pluginId: string,
): Promise<QuestionIndexFile> {
  const filePath = getIndexFilePath(pluginId);
  const existsOnDisk = await app.vault.adapter.exists(filePath);

  if (!existsOnDisk) {
    // Create on demand
    await ensureIndexFileExists(app, pluginId);
    return createEmptyIndex();
  }

  const af = app.vault.getAbstractFileByPath(filePath);
  if (!(af instanceof TFile)) {
    // Exists on disk but not in cache. Use adapter to read.
    const raw = await app.vault.adapter.read(filePath);
    if (!raw.trim()) return createEmptyIndex();
    return parseIndexRaw(raw);
  }

  const raw = await app.vault.read(af);
  if (!raw.trim()) return createEmptyIndex();
  return parseIndexRaw(raw);
}

function parseIndexRaw(raw: string): QuestionIndexFile {
  const parsed = parseJson<QuestionIndexFile>(raw, "question-index.json");

  // Basic shape normalization (avoid crashes on older versions)
  if (!parsed || typeof parsed !== "object") return createEmptyIndex();
  if (typeof (parsed as any).version !== "number")
    (parsed as any).version = INDEX_FILE_VERSION;
  if (
    !(parsed as any).questions ||
    typeof (parsed as any).questions !== "object"
  ) {
    (parsed as any).questions = {};
  }

  return parsed;
}

export async function saveIndex(
  app: App,
  pluginId: string,
  index: QuestionIndexFile,
): Promise<void> {
  const filePath = await ensureIndexFileExists(app, pluginId);
  const af = app.vault.getAbstractFileByPath(filePath);

  if (!(af instanceof TFile)) {
    // Should not happen, but keep safe.
    await app.vault.adapter.write(filePath, stringifyJson(index, 2));
    return;
  }

  index.version = INDEX_FILE_VERSION;
  await app.vault.modify(af, stringifyJson(index, 2));
}

/**
 * Convenience helper to load index, apply a mutation callback, then save.
 */
export async function updateIndex(
  app: App,
  pluginId: string,
  mutator: (index: QuestionIndexFile) => void | Promise<void>,
): Promise<QuestionIndexFile> {
  const index = await loadIndex(app, pluginId);
  await mutator(index);
  await saveIndex(app, pluginId, index);
  return index;
}

async function ensureFolder(app: App, folderPath: string): Promise<void> {
  const path = normalizePath(folderPath);
  if (await app.vault.adapter.exists(path)) return;
  try {
    await app.vault.createFolder(path);
  } catch (e: any) {
    console.warn(`[qgr] ensureFolder: could not create folder '${path}', it might already exist.`, String(e));
  }
}

// parentDir moved to src/utils/fs.ts (shared)
