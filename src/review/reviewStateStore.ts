import { App, normalizePath, TAbstractFile, TFile } from "obsidian";
import { ReviewState, ReviewStateFile } from "../types/models";
import { parseJson, stringifyJson } from "../utils/json";

/**
 * Review state store
 *
 * Stores SRS scheduling state in the plugin's private data directory:
 *   <vault>/.obsidian/plugins/<pluginId>/review-state.json
 *
 * This file is intentionally separate from the question bank markdown files
 * to avoid frequent writes to user-visible notes.
 */

const REVIEW_STATE_VERSION = 1;

export type ReviewStateStoreOptions = {
  pluginId: string;
  /**
   * If true, writes are debounced to reduce IO churn during a review session.
   * Default: true
   */
  debounceWrites?: boolean;
  /** Debounce delay in ms. Default: 500 */
  debounceMs?: number;
};

export class ReviewStateStore {
  private readonly app: App;
  private readonly pluginId: string;

  private readonly debounceWrites: boolean;
  private readonly debounceMs: number;

  private cache: ReviewStateFile | null = null;
  private dirty = false;

  private pendingWriteTimer: number | null = null;
  private pendingWritePromise: Promise<void> | null = null;
  private pendingWriteResolve: (() => void) | null = null;
  private pendingWriteReject: ((err: unknown) => void) | null = null;

  constructor(app: App, options: ReviewStateStoreOptions) {
    this.app = app;
    this.pluginId = options.pluginId;
    this.debounceWrites = options.debounceWrites ?? true;
    this.debounceMs = options.debounceMs ?? 500;
  }

  /**
   * Returns the vault-relative path to the review state JSON file.
   */
  public getStatePath(): string {
    // Obsidian plugin data dir is typically: .obsidian/plugins/<id>/
    return normalizePath(
      `.obsidian/plugins/${this.pluginId}/review-state.json`,
    );
  }

  /**
   * Ensure store is loaded into memory, creating an empty file if missing.
   */
  public async load(): Promise<ReviewStateFile> {
    if (this.cache) return this.cache;

    const path = this.getStatePath();
    await this.ensureParentDirExists(path);

    const existsOnDisk = await this.app.vault.adapter.exists(path);
    if (!existsOnDisk) {
      const initial: ReviewStateFile = {
        version: REVIEW_STATE_VERSION,
        states: {},
      };
      try {
        await this.app.vault.create(path, stringifyJson(initial));
      } catch (e) {
        if (!(await this.app.vault.adapter.exists(path))) throw e;
      }
      this.cache = initial;
      this.dirty = false;
      return initial;
    }

    const af = this.app.vault.getAbstractFileByPath(path);
    let raw: string;
    if (af instanceof TFile) {
      raw = await this.app.vault.read(af);
    } else {
      raw = await this.app.vault.adapter.read(path);
    }
    const parsed = parseJson<ReviewStateFile>(raw, "review-state.json");

    // Basic normalization / migration guard
    if (!parsed || typeof parsed !== "object") {
      throw new Error("Invalid review state data (not an object).");
    }
    const version = (parsed as any).version;
    const states = (parsed as any).states;

    const normalized: ReviewStateFile = {
      version: typeof version === "number" ? version : REVIEW_STATE_VERSION,
      states:
        typeof states === "object" && states
          ? (states as Record<string, ReviewState>)
          : {},
    };

    // Ensure each entry has questionId (older versions may omit)
    for (const [id, st] of Object.entries(normalized.states)) {
      if (!st || typeof st !== "object") continue;
      if (!st.questionId) (st as any).questionId = id;
    }

    this.cache = normalized;
    this.dirty = false;
    return normalized;
  }

  /**
   * Get a question's current review state. Returns null if not present.
   */
  public async get(questionId: string): Promise<ReviewState | null> {
    const data = await this.load();
    return data.states[questionId] ?? null;
  }

  /**
   * Get state for a question, creating an initial state if missing.
   * New (unseen) questions are treated as due immediately by setting dueAt=0.
   */
  public async getOrCreate(
    questionId: string,
    now: number = Date.now(),
  ): Promise<ReviewState> {
    const data = await this.load();
    const existing = data.states[questionId];
    if (existing) return existing;

    const initial: ReviewState = {
      questionId,
      dueAt: 0, // immediate due
      intervalDays: 0,
      ease: 2.5,
      reps: 0,
      lapses: 0,
      lastReviewedAt: undefined,
      lastScore: undefined,
      lastRating: undefined,
    };

    data.states[questionId] = initial;
    this.markDirty();
    await this.maybeScheduleFlush();
    return initial;
  }

  /**
   * Upsert a state entry in memory and (optionally debounced) persist to disk.
   */
  public async upsert(state: ReviewState): Promise<void> {
    const data = await this.load();
    data.states[state.questionId] = state;
    this.markDirty();
    await this.maybeScheduleFlush();
  }

  /**
   * Remove a state entry (e.g., if a question was deleted).
   */
  public async remove(questionId: string): Promise<void> {
    const data = await this.load();
    if (data.states[questionId] !== undefined) {
      delete data.states[questionId];
      this.markDirty();
      await this.maybeScheduleFlush();
    }
  }

  /**
   * Returns in-memory snapshot of all states (loads if needed).
   * Callers should not mutate the returned object directly.
   */
  public async getAll(): Promise<ReviewStateFile> {
    return await this.load();
  }

  /**
   * Flush pending changes to disk (if any).
   * If debounce is enabled, this cancels any scheduled timer and writes immediately.
   */
  public async flush(): Promise<void> {
    await this.load();
    if (!this.dirty) return;

    // Cancel timer if pending; we are writing immediately
    if (this.pendingWriteTimer !== null) {
      window.clearTimeout(this.pendingWriteTimer);
      this.pendingWriteTimer = null;
    }

    await this.writeNow();
  }

  /**
   * Should be called on plugin unload to guarantee persistence.
   */
  public async dispose(): Promise<void> {
    await this.flush();
  }

  // ---- internals ----

  private markDirty(): void {
    this.dirty = true;
  }

  private async maybeScheduleFlush(): Promise<void> {
    if (!this.debounceWrites) {
      await this.writeNow();
      return;
    }

    // If a write is already scheduled, just return the same promise
    if (this.pendingWritePromise) return this.pendingWritePromise;

    this.pendingWritePromise = new Promise<void>((resolve, reject) => {
      this.pendingWriteResolve = resolve;
      this.pendingWriteReject = reject;
    });

    this.pendingWriteTimer = window.setTimeout(async () => {
      this.pendingWriteTimer = null;
      try {
        await this.writeNow();
        this.pendingWriteResolve?.();
      } catch (err) {
        this.pendingWriteReject?.(err);
      } finally {
        this.pendingWritePromise = null;
        this.pendingWriteResolve = null;
        this.pendingWriteReject = null;
      }
    }, this.debounceMs);

    return this.pendingWritePromise;
  }

  private async writeNow(): Promise<void> {
    const data = await this.load();
    if (!this.dirty) return;

    const path = this.getStatePath();
    await this.ensureParentDirExists(path);

    const content = stringifyJson(
      {
        version: data.version ?? REVIEW_STATE_VERSION,
        states: data.states ?? {},
      } satisfies ReviewStateFile,
      2,
    );

    const af = this.app.vault.getAbstractFileByPath(path);
    if (af instanceof TFile) {
      await this.app.vault.modify(af, content);
    } else {
      const existsOnDisk = await this.app.vault.adapter.exists(path);
      if (existsOnDisk) {
        await this.app.vault.adapter.write(path, content);
      } else {
        await this.app.vault.create(path, content);
      }
    }

    this.dirty = false;
  }

  private async ensureParentDirExists(filePath: string): Promise<void> {
    const parent = parentDir(filePath);
    if (!parent) return;

    if (await this.app.vault.adapter.exists(parent)) {
      const abs = this.app.vault.getAbstractFileByPath(parent);
      if (abs instanceof TFile) {
        throw new Error(`Expected a folder but found a file at: ${parent}`);
      }
      return;
    }

    try {
      await this.app.vault.createFolder(parent);
    } catch (e: any) {
      console.warn(`[qgr] ensureParentDirExists: could not create folder '${parent}', it might already exist.`, String(e));
    }
  }
}

function parentDir(p: string): string {
  const posix = normalizePath(p);
  const idx = posix.lastIndexOf("/");
  if (idx <= 0) return "";
  return posix.slice(0, idx);
}
