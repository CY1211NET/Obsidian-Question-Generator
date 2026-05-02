import {
  Notice,
  Plugin,
  TFile,
  normalizePath,
} from "obsidian";

import { I18n } from "./i18n/i18n";
import type {
  IndexedQuestionInfo,
  Question,
  QuestionIndexFile,
  ReviewFilters,
} from "./types/models";
import {
  DEFAULT_SETTINGS,
  type PluginSettings,
  type ProviderProfile,
  migrateProviderSettings,
} from "./types/settings";

import { inferCategory } from "./utils/category";
import { normalizeTags } from "./utils/id";

import { QuestionBankWriter } from "./bank/questionBankWriter";
import { IndexBuilder } from "./index/indexBuilder";
import { loadIndex, saveIndex, updateIndex } from "./index/indexStore";
import { ReviewStateStore } from "./review/reviewStateStore";
import { ReviewFilterModal, ReviewSessionModal } from "./review/reviewModals";
import { QgrSettingTab } from "./settingsTab";
import {
  QUESTION_ASSISTANT_VIEW_TYPE,
  QuestionAssistantView,
} from "./view/questionAssistantView";
import { CreatePracticeSetModal } from "./practice/practiceSetModal";
import {
  tryParsePracticeSetSpecFromMarkdown,
} from "./practice/practiceSetWriter";
import { buildPracticeSet } from "./practice/practiceSetBuilder";
import {
  OpenAiCompatibleProvider,
  type OpenAiCompatibleProfile,
} from "./providers/openAiCompatibleProvider";
import { JsonQuestionImporter } from "./import/jsonImporter";

// Re-export for view module (avoids circular import)
export type { QuestionGeneratorPlugin };

const PLUGIN_ID = "obsidian-question-generator";

class QuestionGeneratorPlugin extends Plugin {
  settings: PluginSettings = DEFAULT_SETTINGS;
  public i18n!: I18n;
  public reviewStateStore!: ReviewStateStore;

  /** Tracked via active-leaf-change to avoid stale getActiveFile() when sidebar is focused. */
  public _trackedFile: TFile | null = null;

  // ── Lifecycle ────────────────────────────────────────────────

  async onload(): Promise<void> {
    console.log("[qgr] Loading Question Generator & Review v0.2.0");
    await this.loadSettings();

    this.i18n = new I18n(this.app, {
      locale: this.settings.ui?.locale ?? "auto",
    });

    this.reviewStateStore = new ReviewStateStore(this.app, {
      pluginId: PLUGIN_ID,
      debounceWrites: true,
      debounceMs: 500,
    });

    this.registerEvent(
      this.app.workspace.on("active-leaf-change", (leaf) => {
        const view = (leaf as any)?.view as { file?: TFile } | undefined;
        if (view?.file instanceof TFile) {
          this._trackedFile = view.file;
        }
        // Do NOT reset on non-file leaves (sidebar, graph, etc.) — keep last known value.
      }),
    );

    this.registerView(
      QUESTION_ASSISTANT_VIEW_TYPE,
      (leaf) => new QuestionAssistantView(leaf, this),
    );

    this.addRibbonIcon("library", this.i18n.t("sidebar.ribbon.open"), async () => {
      await this.activateQuestionAssistantView();
    });

    this.addSettingTab(new QgrSettingTab(this.app, this));

    this.addCommand({
      id: "qgr-generate-ai-from-current-note",
      name: this.i18n.t("command.generate_from_current_note_ai"),
      callback: () => this.generateFromCurrentNoteAi(),
    });

    this.addCommand({
      id: "qgr-rebuild-question-index",
      name: this.i18n.t("command.rebuild_question_index"),
      callback: () => this.rebuildIndex(),
    });

    this.addCommand({
      id: "qgr-start-review-session",
      name: this.i18n.t("command.start_review_session"),
      callback: () => this.startReviewSession(),
    });

    this.addCommand({
      id: "qgr-create-practice-set-random",
      name: this.i18n.t("command.create_practice_set_random"),
      callback: () => this.createPracticeSet(),
    });

    this.addCommand({
      id: "qgr-start-practice-set-from-current-file",
      name: this.i18n.t("command.start_practice_set_current_file"),
      callback: () => this.startPracticeSetFromCurrentFile(),
    });

    this.addCommand({
      id: "qgr-open-question-assistant-sidebar",
      name: this.i18n.t("sidebar.command.open"),
      callback: () => this.activateQuestionAssistantView(),
    });

    this.addCommand({
      id: "qgr-open-current-note-bank",
      name: this.i18n.t("sidebar.command.open_current_bank"),
      callback: () => this.openCurrentNoteBank(),
    });

    this.addCommand({
      id: "qgr-import-questions-from-json",
      name: this.i18n.t("command.import_questions_from_json"),
      callback: () => this.importQuestionsFromJson(),
    });
  }

  async onunload(): Promise<void> {
    this._trackedFile = null;
    this.app.workspace.detachLeavesOfType(QUESTION_ASSISTANT_VIEW_TYPE);
    await this.reviewStateStore.dispose();
  }

  // ── Settings ─────────────────────────────────────────────────

  async loadSettings(): Promise<void> {
    const raw = await this.loadData();

    // ── Migrate old cloud/local format to new profiles[] format ──
    const migrated = migrateProviderSettings(raw);
    if (migrated && raw) {
      (raw as any).providers = migrated;
    }

    this.settings = deepMerge(DEFAULT_SETTINGS, (raw as Partial<PluginSettings>) ?? {});

    // Ensure activeProfileId points to an existing profile
    const profiles = this.settings.providers.profiles;
    if (!profiles.some((p) => p.id === this.settings.providers.activeProfileId)) {
      this.settings.providers.activeProfileId = profiles[0]?.id ?? "";
    }
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
  }

  /** Returns the currently active provider profile, or null if none is configured. */
  public getActiveProfile(): ProviderProfile | null {
    const { activeProfileId, profiles } = this.settings.providers;
    return profiles.find((p) => p.id === activeProfileId) ?? profiles[0] ?? null;
  }

  /** Switch the active provider profile by ID and persist. */
  public async setActiveProfile(id: string): Promise<void> {
    if (!this.settings.providers.profiles.some((p) => p.id === id)) return;
    this.settings.providers.activeProfileId = id;
    await this.saveSettings();
  }

  // ── View helpers ─────────────────────────────────────────────

  public getBestCurrentNoteFile(): TFile | null {
    // 1) Prefer our actively tracked file (follows active-leaf-change).
    if (this._trackedFile) return this._trackedFile;

    // 2) Fallback: Obsidian's getActiveFile.
    const active = this.app.workspace.getActiveFile();
    if (active) return active;

    // 3) Last resort: scan markdown leaves.
    for (const leaf of this.app.workspace.getLeavesOfType("markdown")) {
      const view = leaf.view as { file?: TFile } | undefined;
      if (view?.file instanceof TFile) return view.file;
    }

    return null;
  }

  async activateQuestionAssistantView(): Promise<void> {
    let leaf = this.app.workspace.getLeavesOfType(QUESTION_ASSISTANT_VIEW_TYPE)[0];

    if (!leaf) {
      leaf = this.app.workspace.getRightLeaf(false);
      if (!leaf) return;
      await leaf.setViewState({ type: QUESTION_ASSISTANT_VIEW_TYPE, active: true });
    }

    this.app.workspace.revealLeaf(leaf);
    if (leaf.view instanceof QuestionAssistantView) {
      await leaf.view.refresh();
    }
  }

  async openCurrentNoteBank(): Promise<void> {
    const file = this.getBestCurrentNoteFile();
    if (!file) {
      new Notice(this.i18n.t("notice.no_active_file"));
      return;
    }

    const fm = this.app.metadataCache.getFileCache(file)?.frontmatter ?? {};
    const category = inferCategory(file.path, (fm as any)?.category, {
      notesRootForCategory: this.settings.notesRootForCategory,
      outputSeparator: "/",
    });

    const bankWriter = new QuestionBankWriter(this.app);
    const probe = await bankWriter.appendQuestions(
      {
        app: this.app,
        sourceFilePath: file.path,
        questionBankRoot: this.settings.questionBankRoot,
        category,
        defaultTags: [],
      },
      [],
      { dedupeById: true },
    );

    const af = this.app.vault.getAbstractFileByPath(normalizePath(probe.bankFilePath));
    if (!(af instanceof TFile)) {
      new Notice(this.i18n.t("sidebar.notice.current_bank_not_found"));
      return;
    }

    await this.app.workspace.getLeaf(true).openFile(af);
  }

  // ── AI Generation ────────────────────────────────────────────

  /** Shows a transient loading Notice that is dismissed when the returned setter is called. */
  private showLoadingNotice(message: string): (finalText?: string) => void {
    const notice = new Notice(message, 0);
    let dismissed = false;
    return (finalText?: string) => {
      if (dismissed) return;
      dismissed = true;
      notice.hide();
      if (finalText) new Notice(finalText);
    };
  }

  public async generateFromCurrentNoteAi(options?: { types: string[]; mcqMultiRatio: number }): Promise<void> {
    const file = this.getBestCurrentNoteFile();
    if (!file) {
      new Notice(this.i18n.t("notice.no_active_file"));
      return;
    }

    const profile = this.getActiveProfile();
    if (!profile) {
      new Notice(this.i18n.t("notice.no_provider_configured"));
      return;
    }
    if (!profile.baseUrl?.trim()) {
      new Notice(this.i18n.t("notice.provider_baseurl_empty", { providerId: profile.name }));
      return;
    }
    if (!profile.model?.trim()) {
      new Notice(this.i18n.t("notice.provider_model_empty", { providerId: profile.name }));
      return;
    }

    // ── Loading indicator ──
    const done = this.showLoadingNotice(this.i18n.t("notice.generating_questions"));

    const markdown = await this.app.vault.cachedRead(file);
    const fm = this.app.metadataCache.getFileCache(file)?.frontmatter ?? {};
    const category = inferCategory(file.path, (fm as any)?.category, {
      notesRootForCategory: this.settings.notesRootForCategory,
      outputSeparator: "/",
    });

    const activeTypes = options?.types ?? this.settings.generation.defaultTypes;

    const noteTags = extractTagsFromFrontmatter(fm);
    const sourceTags = normalizeTags([
      ...noteTags,
      "ai-generated",
      "generated-question",
      ...activeTypes,
    ]);

    // Build effective generation settings
    const generationSettings = { ...this.settings.generation };
    if (options?.mcqMultiRatio !== undefined) {
      generationSettings.mcqMultiRatio = options.mcqMultiRatio;
    }

    const provider = new OpenAiCompatibleProvider();
    let result: Awaited<ReturnType<typeof provider.generateFromText>>;
    try {
      result = await provider.generateFromText({
        providerId: profile.id,
        profile,
        markdown,
        sourceFilePath: file.path,
        category,
        sourceTags,
        generation: generationSettings,
        types: activeTypes,
      });
    } catch (e) {
      done();
      const msg = String(e);
      const truncated = msg.length > 300 ? msg.slice(0, 300) + "..." : msg;
      new Notice(this.i18n.t("notice.ai_request_failed", { error: truncated }));
      return;
    }
    done();

    if (result.warnings.length) {
      console.warn("[qgr] provider warnings:", result.warnings);
    }

    if (result.questions.length === 0) {
      const warnMsg = result.warnings.length > 0 ? `Warnings: ${result.warnings[0]}` : "The AI returned an empty list.";
      new Notice(this.i18n.t("notice.ai_json_parse_failed", { error: `No valid questions returned. ${warnMsg}` }));
      console.warn("[qgr] Provider returned raw text:", result.rawText);
      return;
    }

    await this.persistGeneratedQuestions({
      sourceFile: file,
      category,
      defaultTags: sourceTags,
      providerId: profile.id,
      model: profile.model,
      questions: result.questions,
    });
  }

  private async persistGeneratedQuestions(params: {
    sourceFile: TFile;
    category: string;
    defaultTags: string[];
    providerId: string;
    model: string;
    questions: Question[];
  }): Promise<void> {
    const bankWriter = new QuestionBankWriter(this.app);

    const stamped = params.questions.map((q) => ({
      ...q,
      category: q.category?.trim() ? q.category : params.category,
      tags: normalizeTags([...(q.tags ?? []), ...params.defaultTags]),
      source: { ...(q.source ?? {}), filePath: q.source?.filePath ?? params.sourceFile.path },
      meta: { ...(q.meta ?? {}), origin: "ai", providerId: params.providerId, model: params.model },
      createdAt: typeof q.createdAt === "number" ? q.createdAt : Date.now(),
    })) as Question[];

    const writeRes = await bankWriter.appendQuestions(
      {
        app: this.app,
        sourceFilePath: params.sourceFile.path,
        questionBankRoot: this.settings.questionBankRoot,
        category: params.category,
        defaultTags: params.defaultTags,
        meta: { origin: "ai", providerId: params.providerId, model: params.model },
      },
      stamped,
      { dedupeById: true },
    );

    await updateIndex(this.app, PLUGIN_ID, (index) => {
      for (const info of writeRes.appended) index.questions[info.id] = info;
    });

    new Notice(
      this.i18n.t("notice.generated_questions_saved", {
        appendedCount: String(writeRes.appendedCount),
        bankFilePath: writeRes.bankFilePath,
        skippedCount: String(writeRes.skippedCount),
      }),
    );
  }

  // ── JSON Import ──────────────────────────────────────────────

  public async importQuestionsFromJson(): Promise<void> {
    const { ImportJsonModal } = await import("./import/importJsonModal");
    new ImportJsonModal(this.app, {
      i18n: this.i18n,
      onImport: async (filePath) => {
        const af = this.app.vault.getAbstractFileByPath(normalizePath(filePath));
        if (!(af instanceof TFile)) {
          new Notice(this.i18n.t("notice.file_not_found", { path: filePath }));
          return;
        }

        const rawJson = await this.app.vault.read(af);
        const importer = new JsonQuestionImporter(this.app);
        const result = await importer.importFromJsonString(rawJson, this.settings, {
          defaultTags: ["manual-import"],
        });

        if (result.questions.length === 0) {
          const firstIssue =
            result.issues.length > 0
              ? result.issues[0].message
              : "No questions could be parsed.";
          new Notice(this.i18n.t("notice.no_valid_questions_to_import", { errors: firstIssue }));
          if (result.issues.length) {
            console.warn("[qgr] Import issues:", result.issues);
          }
          return;
        }

        // Persist all imported questions
        const bankWriter = new QuestionBankWriter(this.app);
        const category = result.questions[0]?.category ?? "Uncategorized";
        const defaultTags = ["manual-import"];

        const writeRes = await bankWriter.appendQuestions(
          {
            app: this.app,
            sourceFilePath: filePath,
            questionBankRoot: this.settings.questionBankRoot,
            category,
            defaultTags,
            meta: { origin: "import" },
          },
          result.questions,
          { dedupeById: true },
        );

        await updateIndex(this.app, PLUGIN_ID, (index) => {
          for (const info of writeRes.appended) index.questions[info.id] = info;
        });

        new Notice(
          this.i18n.t("notice.imported_questions", {
            totalAppended: String(writeRes.appendedCount),
            totalSkipped: String(
              writeRes.skippedCount + (result.stats.total - result.stats.imported),
            ),
          }),
        );

        if (result.issues.length > 0) {
          new Notice(
            this.i18n.t("notice.import_skipped_some", {
              count: String(result.issues.length),
              first: result.issues[0].message,
            }),
          );
          console.warn("[qgr] Import issues:", result.issues);
        }
      },
    }).open();
  }

  // ── Index ────────────────────────────────────────────────────

  public async rebuildIndex(): Promise<void> {
    const builder = new IndexBuilder(this.app);
    const res = await builder.buildIndex({
      questionBankRoot: this.settings.questionBankRoot,
      includeNonQuestionsMd: false,
    });

    await saveIndex(this.app, PLUGIN_ID, res.index);

    const msg =
      `Index rebuilt. Files=${res.stats.scannedFiles}, ` +
      `indexed=${res.stats.indexedQuestions}, ` +
      `skippedBlocks=${res.stats.skippedBlocks}.`;

    new Notice(this.i18n.t("notice.index_rebuilt", { msg }));
    if (res.warnings.length) {
      console.warn("[qgr] index rebuild warnings:", res.warnings);
      new Notice(this.i18n.t("notice.index_warning_first", { warning: res.warnings[0] }));
    }
  }

  // ── Review session ───────────────────────────────────────────

  private async startReviewSession(): Promise<void> {
    const index = await loadIndex(this.app, PLUGIN_ID);

    const modal = new ReviewFilterModal(this.app, {
      i18n: this.i18n,
      initial: this.settings.review.lastReviewFilters,
      onStart: async (filters) => {
        this.settings.review.lastReviewFilters = filters;
        await this.saveSettings();

        const queue = await this.buildReviewQueue(index, filters);
        if (queue.length === 0) {
          new Notice(this.i18n.t("notice.no_questions_matched_filters"));
          return;
        }

        new ReviewSessionModal(this.app, {
          index,
          queueIds: queue,
          thresholds: this.settings.review.suggestThresholds,
          reviewStateStore: this.reviewStateStore,
          i18n: this.i18n,
        }).open();
      },
    });

    modal.open();
  }

  // ── Practice set ─────────────────────────────────────────────

  public async createPracticeSet(): Promise<void> {
    try {
      const index = await loadIndex(this.app, PLUGIN_ID);

      const modal = new CreatePracticeSetModal({
        app: this.app,
        i18n: this.i18n,
        questionBankRoot: this.settings.questionBankRoot,
        index,
        initialFilters: this.settings.review.lastReviewFilters,
        defaultCount: 20,
        onCreated: async ({ filePath }) => {
          const af = this.app.vault.getAbstractFileByPath(normalizePath(filePath));
          if (af instanceof TFile) {
            await this.app.workspace.getLeaf(true).openFile(af);
          }
        },
      });

      modal.open();
    } catch (e) {
      console.error("[qgr] createPracticeSet error:", e);
      new Notice(`Failed to open practice set modal: ${String(e)}`);
    }
  }

  public async startPracticeSetFromCurrentFile(): Promise<void> {
    try {
      const file = this.getBestCurrentNoteFile();
      if (!file) {
        new Notice(this.i18n.t("notice.no_active_file_open_practice_set"));
        return;
      }

      const content = await this.app.vault.cachedRead(file);
      const spec = tryParsePracticeSetSpecFromMarkdown(content);
      if (!spec) {
        new Notice(this.i18n.t("notice.not_a_practice_set_file"));
        return;
      }

      const index = await loadIndex(this.app, PLUGIN_ID);
      const reviewState = await this.reviewStateStore.getAll();

      const build = buildPracticeSet({
        index,
        reviewState,
        filters: spec.filters,
        count: spec.count,
        seed: spec.seed,
        options: { treatMissingStateAsDue: true },
      });

      if (build.pickedIds.length === 0) {
        new Notice(this.i18n.t("notice.practice_set_no_questions"));
        return;
      }

      if (build.stats.truncatedBecauseNotEnoughCandidates) {
        new Notice(
          this.i18n.t("notice.practice_set_truncated", {
            requested: String(build.requestedCount),
            actual: String(build.pickedIds.length),
          }),
        );
      }

      const queueIds = [...build.pickedIds];
      shuffleInPlace(queueIds);

      new ReviewSessionModal(this.app, {
        index,
        queueIds,
        thresholds: this.settings.review.suggestThresholds,
        reviewStateStore: this.reviewStateStore,
        i18n: this.i18n,
      }).open();
    } catch (e) {
      console.error("[qgr] startPracticeSetFromCurrentFile error:", e);
      new Notice(`Failed to start practice set: ${String(e)}`);
    }
  }

  public async startQuickRandomPractice(): Promise<void> {
    try {
      const index = await loadIndex(this.app, PLUGIN_ID);
      const allIds = Object.keys(index.questions ?? {});
      if (allIds.length === 0) {
        new Notice(this.i18n.t("notice.no_questions_matched_filters"));
        return;
      }

      // Shuffle and take 20
      const shuffled = [...allIds];
      for (let i = shuffled.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        const tmp = shuffled[i];
        shuffled[i] = shuffled[j];
        shuffled[j] = tmp;
      }
      const picked = shuffled.slice(0, 20);

      const { ReviewSessionModal } = await import("./review/reviewModals");
      new ReviewSessionModal(this.app, {
        index,
        queueIds: picked,
        thresholds: this.settings.review.suggestThresholds,
        reviewStateStore: this.reviewStateStore,
        i18n: this.i18n,
      }).open();
    } catch (e) {
      console.error("[qgr] startQuickRandomPractice error:", e);
      new Notice(`Failed to start quick practice: ${String(e)}`);
    }
  }

  // ── Review queue builder ─────────────────────────────────────

  private async buildReviewQueue(
    index: QuestionIndexFile,
    filters: ReviewFilters,
  ): Promise<string[]> {
    const now = Date.now();

    const normalizedCats = (filters.categories ?? []).map((c) => c.trim()).filter(Boolean);
    const normalizedTagsAny = normalizeTags(filters.tagsAny ?? []);
    const normalizedTagsAll = normalizeTags(filters.tagsAll ?? []);
    const normalizedTypes = (filters.types ?? []).map((t) => t.trim() as any).filter(Boolean);
    const dueOnly = filters.dueOnly ?? true;
    const limit = typeof filters.limit === "number" && filters.limit > 0 ? filters.limit : 30;

    const candidates: IndexedQuestionInfo[] = [];

    for (const info of Object.values(index.questions ?? {})) {
      if (normalizedTypes.length && !normalizedTypes.includes(info.type)) continue;
      if (normalizedCats.length && !normalizedCats.includes(info.category)) continue;

      if (normalizedTagsAny.length) {
        const set = new Set(info.tags ?? []);
        if (!normalizedTagsAny.some((t) => set.has(t))) continue;
      }

      if (normalizedTagsAll.length) {
        const set = new Set(info.tags ?? []);
        if (!normalizedTagsAll.every((t) => set.has(t))) continue;
      }

      candidates.push(info);
    }

    // ✅ 并发加载 SRS 状态（修复串行 await 性能问题）
    const states = await Promise.all(
      candidates.map((info) => this.reviewStateStore.getOrCreate(info.id, now)),
    );

    const duePairs = candidates
      .map((info, i) => ({ id: info.id, dueAt: states[i].dueAt }))
      .filter(({ dueAt }) => !dueOnly || dueAt <= now);

    if ((filters.sort ?? "dueAtAsc") === "random") {
      shuffleInPlace(duePairs);
    } else {
      duePairs.sort((a, b) => a.dueAt - b.dueAt);
    }

    return duePairs.slice(0, limit).map((p) => p.id);
  }
}

// ── Helpers ──────────────────────────────────────────────────────

function deepMerge<T>(base: T, overlay: Partial<T>): T {
  if (!overlay) return base;
  const isObj = (v: any) => typeof v === "object" && v !== null && !Array.isArray(v);
  const out: any = Array.isArray(base) ? [...(base as any)] : { ...(base as any) };
  for (const [k, v] of Object.entries(overlay as any)) {
    if (v === undefined) continue;
    const bv = (out as any)[k];
    if (isObj(bv) && isObj(v)) (out as any)[k] = deepMerge(bv, v);
    else (out as any)[k] = v;
  }
  return out as T;
}

function shuffleInPlace<T>(arr: T[]): void {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    const tmp = arr[i];
    arr[i] = arr[j];
    arr[j] = tmp;
  }
}

function extractTagsFromFrontmatter(fm: Record<string, any> | undefined): string[] {
  if (!fm) return [];
  const t = fm.tags;
  if (typeof t === "string") return [t];
  if (Array.isArray(t)) return t.filter((x) => typeof x === "string");
  return [];
}

export default QuestionGeneratorPlugin;
