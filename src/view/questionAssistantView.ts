import { ItemView, TFile, WorkspaceLeaf } from "obsidian";
import type { QuestionGeneratorPlugin } from "../main";
import { loadIndex } from "../index/indexStore";
import { GenerateOptionsModal } from "./generateOptionsModal";

export const QUESTION_ASSISTANT_VIEW_TYPE = "qgr-question-assistant-view";

const PLUGIN_ID = "obsidian-question-generator";

export class QuestionAssistantView extends ItemView {
  private plugin: QuestionGeneratorPlugin;

  constructor(leaf: WorkspaceLeaf, plugin: QuestionGeneratorPlugin) {
    super(leaf);
    this.plugin = plugin;
  }

  getViewType(): string {
    return QUESTION_ASSISTANT_VIEW_TYPE;
  }

  getDisplayText(): string {
    return this.plugin.i18n.t("sidebar.title");
  }

  getIcon(): string {
    return "library";
  }

  async onOpen(): Promise<void> {
    await this.refresh();
  }

  async onClose(): Promise<void> {
    this.contentEl.empty();
  }

  async refresh(): Promise<void> {
    const tFn = this.plugin.i18n.t.bind(this.plugin.i18n);
    const { contentEl } = this;
    const activeFile = this.plugin.getBestCurrentNoteFile();

    contentEl.empty();
    contentEl.addClass("qgr-modal");

    contentEl.createEl("h3", { text: tFn("sidebar.title") });

    // ── Provider Quick-Switch ────────────────────────────────────
    this.renderProviderSwitcher(contentEl);

    // ── Current Note Section ────────────────────────────────────
    const currentSection = contentEl.createDiv({ cls: "qgr-row" });
    currentSection.createEl("h4", {
      text: tFn("sidebar.section.current_note"),
    });
    currentSection.createEl("div", {
      cls: "qgr-muted",
      text: activeFile
        ? tFn("sidebar.current_note_value", { path: activeFile.path })
        : tFn("sidebar.current_note_none"),
    });

    const currentActions = currentSection.createDiv({ cls: "qgr-actions" });

    const generateBtn = currentActions.createEl("button", {
      text: tFn("sidebar.action.generate_questions"),
    });
    generateBtn.addClass("mod-cta");
    generateBtn.onclick = () => {
      new GenerateOptionsModal(this.plugin.app, this.plugin, async (options) => {
        await this.plugin.generateFromCurrentNoteAi(options);
        await this.refresh();
      }).open();
    };

    const openBankBtn = currentActions.createEl("button", {
      text: tFn("sidebar.action.open_current_bank"),
    });
    openBankBtn.onclick = async () => {
      await this.plugin.openCurrentNoteBank();
    };

    // ── Question Bank Section ───────────────────────────────────
    const bankSection = contentEl.createDiv({ cls: "qgr-row" });
    bankSection.createEl("h4", { text: tFn("sidebar.section.bank") });
    bankSection.createEl("div", {
      cls: "qgr-muted",
      text: tFn("sidebar.section.bank_desc"),
    });

    // Index stats (async, non-blocking)
    const statsEl = bankSection.createDiv({ cls: "qgr-muted qgr-stats" });
    statsEl.setText(tFn("sidebar.loading_index"));
    this.loadIndexStats(statsEl).catch(() => statsEl.setText(""));

    const bankActions = bankSection.createDiv({ cls: "qgr-actions" });

    const rebuildBtn = bankActions.createEl("button", {
      text: tFn("sidebar.action.rebuild_index"),
    });
    rebuildBtn.onclick = async () => {
      await this.plugin.rebuildIndex();
      await this.refresh();
    };

    // ── Practice Section ────────────────────────────────────────
    const practiceSection = contentEl.createDiv({ cls: "qgr-row" });
    practiceSection.createEl("h4", { text: tFn("sidebar.section.practice") });
    practiceSection.createEl("div", {
      cls: "qgr-muted",
      text: tFn("sidebar.section.practice_desc"),
    });

    const practiceActions = practiceSection.createDiv({ cls: "qgr-actions" });

    const createPracticeBtn = practiceActions.createEl("button", {
      text: tFn("sidebar.action.create_practice_set"),
    });
    createPracticeBtn.onclick = async () => {
      await this.plugin.createPracticeSet();
    };

    const startPracticeBtn = practiceActions.createEl("button", {
      text: tFn("sidebar.action.start_practice_set"),
    });
    startPracticeBtn.onclick = async () => {
      await this.plugin.startPracticeSetFromCurrentFile();
    };

    const browsePracticeBtn = practiceActions.createEl("button", {
      text: tFn("sidebar.action.browse_practice_sets"),
    });
    browsePracticeBtn.onclick = async () => {
      const { BrowsePracticeSetsModal } = await import("../practice/browsePracticeSetsModal");
      new BrowsePracticeSetsModal(this.plugin.app, {
        plugin: this.plugin,
        i18n: this.plugin.i18n,
      }).open();
    };

    const quickPracticeBtn = practiceActions.createEl("button", {
      text: tFn("sidebar.action.quick_random_practice"),
    });
    quickPracticeBtn.onclick = async () => {
      await this.plugin.startQuickRandomPractice();
    };

    // ── Status Section ──────────────────────────────────────────
    const quickInfo = contentEl.createDiv({ cls: "qgr-row" });
    quickInfo.createEl("h4", { text: tFn("sidebar.section.status") });
    quickInfo.createEl("div", {
      cls: "qgr-muted",
      text: tFn("sidebar.status_locale", {
        locale: this.plugin.settings.ui.locale,
      }),
    });
    quickInfo.createEl("div", {
      cls: "qgr-muted",
      text: tFn("sidebar.status_bank_root", {
        root: this.plugin.settings.questionBankRoot,
      }),
    });

    // ── SRS / Review Status Section ────────────────────────────
    const reviewStatusSection = contentEl.createDiv({ cls: "qgr-row" });
    reviewStatusSection.createEl("h4", { text: tFn("sidebar.section.review_status") });

    const reviewStatusEl = reviewStatusSection.createDiv({ cls: "qgr-muted" });
    reviewStatusEl.setText(tFn("sidebar.loading_index"));
    this.loadSrsStats(reviewStatusEl, activeFile).catch(() => reviewStatusEl.setText(""));
  }

  // ── Provider quick-switch row ────────────────────────────────

  private renderProviderSwitcher(container: HTMLElement): void {
    const { profiles, activeProfileId } = this.plugin.settings.providers;
    if (profiles.length === 0) return;

    const row = container.createDiv({ cls: "qgr-provider-row" });
    row.createEl("span", { text: "🤖 ", cls: "qgr-provider-icon" });

    if (profiles.length === 1) {
      // Only one profile — just show its name
      const activeProfile = profiles[0];
      row.createEl("span", {
        text: activeProfile.name,
        cls: "qgr-provider-name",
      });
    } else {
      // Multiple profiles — show a dropdown to switch
      const select = row.createEl("select", { cls: "qgr-provider-select" }) as HTMLSelectElement;
      for (const p of profiles) {
        const opt = select.createEl("option", { text: p.name }) as HTMLOptionElement;
        opt.value = p.id;
        if (p.id === activeProfileId) opt.selected = true;
      }

      select.onchange = async () => {
        await this.plugin.setActiveProfile(select.value);
        // Update the label without full re-render
        row.querySelector(".qgr-provider-model")?.remove();
        const chosen = profiles.find((p) => p.id === select.value);
        if (chosen) {
          row.createEl("span", {
            text: `· ${chosen.model}`,
            cls: "qgr-provider-model qgr-muted",
          });
        }
      };

      // Show current model
      const current = profiles.find((p) => p.id === activeProfileId);
      if (current) {
        row.createEl("span", {
          text: `· ${current.model}`,
          cls: "qgr-provider-model qgr-muted",
        });
      }
    }
  }

  // ── Index stats ──────────────────────────────────────────────

  private async loadIndexStats(el: HTMLElement): Promise<void> {
    const tFn = this.plugin.i18n.t.bind(this.plugin.i18n);
    try {
      const index = await loadIndex(this.app, PLUGIN_ID);
      const total = Object.keys(index.questions ?? {}).length;

      const counts: Record<string, number> = {};
      for (const q of Object.values(index.questions ?? {})) {
        counts[q.type] = (counts[q.type] ?? 0) + 1;
      }
      const breakdown = Object.entries(counts)
        .map(([t, n]) => `${t}: ${n}`)
        .join(", ");

      if (total === 0) {
        el.setText(tFn("sidebar.index_stats_empty"));
      } else {
        el.setText(tFn("sidebar.index_stats", { total, breakdown }));
      }
    } catch {
      el.setText(tFn("sidebar.index_stats_error"));
    }
  }

  // ── SRS / Review Status ─────────────────────────────────────

  private async loadSrsStats(el: HTMLElement, activeFile: TFile | null): Promise<void> {
    const tFn = this.plugin.i18n.t.bind(this.plugin.i18n);

    if (!activeFile) {
      el.setText(tFn("sidebar.srs_stats.no_file"));
      return;
    }

    const index = await loadIndex(this.app, PLUGIN_ID);

    const myQuestions = Object.values(index.questions ?? {}).filter(
      (q) => q.sourceFilePath === activeFile.path,
    );

    if (myQuestions.length === 0) {
      el.setText(tFn("sidebar.srs_stats.no_questions"));
      return;
    }

    const now = Date.now();
    let dueNow = 0;
    let overdue = 0;
    const total = myQuestions.length;
    let neverReviewed = 0;
    let totalInterval = 0;
    let totalEase = 0;
    let stateCount = 0;

    for (const q of myQuestions) {
      const st = await this.plugin.reviewStateStore.get(q.id);
      if (!st) {
        neverReviewed++;
        dueNow++; // never reviewed = due immediately
        continue;
      }
      if (st.dueAt <= now) dueNow++;
      if (st.lastReviewedAt && st.dueAt < now) overdue++;
      if (st.intervalDays > 0) {
        totalInterval += st.intervalDays;
        stateCount++;
      }
      totalEase += st.ease;
      stateCount++;
    }

    const avgInterval = stateCount > 0 ? (totalInterval / stateCount).toFixed(1) : "N/A";
    const avgEase = stateCount > 0 ? (totalEase / stateCount).toFixed(2) : "N/A";

    el.createEl("div", {
      text: tFn("sidebar.srs_stats.total", { count: String(total) }),
    });
    el.createEl("div", {
      text: tFn("sidebar.srs_stats.due_now", { count: String(dueNow) }),
    });
    if (overdue > 0) {
      el.createEl("div", {
        text: tFn("sidebar.srs_stats.overdue", { count: String(overdue) }),
      });
    }
    el.createEl("div", {
      text: tFn("sidebar.srs_stats.avg_interval", { days: avgInterval }),
    });
    el.createEl("div", {
      text: tFn("sidebar.srs_stats.avg_ease", { ease: avgEase }),
    });
    if (neverReviewed > 0) {
      el.createEl("div", {
        text: tFn("sidebar.srs_stats.never_reviewed", { count: String(neverReviewed) }),
      });
    }
  }
}
