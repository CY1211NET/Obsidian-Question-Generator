import { App, Modal, Setting, TFile, normalizePath, Notice } from "obsidian";
import type { I18n } from "../i18n/i18n";
import type {
  IndexedQuestionInfo,
  McqQuestion,
  Question,
  QuestionIndexFile,
  ReviewFilters,
  ReviewRating,
} from "../types/models";
import type { PluginSettings } from "../types/settings";
import { extractQuestionObjects } from "../bank/questionBlockParser";
import { normalizeAndValidateQuestion } from "../index/indexBuilder";
import { scoreAndSuggestMcq } from "./scoring";
import { applySrsUpdate } from "./srs";
import type { ReviewStateStore } from "./reviewStateStore";

// ---------------------------------------------------------------------------
// ReviewFilterModal
// ---------------------------------------------------------------------------

export class ReviewFilterModal extends Modal {
  private readonly initial: ReviewFilters;
  private readonly onStart: (filters: ReviewFilters) => Promise<void>;
  private readonly i18n: I18n;

  private categoriesText = "";
  private tagsAnyText = "";
  private tagsAllText = "";
  private typesText = "mcq";
  private dueOnly = true;
  private limit = 30;
  private sort: "dueAtAsc" | "random" = "dueAtAsc";

  constructor(
    app: App,
    params: {
      i18n: I18n;
      initial: ReviewFilters;
      onStart: (filters: ReviewFilters) => Promise<void>;
    },
  ) {
    super(app);
    this.i18n = params.i18n;
    this.initial = params.initial;
    this.onStart = params.onStart;

    const init = this.initial ?? {};
    this.categoriesText = (init.categories ?? []).join(", ");
    this.tagsAnyText = (init.tagsAny ?? []).join(", ");
    this.tagsAllText = (init.tagsAll ?? []).join(", ");
    this.typesText = (init.types ?? ["mcq"]).join(", ");
    this.dueOnly = init.dueOnly ?? true;
    this.limit = init.limit ?? 30;
    this.sort = (init.sort ?? "dueAtAsc") as any;
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("qgr-modal");

    contentEl.createEl("h3", {
      text: this.i18n.t("modal.review_filters.title"),
    });
    contentEl.createEl("div", {
      text: this.i18n.t("modal.review_filters.description"),
      cls: "qgr-muted",
    });

    new Setting(contentEl)
      .setName(this.i18n.t("review.filters.categories.name"))
      .setDesc(this.i18n.t("review.filters.categories.desc"))
      .addText((t) =>
        t.setValue(this.categoriesText).onChange((v) => (this.categoriesText = v)),
      );

    new Setting(contentEl)
      .setName(this.i18n.t("review.filters.tags_any.name"))
      .setDesc(this.i18n.t("review.filters.tags_any.desc"))
      .addText((t) =>
        t.setValue(this.tagsAnyText).onChange((v) => (this.tagsAnyText = v)),
      );

    new Setting(contentEl)
      .setName(this.i18n.t("review.filters.tags_all.name"))
      .setDesc(this.i18n.t("review.filters.tags_all.desc"))
      .addText((t) =>
        t.setValue(this.tagsAllText).onChange((v) => (this.tagsAllText = v)),
      );

    new Setting(contentEl)
      .setName(this.i18n.t("review.filters.types.name"))
      .setDesc(this.i18n.t("review.filters.types.desc"))
      .addText((t) =>
        t.setValue(this.typesText).onChange((v) => (this.typesText = v)),
      );

    new Setting(contentEl)
      .setName(this.i18n.t("review.filters.due_only.name"))
      .setDesc(this.i18n.t("review.filters.due_only.desc"))
      .addToggle((tg) =>
        tg.setValue(this.dueOnly).onChange((v) => (this.dueOnly = v)),
      );

    new Setting(contentEl)
      .setName(this.i18n.t("review.filters.limit.name"))
      .setDesc(this.i18n.t("review.filters.limit.desc"))
      .addText((t) =>
        t.setValue(String(this.limit)).onChange((v) => {
          const n = Number(v);
          if (Number.isFinite(n) && n > 0) this.limit = Math.floor(n);
        }),
      );

    new Setting(contentEl)
      .setName(this.i18n.t("review.filters.sort.name"))
      .setDesc(this.i18n.t("review.filters.sort.desc"))
      .addDropdown((d) => {
        d.addOption("dueAtAsc", this.i18n.t("review.filters.sort.dueAtAsc"));
        d.addOption("random", this.i18n.t("review.filters.sort.random"));
        d.setValue(this.sort);
        d.onChange((v) => (this.sort = v as any));
      });

    const actions = contentEl.createDiv({ cls: "qgr-actions" });

    const startBtn = actions.createEl("button", {
      text: this.i18n.t("common.start"),
    });
    startBtn.addClass("mod-cta");
    startBtn.onclick = async () => {
      const filters: ReviewFilters = {
        categories: splitCommaList(this.categoriesText),
        tagsAny: splitCommaList(this.tagsAnyText),
        tagsAll: splitCommaList(this.tagsAllText),
        types: splitCommaList(this.typesText) as any,
        dueOnly: this.dueOnly,
        limit: this.limit,
        sort: this.sort,
      };
      this.close();
      await this.onStart(filters);
    };

    const cancelBtn = actions.createEl("button", {
      text: this.i18n.t("common.cancel"),
    });
    cancelBtn.onclick = () => this.close();
  }
}

// ---------------------------------------------------------------------------
// ReviewSessionModal — supports MCQ / Cloze / QA / TF
// ---------------------------------------------------------------------------

export class ReviewSessionModal extends Modal {
  private readonly index: QuestionIndexFile;
  private readonly queueIds: string[];
  private readonly thresholds: PluginSettings["review"]["suggestThresholds"];
  private readonly reviewStateStore: ReviewStateStore;
  private readonly i18n: I18n;

  private currentIdx = 0;
  private currentQuestion: Question | null = null;

  // per-question state
  private answered = false;
  private lastSuggested: ReviewRating | null = null;
  private chosenRating: ReviewRating | null = null;
  private lastScoreF1: number | null = null;

  // MCQ
  private selectedIdx = new Set<number>();

  // Cloze / QA / TF
  private textInputValue = "";
  private tfSelected: boolean | null = null;

  constructor(
    app: App,
    params: {
      index: QuestionIndexFile;
      queueIds: string[];
      thresholds: PluginSettings["review"]["suggestThresholds"];
      reviewStateStore: ReviewStateStore;
      i18n: I18n;
    },
  ) {
    super(app);
    this.index = params.index;
    this.queueIds = params.queueIds;
    this.thresholds = params.thresholds;
    this.reviewStateStore = params.reviewStateStore;
    this.i18n = params.i18n;
  }

  onOpen(): void {
    this.setTitle(this.i18n.t("review.session.title") || "Review");
    this.contentEl.empty();
    this.contentEl.addClass("qgr-modal");
    this.render();
    this.makeDraggable();
    this.makeNonModal();
  }

  onClose(): void {
    this.contentEl.empty();
  }

  private async render(): Promise<void> {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("qgr-modal");

    if (this.currentIdx >= this.queueIds.length) {
      this.renderComplete();
      return;
    }

    const qid = this.queueIds[this.currentIdx];
    const info = this.index.questions[qid];
    if (!info) {
      this.currentIdx++;
      await this.render();
      return;
    }

    const q = await this.loadQuestion(info);
    if (!q) {
      contentEl.createEl("div", {
        cls: "qgr-muted",
        text: this.i18n.t("review.failed_to_load_question_skipping", {
          id: qid,
          path: info.bankFilePath,
        }),
      });
      const skipBtn = contentEl.createEl("button", { text: this.i18n.t("common.skip") });
      skipBtn.onclick = async () => { this.currentIdx++; await this.render(); };
      return;
    }

    this.currentQuestion = q;

    // Progress + category pill
    contentEl.createEl("div", {
      text: `${this.currentIdx + 1} / ${this.queueIds.length}`,
      cls: "qgr-muted",
    });
    contentEl.createEl("div", { text: q.category, cls: "qgr-pill" });

    // Render by type
    switch (q.type) {
      case "mcq":   this.renderMcq(q as McqQuestion); break;
      case "cloze": this.renderCloze(q as any); break;
      case "qa":    this.renderQa(q as any); break;
      case "tf":    this.renderTf(q as any); break;
    }

    // Actions
    const actions = contentEl.createDiv({ cls: "qgr-actions" });

    if (!this.answered) {
      const submitBtn = actions.createEl("button", {
        text: this.i18n.t("common.submit"),
      });
      submitBtn.addClass("mod-cta");
      submitBtn.onclick = async () => this.onSubmitAnswer(q);

      const skipBtn = actions.createEl("button", { text: this.i18n.t("common.skip") });
      skipBtn.onclick = async () => { this.resetPerQuestionState(); this.currentIdx++; await this.render(); };
    } else {
      this.renderPostAnswer(actions, q);
    }
  }

  // ---- MCQ ----
  private renderMcq(q: McqQuestion): void {
    const { contentEl } = this;
    contentEl.createEl("div", { text: q.stem, cls: "qgr-question-stem" });

    const isMulti = q.correctChoiceIdx.length > 1;
    const choicesEl = contentEl.createDiv({ cls: "qgr-choices" });

    q.choices.forEach((choice, idx) => {
      const row = choicesEl.createDiv({ cls: "qgr-choice" });

      const input = row.createEl("input", {
        attr: { type: isMulti ? "checkbox" : "radio", name: "qgr-choice" },
      }) as HTMLInputElement;
      input.checked = this.selectedIdx.has(idx);
      input.disabled = this.answered;

      if (this.answered) {
        const isCorrect = q.correctChoiceIdx.includes(idx);
        const isSelected = this.selectedIdx.has(idx);
        if (isCorrect) row.addClass("qgr-correct");
        else if (isSelected) row.addClass("qgr-incorrect");
      }

      input.onchange = () => {
        if (this.answered) return;
        if (isMulti) {
          if (input.checked) this.selectedIdx.add(idx);
          else this.selectedIdx.delete(idx);
        } else {
          this.selectedIdx.clear();
          if (input.checked) this.selectedIdx.add(idx);
        }
      };

      row.createEl("span", { text: `${toChoiceLabel(idx)}) ${choice}` });
    });
  }

  // ---- Cloze ----
  private renderCloze(q: { text: string; answers: string[]; explanation?: string }): void {
    const { contentEl } = this;
    contentEl.createEl("div", {
      text: this.i18n.t("review.type_label.fill_blank"),
      cls: "qgr-question-type-label",
    });
    contentEl.createEl("div", { text: q.text, cls: "qgr-question-stem" });

    if (this.answered) {
      const answerRow = contentEl.createDiv({ cls: "qgr-answer-reveal" });
      answerRow.createEl("strong", { text: this.i18n.t("review.answer_reveal.label") });
      answerRow.createEl("span", { text: q.answers.join(" / ") });
      if (q.explanation) {
        contentEl.createEl("div", { text: q.explanation, cls: "qgr-explanation" });
      }
    } else {
      const input = contentEl.createEl("input", {
        attr: { type: "text", placeholder: this.i18n.t("review.cloze.placeholder") },
      }) as HTMLInputElement;
      input.value = this.textInputValue;
      input.oninput = () => (this.textInputValue = input.value);
      window.setTimeout(() => input.focus(), 0);
    }
  }

  // ---- QA ----
  private renderQa(q: { question: string; answers: string[]; explanation?: string }): void {
    const { contentEl } = this;
    contentEl.createEl("div", {
      text: this.i18n.t("review.type_label.question"),
      cls: "qgr-question-type-label",
    });
    contentEl.createEl("div", { text: q.question, cls: "qgr-question-stem" });

    if (this.answered) {
      const answerRow = contentEl.createDiv({ cls: "qgr-answer-reveal" });
      answerRow.createEl("strong", { text: this.i18n.t("review.answer_reveal.label") });
      answerRow.createEl("span", { text: q.answers.join(" / ") });
      if (q.explanation) {
        contentEl.createEl("div", { text: q.explanation, cls: "qgr-explanation" });
      }
    } else {
      const ta = contentEl.createEl("textarea", {
        attr: { placeholder: this.i18n.t("review.qa.placeholder") },
      }) as HTMLTextAreaElement;
      ta.value = this.textInputValue;
      ta.style.width = "100%";
      ta.style.minHeight = "80px";
      ta.oninput = () => (this.textInputValue = ta.value);
      window.setTimeout(() => ta.focus(), 0);
    }
  }

  // ---- TF ----
  private renderTf(q: { statement: string; answer: boolean; explanation?: string }): void {
    const { contentEl } = this;
    contentEl.createEl("div", {
      text: this.i18n.t("review.type_label.true_or_false"),
      cls: "qgr-question-type-label",
    });
    contentEl.createEl("div", { text: q.statement, cls: "qgr-question-stem" });

    if (!this.answered) {
      const btnRow = contentEl.createDiv({ cls: "qgr-tf-buttons" });
      for (const val of [true, false]) {
        const label = val
          ? this.i18n.t("review.tf.true")
          : this.i18n.t("review.tf.false");
        const btn = btnRow.createEl("button", { text: label });
        if (this.tfSelected === val) btn.addClass("mod-cta");
        btn.onclick = () => { this.tfSelected = val; this.render(); };
      }
    } else {
      const correct = q.answer;
      const userCorrect = this.tfSelected === correct;
      const answerLabel = correct
        ? this.i18n.t("review.tf.true")
        : this.i18n.t("review.tf.false");
      const label = contentEl.createDiv({
        cls: userCorrect ? "qgr-correct-label" : "qgr-incorrect-label",
      });
      label.setText(
        userCorrect
          ? this.i18n.t("review.tf.correct_label", { answer: answerLabel })
          : this.i18n.t("review.tf.incorrect_label", { answer: answerLabel }),
      );
      if (q.explanation) {
        contentEl.createEl("div", { text: q.explanation, cls: "qgr-explanation" });
      }
    }
  }

  // ---- Post-answer row ----
  private renderPostAnswer(actions: HTMLElement, q: Question): void {
    if (q.source?.filePath) {
      const sourceRow = this.contentEl.createDiv({ cls: "qgr-row qgr-source-link" });
      const label = this.i18n.tOptional("bank.source_label") || "Source";
      sourceRow.createEl("strong", { text: `${label}: ` });
      const link = sourceRow.createEl("a", { text: q.source.filePath, href: "#" });
      link.onclick = async (e) => {
        e.preventDefault();
        const file = this.app.vault.getAbstractFileByPath(q.source!.filePath!);
        if (file instanceof TFile) {
          await this.app.workspace.getLeaf(true).openFile(file);
        } else {
          new Notice(`Source file not found: ${q.source!.filePath}`);
        }
      };
    }

    const scoreLine = this.contentEl.createDiv({ cls: "qgr-row qgr-muted" });
    if (this.lastScoreF1 !== null) {
      scoreLine.setText(
        this.i18n.t("review.score_f1", { score: this.lastScoreF1.toFixed(2) }),
      );
    }

    const suggested = this.lastSuggested ?? "Good";
    this.contentEl.createDiv({
      cls: "qgr-row qgr-muted",
      text: this.i18n.t("review.suggested", { rating: suggested }),
    });

    const ratingRow = actions.createDiv({ cls: "qgr-rating-row" });
    for (const r of ["Again", "Hard", "Good", "Easy"] as const) {
      const b = ratingRow.createEl("button", { text: r });
      if (this.chosenRating === r) b.addClass("mod-cta");
      b.onclick = async () => { this.chosenRating = r; await this.render(); };
    }

    const nextBtn = actions.createEl("button", {
      text: this.i18n.t("review.next_with_rating", {
        rating: this.chosenRating ?? suggested,
      }),
    });
    nextBtn.addClass("mod-cta");
    nextBtn.onclick = async () => this.onNext();
  }

  // ---- Submit answer ----
  private async onSubmitAnswer(q: Question): Promise<void> {
    this.answered = true;

    if (q.type === "mcq") {
      const mcq = q as McqQuestion;
      const selected = Array.from(this.selectedIdx);
      const { score, suggested } = scoreAndSuggestMcq({
        question: mcq,
        selectedIdx: selected,
        thresholds: this.thresholds,
      });
      this.lastSuggested = suggested;
      this.chosenRating = suggested;
      this.lastScoreF1 = score.f1;
    } else if (q.type === "tf") {
      // TF: auto-score based on selection
      const correct = (q as any).answer === this.tfSelected;
      this.lastScoreF1 = correct ? 1 : 0;
      this.lastSuggested = correct ? "Good" : "Again";
      this.chosenRating = this.lastSuggested;
    } else {
      // Cloze / QA: self-assessed, default to Good
      this.lastScoreF1 = null;
      this.lastSuggested = "Good";
      this.chosenRating = "Good";
    }

    await this.render();
  }

  // ---- Next ----
  private async onNext(): Promise<void> {
    if (!this.currentQuestion) return;
    const q = this.currentQuestion;
    const rating = this.chosenRating ?? this.lastSuggested ?? "Good";
    const score = this.lastScoreF1 ?? 1;
    const now = Date.now();

    const prev = await this.reviewStateStore.getOrCreate(q.id, now);
    const { next } = applySrsUpdate({
      previous: prev,
      questionId: q.id,
      rating,
      score,
      nowMs: now,
    });
    await this.reviewStateStore.upsert(next);

    this.resetPerQuestionState();
    this.currentIdx++;
    await this.render();
  }

  private renderComplete(): void {
    const { contentEl } = this;
    contentEl.createEl("h3", {
      text: this.i18n.t("review.session.complete_title"),
    });
    contentEl.createEl("div", {
      text: this.i18n.t("review.session.complete_body", {
        count: String(this.queueIds.length),
      }),
    });
    const btn = contentEl.createEl("button", { text: this.i18n.t("common.close") });
    btn.addClass("mod-cta");
    btn.onclick = () => this.close();
  }

  private resetPerQuestionState(): void {
    this.selectedIdx.clear();
    this.answered = false;
    this.lastSuggested = null;
    this.chosenRating = null;
    this.lastScoreF1 = null;
    this.currentQuestion = null;
    this.textInputValue = "";
    this.tfSelected = null;
  }

  private async loadQuestion(info: IndexedQuestionInfo): Promise<Question | null> {
    const af = this.app.vault.getAbstractFileByPath(
      normalizePath(info.bankFilePath),
    );
    if (!(af instanceof TFile)) return null;
    const content = await this.app.vault.cachedRead(af);
    const blocks = extractQuestionObjects(content);
    const raw = blocks.find(
      (b) => typeof b.id === "string" && b.id === info.id,
    );
    if (!raw) return null;
    const q = normalizeAndValidateQuestion(raw, info.bankFilePath);
    if (q && q.type === "mcq") {
      const mcq = q as McqQuestion;
      const choicesWithCorrect = mcq.choices.map((choice, idx) => ({
        choice,
        isCorrect: mcq.correctChoiceIdx.includes(idx),
      }));
      for (let i = choicesWithCorrect.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        const tmp = choicesWithCorrect[i];
        choicesWithCorrect[i] = choicesWithCorrect[j];
        choicesWithCorrect[j] = tmp;
      }
      mcq.choices = choicesWithCorrect.map((c) => c.choice);
      mcq.correctChoiceIdx = choicesWithCorrect
        .map((c, idx) => (c.isCorrect ? idx : -1))
        .filter((idx) => idx !== -1);
    }
    return q;
  }

  private makeDraggable(): void {
    const modalEl = this.modalEl;
    modalEl.style.position = "absolute";
    
    // Add a visual hint that it's draggable
    modalEl.style.cursor = "default"; // Default to arrow
    
    let isDragging = false;
    let startX: number, startY: number;
    let initialLeft: number, initialTop: number;

    const onMouseDown = (e: MouseEvent) => {
      const target = e.target as HTMLElement;
      // Don't drag if clicking interactive elements
      if (["BUTTON", "INPUT", "TEXTAREA", "SELECT", "A"].includes(target.tagName) || target.closest(".qgr-choices")) return;

      isDragging = true;
      startX = e.clientX;
      startY = e.clientY;
      
      const rect = modalEl.getBoundingClientRect();
      initialLeft = rect.left;
      initialTop = rect.top;

      modalEl.style.margin = "0";
      modalEl.style.left = `${initialLeft}px`;
      modalEl.style.top = `${initialTop}px`;
      modalEl.style.right = "auto";
      modalEl.style.bottom = "auto";

      document.addEventListener("mousemove", onMouseMove);
      document.addEventListener("mouseup", onMouseUp);
      
      // Change cursor while dragging
      document.body.style.cursor = "move";
    };

    const onMouseMove = (e: MouseEvent) => {
      if (!isDragging) return;
      const dx = e.clientX - startX;
      const dy = e.clientY - startY;
      modalEl.style.left = `${initialLeft + dx}px`;
      modalEl.style.top = `${initialTop + dy}px`;
    };

    const onMouseUp = () => {
      if (isDragging) {
        isDragging = false;
        document.removeEventListener("mousemove", onMouseMove);
        document.removeEventListener("mouseup", onMouseUp);
        document.body.style.cursor = "";
      }
    };

    modalEl.addEventListener("mousedown", onMouseDown);
  }

  private makeNonModal(): void {
    // Allow clicking through the background container
    this.containerEl.style.pointerEvents = "none";
    // Ensure the modal itself still receives clicks
    this.modalEl.style.pointerEvents = "auto";
    // Hide the darkened background overlay
    const bg = this.containerEl.querySelector(".modal-bg") as HTMLElement;
    if (bg) bg.style.display = "none";
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function splitCommaList(s: string): string[] {
  return (s ?? "")
    .split(",")
    .map((x) => x.trim())
    .filter((x) => x.length > 0);
}

function toChoiceLabel(idx: number): string {
  const alpha = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
  return idx >= 0 && idx < alpha.length ? alpha[idx] : String(idx + 1);
}
