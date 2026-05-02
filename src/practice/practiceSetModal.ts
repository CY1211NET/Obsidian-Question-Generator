import { App, Modal, Notice, Setting } from "obsidian";
import type { QuestionIndexFile, ReviewFilters } from "../types/models";
import { normalizeTags } from "../utils/id";
import { I18n } from "../i18n/i18n";
import type { PracticeSetSpec } from "./practiceSetWriter";
import { PracticeSetWriter } from "./practiceSetWriter";

/**
 * Practice Set creation modal
 *
 * Your chosen behavior:
 * - Default count = 20
 * - Practice set file stores filters + seed + count (NOT fixed questionIds)
 * - When you start the practice set later, it will re-randomize using seed + current index
 * - Answering within a practice session SHOULD write to SRS (handled by runner; we store this intent via filters/options)
 *
 * This modal's responsibilities:
 * - Collect filters (categories/tagsAny/tagsAll/types)
 * - Collect count (default 20)
 * - Collect seed mode (auto vs manual) and seed value
 * - Persist a Practice Set markdown file under QuestionBank/PracticeSets/
 *
 * The caller can optionally open the newly created file.
 */

export type CreatePracticeSetModalParams = {
  app: App;

  /** i18n helper */
  i18n: I18n;

  /** Question bank root folder name, e.g. "QuestionBank" */
  questionBankRoot: string;

  /** Current question index, used only for showing a candidate count preview. */
  index: QuestionIndexFile;

  /** Initial filters to prefill (often from lastReviewFilters). */
  initialFilters?: Partial<ReviewFilters>;

  /** Default count displayed in UI; your desired default is 20. */
  defaultCount?: number;

  /** Called when the practice set is saved successfully. */
  onCreated?: (result: {
    filePath: string;
    spec: PracticeSetSpec;
  }) => void | Promise<void>;
};

type SeedMode = "auto" | "manual";

export class CreatePracticeSetModal extends Modal {
  private readonly questionBankRoot: string;
  private readonly index: QuestionIndexFile;
  private readonly onCreated?: (result: {
    filePath: string;
    spec: PracticeSetSpec;
  }) => void | Promise<void>;
  private readonly i18n: I18n;

  private name: string = "";
  private count: number = 20;

  private seedMode: SeedMode = "auto";
  private seedManualText: string = "";
  private seedResolved: number = 0;

  private categoriesText: string = "";
  private tagsAnyText: string = "";
  private tagsAllText: string = "";
  private typesText: string = "mcq";
  private dueOnly: boolean = false; // practice sets default to false
  private sort: "random" | "dueAtAsc" = "random";

  // UI elements for preview
  private previewEl: HTMLElement | null = null;

  private availableCategories: string[] = [];
  private availableTags: string[] = [];

  constructor(params: CreatePracticeSetModalParams) {
    super(params.app);
    this.questionBankRoot = params.questionBankRoot;
    this.index = params.index;
    this.onCreated = params.onCreated;
    this.i18n = params.i18n;

    // Extract available metadata from index
    const catSet = new Set<string>();
    const tagSet = new Set<string>();
    Object.values(this.index.questions || {}).forEach((q) => {
      if (q.category?.trim()) catSet.add(q.category.trim());
      (q.tags || []).forEach((t) => {
        if (t?.trim()) tagSet.add(t.trim().toLowerCase());
      });
    });
    this.availableCategories = Array.from(catSet).sort();
    this.availableTags = Array.from(tagSet).sort();

    const defaultCount =
      typeof params.defaultCount === "number" && params.defaultCount > 0
        ? Math.trunc(params.defaultCount)
        : 20;
    this.count = defaultCount;

    // Prefill from initialFilters if provided
    const init = params.initialFilters ?? {};
    this.categoriesText = (init.categories ?? []).join(", ");
    this.tagsAnyText = (init.tagsAny ?? []).join(", ");
    this.tagsAllText = (init.tagsAll ?? []).join(", ");
    this.typesText = (init.types ?? ["mcq"]).join(", ");
    this.dueOnly = false; // practice sets should default to false regardless of SRS last state
    this.sort =
      init.sort === "dueAtAsc" || init.sort === "random" ? init.sort : "random";

    this.setTitle(this.i18n.t("practice_set.modal.title"));
    this.modalEl.addClass("qgr-modal");
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();

    contentEl.createEl("div", {
      cls: "qgr-muted",
      text: this.i18n.t("practice_set.modal.hint"),
    });

    // Name
    new Setting(contentEl)
      .setName(this.i18n.t("practice_set.modal.name.name"))
      .setDesc(this.i18n.t("practice_set.modal.name.desc"))
      .addText((t) =>
        t
          .setPlaceholder(this.i18n.t("practice_set.modal.name.placeholder"))
          .setValue(this.name)
          .onChange((v) => {
            this.name = v;
          }),
      );

    // Count
    new Setting(contentEl)
      .setName(this.i18n.t("practice_set.modal.count.name"))
      .setDesc(this.i18n.t("practice_set.modal.count.desc"))
      .addText((t) =>
        t
          .setPlaceholder("20")
          .setValue(String(this.count))
          .onChange((v) => {
            const n = Number(v);
            if (Number.isFinite(n) && n > 0) {
              this.count = Math.trunc(n);
              this.refreshPreview();
            }
          }),
      );

    // Seed mode
    new Setting(contentEl)
      .setName(this.i18n.t("practice_set.modal.seed.name"))
      .setDesc(this.i18n.t("practice_set.modal.seed.desc"))
      .addDropdown((d) => {
        d.addOption("auto", this.i18n.t("practice_set.modal.seed.auto"));
        d.addOption("manual", this.i18n.t("practice_set.modal.seed.manual"));
        d.setValue(this.seedMode);
        d.onChange((v) => {
          if (v !== "auto" && v !== "manual") return;
          this.seedMode = v;
          this.refreshPreview();
          this.display(); // re-render to show/hide manual seed input
        });
      });

    if (this.seedMode === "manual") {
      new Setting(contentEl)
        .setName(this.i18n.t("practice_set.modal.seed_manual.name"))
        .setDesc(this.i18n.t("practice_set.modal.seed_manual.desc"))
        .addText((t) =>
          t
            .setPlaceholder("123456")
            .setValue(this.seedManualText)
            .onChange((v) => {
              this.seedManualText = v;
              this.refreshPreview();
            }),
        );
    }

    contentEl.createEl("h4", {
      text: this.i18n.t("practice_set.modal.filters.title"),
    });

    // categories
    const catSetting = new Setting(contentEl)
      .setName(this.i18n.t("practice_set.modal.categories.name"))
      .setDesc(this.i18n.t("practice_set.modal.categories.desc"))
      .addText((t) =>
        t.setValue(this.categoriesText).onChange((v) => {
          this.categoriesText = v;
          this.refreshPreview();
        }),
      );

    if (this.availableCategories.length > 0) {
      catSetting.addDropdown((d) => {
        d.addOption("", this.i18n.t("practice_set.modal.select_placeholder") || "Select...");
        this.availableCategories.forEach((c) => d.addOption(c, c));
        d.onChange((v) => {
          if (!v) return;
          const current = this.categoriesText.split(",").map(x => x.trim()).filter(Boolean);
          if (!current.includes(v)) {
            current.push(v);
            this.categoriesText = current.join(", ");
            this.display(); // Refresh UI to show updated text
          }
        });
      });
    }

    // tagsAny
    const tagsAnySetting = new Setting(contentEl)
      .setName(this.i18n.t("practice_set.modal.tags_any.name"))
      .setDesc(this.i18n.t("practice_set.modal.tags_any.desc"))
      .addText((t) =>
        t.setValue(this.tagsAnyText).onChange((v) => {
          this.tagsAnyText = v;
          this.refreshPreview();
        }),
      );

    if (this.availableTags.length > 0) {
      tagsAnySetting.addDropdown((d) => {
        d.addOption("", this.i18n.t("practice_set.modal.select_placeholder") || "Select...");
        this.availableTags.forEach((t) => d.addOption(t, t));
        d.onChange((v) => {
          if (!v) return;
          const current = this.tagsAnyText.split(",").map(x => x.trim()).filter(Boolean);
          if (!current.includes(v)) {
            current.push(v);
            this.tagsAnyText = current.join(", ");
            this.display();
          }
        });
      });
    }

    // tagsAll
    const tagsAllSetting = new Setting(contentEl)
      .setName(this.i18n.t("practice_set.modal.tags_all.name"))
      .setDesc(this.i18n.t("practice_set.modal.tags_all.desc"))
      .addText((t) =>
        t.setValue(this.tagsAllText).onChange((v) => {
          this.tagsAllText = v;
          this.refreshPreview();
        }),
      );

    if (this.availableTags.length > 0) {
      tagsAllSetting.addDropdown((d) => {
        d.addOption("", this.i18n.t("practice_set.modal.select_placeholder") || "Select...");
        this.availableTags.forEach((t) => d.addOption(t, t));
        d.onChange((v) => {
          if (!v) return;
          const current = this.tagsAllText.split(",").map(x => x.trim()).filter(Boolean);
          if (!current.includes(v)) {
            current.push(v);
            this.tagsAllText = current.join(", ");
            this.display();
          }
        });
      });
    }

    // types
    new Setting(contentEl)
      .setName(this.i18n.t("practice_set.modal.types.name"))
      .setDesc(this.i18n.t("practice_set.modal.types.desc"))
      .addText((t) =>
        t.setValue(this.typesText).onChange((v) => {
          this.typesText = v;
          this.refreshPreview();
        }),
      );

    // dueOnly (optional)
    new Setting(contentEl)
      .setName(this.i18n.t("practice_set.modal.due_only.name"))
      .setDesc(this.i18n.t("practice_set.modal.due_only.desc"))
      .addToggle((tg) =>
        tg.setValue(this.dueOnly).onChange((v) => {
          this.dueOnly = v;
          this.refreshPreview();
        }),
      );

    // sort hint (practice sets typically random)
    new Setting(contentEl)
      .setName(this.i18n.t("practice_set.modal.sort_hint.name"))
      .setDesc(this.i18n.t("practice_set.modal.sort_hint.desc"))
      .addDropdown((dd) => {
        dd.addOption(
          "random",
          this.i18n.t("practice_set.modal.sort_hint.random"),
        );
        dd.addOption(
          "dueAtAsc",
          this.i18n.t("practice_set.modal.sort_hint.dueAtAsc"),
        );
        dd.setValue(this.sort);
        dd.onChange((v) => {
          if (v !== "random" && v !== "dueAtAsc") return;
          this.sort = v;
          this.refreshPreview();
        });
      });

    // Preview
    this.previewEl = contentEl.createDiv({ cls: "qgr-row qgr-muted" });
    this.refreshPreview();

    // Actions
    const actions = contentEl.createDiv({ cls: "qgr-actions" });

    const createBtn = actions.createEl("button", {
      text: this.i18n.t("common.create"),
    });
    createBtn.addClass("mod-cta");
    createBtn.onclick = () => void this.onCreate();

    const cancelBtn = actions.createEl("button", {
      text: this.i18n.t("common.cancel"),
    });
    cancelBtn.onclick = () => this.close();
  }

  private refreshPreview(): void {
    if (!this.previewEl) return;

    const filters = this.buildFiltersFromUi();
    const candidateCount = estimateCandidateCount(this.index, filters);

    const seed = this.resolveSeed();
    const count = Math.max(1, Math.trunc(this.count || 20));

    const previewText =
      this.i18n.tOptional("practice_set.modal.preview", {
        candidates: String(candidateCount),
        count: String(count),
        seed: String(seed),
        dueOnly: String(filters.dueOnly),
        sort: String(filters.sort ?? "random"),
      }) ??
      `Candidates: ~${candidateCount} · Requested: ${count} · Seed: ${seed} · dueOnly=${filters.dueOnly} · sort=${filters.sort ?? "random"}`;
    this.previewEl.setText(previewText);
  }

  /** For now, re-rendering is done by display(); this exists to keep refresh calls readable. */
  private display(): void {
    // In Obsidian Modal, you can re-render by clearing and calling onOpen body logic.
    // We'll simply call onOpen by closing and reopening? That is heavy.
    // Instead, we just rebuild the content.
    const { contentEl } = this;
    contentEl.empty();
    this.onOpen();
  }

  private resolveSeed(): number {
    if (this.seedMode === "manual") {
      const n = Number(this.seedManualText.trim());
      if (Number.isFinite(n)) {
        this.seedResolved = Math.trunc(n);
        return this.seedResolved;
      }
      // fallback to timestamp if invalid
    }
    this.seedResolved = Math.trunc(Date.now());
    return this.seedResolved;
  }

  private buildFiltersFromUi(): ReviewFilters {
    const categories = splitComma(this.categoriesText);
    const tagsAny = normalizeTags(splitComma(this.tagsAnyText));
    const tagsAll = normalizeTags(splitComma(this.tagsAllText));
    const typesRaw = splitComma(this.typesText).map((t) => t.toLowerCase());
    const allowed = new Set(["mcq", "cloze", "qa", "tf"]);
    const types = typesRaw.filter((t) => allowed.has(t)) as any;

    const filters: ReviewFilters = {
      categories,
      tagsAny,
      tagsAll,
      types,
      dueOnly: this.dueOnly,
      limit: 0, // not used for practice set; count is stored separately
      sort: this.sort,
    } as any;

    return filters;
  }

  private async onCreate(): Promise<void> {
    const count = Math.max(1, Math.trunc(this.count || 20));

    const seed = this.resolveSeed();

    const name = (this.name ?? "").trim();
    const finalName =
      name ||
      `Practice Set ${new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-")}`;

    const filters = this.buildFiltersFromUi();

    const spec: PracticeSetSpec = {
      version: 1,
      id: `ps_${seed}_${Math.floor(Math.random() * 1e9)}`,
      name: finalName,
      createdAt: Date.now(),
      questionBankRoot: this.questionBankRoot,
      filters,
      count,
      seed,
      note: undefined,
    };

    try {
      const writer = new PracticeSetWriter(this.app);
      const result = await writer.writePracticeSet(spec, {
        overwriteIfExists: false,
      });

      new Notice(
        this.i18n.t("notice.practice_set.saved", { path: result.filePath }),
      );

      this.close();
      await this.onCreated?.({ filePath: result.filePath, spec });
    } catch (e) {
      new Notice(`Failed to create practice set: ${String(e)}`);
    }
  }
}

/** Estimate candidate count from index only (does not respect due dates). */
function estimateCandidateCount(
  index: QuestionIndexFile,
  filters: ReviewFilters,
): number {
  const all = Object.values(index.questions ?? {});
  let n = 0;

  const categories = new Set(
    (filters.categories ?? []).map((c) => c.trim()).filter(Boolean),
  );
  const tagsAny = new Set(normalizeTags(filters.tagsAny ?? []));
  const tagsAll = new Set(normalizeTags(filters.tagsAll ?? []));
  const types = new Set(
    (filters.types ?? [])
      .map((t) => (t ?? "").toString().trim())
      .filter(Boolean),
  );

  for (const info of all) {
    if (!info) continue;

    if (categories.size > 0 && !categories.has((info.category ?? "").trim()))
      continue;

    if (types.size > 0 && !types.has(info.type)) continue;

    const tagSet = new Set(
      (info.tags ?? [])
        .map((t) => (t ?? "").toString().trim().toLowerCase())
        .filter(Boolean),
    );

    if (tagsAll.size > 0) {
      let ok = true;
      for (const t of tagsAll) {
        if (!tagSet.has(t)) {
          ok = false;
          break;
        }
      }
      if (!ok) continue;
    }

    if (tagsAny.size > 0) {
      let ok = false;
      for (const t of tagsAny) {
        if (tagSet.has(t)) {
          ok = true;
          break;
        }
      }
      if (!ok) continue;
    }

    n++;
  }

  return n;
}

function splitComma(s: string): string[] {
  return (s ?? "")
    .split(",")
    .map((x) => x.trim())
    .filter((x) => x.length > 0);
}
