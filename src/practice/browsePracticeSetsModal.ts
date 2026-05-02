import { App, Modal, Notice, TFile, normalizePath } from "obsidian";
import type { QuestionGeneratorPlugin } from "../main";
import type { I18n, TranslateParams } from "../i18n/i18n";
import { tryParsePracticeSetSpecFromMarkdown } from "./practiceSetWriter";
import type { PracticeSetSpec } from "./practiceSetWriter";
import { loadIndex } from "../index/indexStore";
import { buildPracticeSet } from "./practiceSetBuilder";

const PLUGIN_ID = "obsidian-question-generator";

interface ListedPracticeSet {
  filePath: string;
  spec: PracticeSetSpec;
}

export class BrowsePracticeSetsModal extends Modal {
  private plugin: QuestionGeneratorPlugin;
  private i18n: I18n;
  private sets: ListedPracticeSet[] = [];

  constructor(
    app: App,
    params: { plugin: QuestionGeneratorPlugin; i18n: I18n },
  ) {
    super(app);
    this.plugin = params.plugin;
    this.i18n = params.i18n;
  }

  private t(key: string, vars?: TranslateParams): string {
    return this.i18n.t(key, vars);
  }

  async onOpen(): Promise<void> {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("qgr-modal");
    contentEl.createEl("h2", { text: this.t("practice_set.browse.title") });

    contentEl.createEl("p", {
      cls: "qgr-muted",
      text: this.t("sidebar.loading_index"),
    });

    await this.scanPracticeSets();

    contentEl.empty();
    contentEl.createEl("h2", { text: this.t("practice_set.browse.title") });

    if (this.sets.length === 0) {
      contentEl.createEl("p", {
        cls: "qgr-muted",
        text: this.t("practice_set.browse.empty"),
      });
      this.addCloseButton(contentEl);
      return;
    }

    for (const ps of this.sets) {
      const row = contentEl.createDiv({ cls: "qgr-row" });
      row.style.cursor = "pointer";
      row.style.padding = "8px 0";
      row.style.borderBottom = "1px solid var(--background-modifier-border)";

      row.createEl("strong", { text: ps.spec.name || ps.spec.id });
      row.createEl("div", {
        cls: "qgr-muted",
        text: this.t("practice_set.browse.meta", {
          count: String(ps.spec.count),
          seed: String(ps.spec.seed),
          date: new Date(ps.spec.createdAt).toLocaleDateString(),
        }),
      });
      if (ps.spec.filters.categories?.length) {
        row.createEl("div", {
          cls: "qgr-muted",
          text: this.t("practice_set.browse.categories", {
            cats: ps.spec.filters.categories.join(", "),
          }),
        });
      }

      row.onclick = async () => {
        await this.startPracticeSet(ps);
      };
    }

    this.addCloseButton(contentEl);
  }

  private addCloseButton(container: HTMLElement): void {
    const btn = container.createEl("button", {
      text: this.t("common.close"),
    });
    btn.addClass("mod-cta");
    btn.onclick = () => this.close();
  }

  private async scanPracticeSets(): Promise<void> {
    const folderPath = normalizePath(
      `${this.plugin.settings.questionBankRoot}/PracticeSets`,
    );
    const folderExists = await this.app.vault.adapter.exists(folderPath);
    if (!folderExists) return;

    const files = await this.app.vault.adapter.list(folderPath);
    const mdFiles = (files.files ?? []).filter((f) => f.endsWith(".md"));

    for (const fp of mdFiles) {
      try {
        const af = this.app.vault.getAbstractFileByPath(fp);
        if (!(af instanceof TFile)) continue;
        const content = await this.app.vault.cachedRead(af);
        const spec = tryParsePracticeSetSpecFromMarkdown(content);
        if (spec) {
          this.sets.push({ filePath: fp, spec });
        }
      } catch (e) {
        console.warn(`[qgr] Could not parse practice set: ${fp}`, String(e));
      }
    }

    // Sort by createdAt descending (newest first)
    this.sets.sort((a, b) => b.spec.createdAt - a.spec.createdAt);
  }

  private async startPracticeSet(ps: ListedPracticeSet): Promise<void> {
    this.close();
    const index = await loadIndex(this.app, PLUGIN_ID);
    const reviewState = await this.plugin.reviewStateStore.getAll();

    const build = buildPracticeSet({
      index,
      reviewState,
      filters: ps.spec.filters,
      count: ps.spec.count,
      seed: ps.spec.seed,
      options: { treatMissingStateAsDue: true },
    });

    if (build.pickedIds.length === 0) {
      new Notice(this.t("notice.practice_set_no_questions"));
      return;
    }

    if (build.stats.truncatedBecauseNotEnoughCandidates) {
      new Notice(
        this.t("notice.practice_set_truncated", {
          requested: String(build.requestedCount),
          actual: String(build.pickedIds.length),
        }),
      );
    }

    const queueIds = [...build.pickedIds];
    this.shuffleInPlace(queueIds);

    const { ReviewSessionModal } = await import("../review/reviewModals");
    new ReviewSessionModal(this.app, {
      index,
      queueIds,
      thresholds: this.plugin.settings.review.suggestThresholds,
      reviewStateStore: this.plugin.reviewStateStore,
      i18n: this.i18n,
    }).open();
  }

  private shuffleInPlace<T>(arr: T[]): void {
    for (let i = arr.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      const tmp = arr[i];
      arr[i] = arr[j];
      arr[j] = tmp;
    }
  }
}
