import { App, Modal, Notice, Setting } from "obsidian";
import type { McqQuestion, Question, ReviewRating } from "../types/models";
import type { PluginSettings } from "../types/settings";
import type { ReviewStateStore } from "./reviewStateStore";
import { scoreAndSuggestMcq, sanitizeIdxList } from "./scoring";
import { applySrsUpdate } from "./srs";
import { t } from "../i18n/i18n";

/**
 * Review modal UI
 *
 * Goals:
 * - Show MCQ (single/multi)
 * - Allow user to answer (radio for single; checkbox for multi)
 * - On Submit: compute partial credit (F1), show correct/wrong highlights, show explanation/source
 * - Suggest a rating (Again/Hard/Good/Easy) and preselect it
 * - Next button defaults to suggested rating: "Next (Good)"
 * - Persist review-state on Next
 *
 * Notes:
 * - This modal is intentionally self-contained and avoids complex view state frameworks.
 * - It relies on canonical Questions already loaded into memory by the caller.
 */

export type ReviewItem = {
  question: Question;
};

export type ReviewSessionParams = {
  app: App;
  settings: PluginSettings;
  reviewStateStore: ReviewStateStore;

  /**
   * Queue of questions to review. The modal will iterate in order.
   * (Queue building / filtering happens elsewhere.)
   */
  items: ReviewItem[];

  /**
   * Optional callback invoked when the session ends (queue exhausted or user closes).
   */
  onDone?: (summary: ReviewSessionSummary) => void;
};

export type ReviewSessionSummary = {
  total: number;
  reviewed: number;
  skippedUnsupported: number;
};

type Phase = "answering" | "result";

export class ReviewModal extends Modal {
  private readonly settings: PluginSettings;
  private readonly reviewStateStore: ReviewStateStore;
  private readonly items: ReviewItem[];
  private readonly onDone?: (summary: ReviewSessionSummary) => void;

  private idx = 0;

  private phase: Phase = "answering";

  // current question state
  private selectedIdx: number[] = [];

  // result state
  private lastScore: {
    f1: number;
    tp: number;
    fp: number;
    fn: number;
  } | null = null;

  private suggestedRating: ReviewRating | null = null;
  private chosenRating: ReviewRating | null = null;

  // UI refs
  private headerEl!: HTMLElement;
  private bodyEl!: HTMLElement;
  private footerEl!: HTMLElement;

  private submitBtn: HTMLButtonElement | null = null;
  private nextBtn: HTMLButtonElement | null = null;

  constructor(params: ReviewSessionParams) {
    super(params.app);
    this.settings = params.settings;
    this.reviewStateStore = params.reviewStateStore;
    this.items = params.items;
    this.onDone = params.onDone;

    this.modalEl.addClass("qgr-modal");
    this.setTitle(t("review.session.title"));
  }

  onOpen(): void {
    const { contentEl } = this;

    contentEl.empty();

    this.headerEl = contentEl.createDiv({ cls: "qgr-row" });
    this.bodyEl = contentEl.createDiv({ cls: "qgr-row" });
    this.footerEl = contentEl.createDiv({ cls: "qgr-row" });

    if (!this.items.length) {
      this.headerEl.createEl("div", {
        text: t("review.session.no_questions"),
      });
      const closeBtn = this.footerEl.createEl("button", {
        text: t("common.close"),
      });
      closeBtn.addEventListener("click", () => this.close());
      return;
    }

    void this.renderCurrent();
  }

  onClose(): void {
    const summary: ReviewSessionSummary = {
      total: this.items.length,
      reviewed: Math.min(this.idx, this.items.length),
      skippedUnsupported: 0, // we'll track in the future if/when we add unsupported types
    };
    this.onDone?.(summary);
    this.contentEl.empty();
  }

  // ---------------------------
  // Rendering
  // ---------------------------

  private async renderCurrent(): Promise<void> {
    const item = this.items[this.idx];
    if (!item) {
      this.finishSession();
      return;
    }

    // If unsupported question type, skip with a notice and move on.
    if (item.question.type !== "mcq") {
      new Notice(
        t("review.unsupported_question_type_skipping", {
          type: item.question.type,
        }),
      );
      this.idx++;
      await this.renderCurrent();
      return;
    }

    this.phase = "answering";
    this.selectedIdx = [];

    this.lastScore = null;
    this.suggestedRating = null;
    this.chosenRating = null;

    this.renderHeader(item.question);
    this.renderBodyMcq(item.question as McqQuestion);
    this.renderFooter();
  }

  private renderHeader(q: Question): void {
    this.headerEl.empty();

    const top = this.headerEl.createDiv({ cls: "qgr-muted" });
    top.setText(
      t("review.question_progress", {
        current: this.idx + 1,
        total: this.items.length,
        category: q.category,
      }),
    );

    const tags = (q.tags ?? []).slice(0, 12);
    if (tags.length) {
      const tagLine = this.headerEl.createDiv({ cls: "qgr-row" });
      for (const t of tags) {
        tagLine.createSpan({ cls: "qgr-pill", text: `#${t}` });
        tagLine.appendText(" ");
      }
    }
  }

  private renderBodyMcq(q: McqQuestion): void {
    this.bodyEl.empty();

    const stemEl = this.bodyEl.createDiv({ cls: "qgr-question-stem" });
    stemEl.setText(
      q.correctChoiceIdx.length > 1
        ? `${q.stem}${t("review.multi_suffix")}`
        : q.stem,
    );

    const isMulti = q.correctChoiceIdx.length > 1;

    const choicesWrap = this.bodyEl.createDiv({ cls: "qgr-choices" });

    // Keep stable IDs for inputs to allow label click
    const groupName = `qgr_${q.id}`;

    q.choices.forEach((choice, i) => {
      const row = choicesWrap.createDiv({ cls: "qgr-choice" });

      const input = row.createEl("input");
      input.type = isMulti ? "checkbox" : "radio";
      input.name = groupName;
      input.value = String(i);

      const label = row.createEl("label");
      label.setText(`${toChoiceLabel(i)}) ${choice}`);
      label.style.cursor = "pointer";

      // Click label toggles input (best effort)
      label.addEventListener("click", () => {
        input.click();
      });

      input.addEventListener("change", () => {
        if (isMulti) {
          const set = new Set(this.selectedIdx);
          if (input.checked) set.add(i);
          else set.delete(i);
          this.selectedIdx = Array.from(set).sort((a, b) => a - b);
        } else {
          this.selectedIdx = input.checked ? [i] : [];
        }
        this.updateSubmitEnabled();
      });
    });

    // Explanation/source placeholders (shown in result phase)
    this.bodyEl.createDiv({ cls: "qgr-row", attr: { "data-qgr-result": "1" } });
  }

  private renderFooter(): void {
    this.footerEl.empty();

    const actions = this.footerEl.createDiv({ cls: "qgr-actions" });

    this.submitBtn = actions.createEl("button", { text: t("common.submit") });
    this.submitBtn.addEventListener("click", () => void this.onSubmit());
    this.submitBtn.disabled = false; // allow empty submission per requirement

    // In result phase, we replace with rating buttons + Next.
    this.nextBtn = null;

    const closeBtn = actions.createEl("button", { text: t("common.close") });
    closeBtn.addEventListener("click", () => this.close());

    this.updateSubmitEnabled();
  }

  private updateSubmitEnabled(): void {
    // We allow empty selection submission; keep enabled.
    if (this.submitBtn) this.submitBtn.disabled = false;
  }

  // ---------------------------
  // Actions
  // ---------------------------

  private async onSubmit(): Promise<void> {
    const item = this.items[this.idx];
    if (!item || item.question.type !== "mcq") return;

    const q = item.question as McqQuestion;

    // Compute score + suggestion
    const thresholds = this.settings.review.suggestThresholds;
    const { score, suggested } = scoreAndSuggestMcq({
      question: q,
      selectedIdx: this.selectedIdx,
      thresholds,
    });

    this.lastScore = {
      f1: score.f1,
      tp: score.tp,
      fp: score.fp,
      fn: score.fn,
    };
    this.suggestedRating = suggested;
    this.chosenRating = suggested;

    this.phase = "result";

    // Re-render: highlight choices + show explanation/source + show rating + next.
    this.renderResultForMcq(q, score, suggested);
    this.renderFooterResult();
  }

  private renderResultForMcq(
    q: McqQuestion,
    score: { f1: number; tp: number; fp: number; fn: number },
    suggested: ReviewRating,
  ): void {
    // Highlight choices: we re-walk DOM
    // bodyEl structure: stem, choicesWrap, resultDiv
    const choicesWrap = this.bodyEl.querySelector(".qgr-choices");
    if (!choicesWrap) return;

    const correctSet = new Set(
      sanitizeIdxList(q.correctChoiceIdx, q.choices.length),
    );
    const selectedSet = new Set(
      sanitizeIdxList(this.selectedIdx, q.choices.length),
    );

    const choiceRows = Array.from(
      choicesWrap.querySelectorAll<HTMLElement>(".qgr-choice"),
    );

    choiceRows.forEach((row, i) => {
      row.removeClass("is-correct");
      row.removeClass("is-wrong");

      const isCorrect = correctSet.has(i);
      const isSelected = selectedSet.has(i);

      // highlight rules:
      // - correct choices always green
      // - wrong selected choices red
      if (isCorrect) row.addClass("is-correct");
      else if (isSelected && !isCorrect) row.addClass("is-wrong");

      // lock inputs after submit
      const input = row.querySelector<HTMLInputElement>("input");
      if (input) input.disabled = true;
    });

    // Result summary
    const resultDiv =
      this.bodyEl.querySelector<HTMLElement>('[data-qgr-result="1"]') ??
      this.bodyEl.createDiv({ cls: "qgr-row" });

    resultDiv.empty();

    const f1Pct = Math.round(score.f1 * 100);
    const verdict =
      score.f1 === 1
        ? t("review.verdict.correct")
        : score.f1 === 0
          ? t("review.verdict.incorrect")
          : t("review.verdict.partial");

    resultDiv.createEl("div", {
      cls: "qgr-row",
      text: t("review.result_summary", {
        verdict,
        score: `${f1Pct}%`,
        tp: score.tp,
        fp: score.fp,
        fn: score.fn,
      }),
    });

    resultDiv.createEl("div", {
      cls: "qgr-muted",
      text: t("review.suggested", { rating: suggested }),
    });

    if (q.explanation) {
      resultDiv.createEl("div", {
        cls: "qgr-row",
        text: `${t("bank.explanation_label")}: ${q.explanation}`,
      });
    }

    if (q.source?.filePath) {
      const src = resultDiv.createEl("div", { cls: "qgr-row" });
      const heading = q.source.heading
        ? ` > ${stripHeadingHashes(q.source.heading)}`
        : "";
      src.innerHTML = `${t("bank.source_label")}: <code>${escapeHtml(q.source.filePath)}</code>${escapeHtml(
        heading,
      )}`;
    }

    if (q.source?.quote) {
      resultDiv.createEl("div", {
        cls: "qgr-row qgr-muted",
        text: `${t("bank.quote_label")}: ${q.source.quote.replace(/\s+/g, " ").trim()}`,
      });
    }
  }

  private renderFooterResult(): void {
    this.footerEl.empty();

    const actions = this.footerEl.createDiv({ cls: "qgr-actions" });

    // Rating controls - use Setting to get consistent Obsidian styling
    const ratingWrap = actions.createDiv();
    ratingWrap.style.display = "flex";
    ratingWrap.style.gap = "0.5em";
    ratingWrap.style.flexWrap = "wrap";
    ratingWrap.style.alignItems = "center";

    const label = ratingWrap.createSpan({ text: t("review.rating_label") });
    label.addClass("qgr-muted");

    const mkRatingBtn = (r: ReviewRating) => {
      const btn = ratingWrap.createEl("button", { text: r });
      btn.addEventListener("click", () => {
        this.chosenRating = r;
        this.updateNextButtonText();
        this.updateRatingButtonStyles(ratingWrap);
      });
      return btn;
    };

    mkRatingBtn("Again");
    mkRatingBtn("Hard");
    mkRatingBtn("Good");
    mkRatingBtn("Easy");

    this.updateRatingButtonStyles(ratingWrap);

    const spacer = actions.createDiv();
    spacer.style.flex = "1";

    this.nextBtn = actions.createEl("button", { text: t("common.next") });
    this.nextBtn.addEventListener("click", () => void this.onNext());
    this.updateNextButtonText();

    const closeBtn = actions.createEl("button", { text: t("common.close") });
    closeBtn.addEventListener("click", () => this.close());
  }

  private updateRatingButtonStyles(ratingWrap: HTMLElement): void {
    const chosen = this.chosenRating ?? this.suggestedRating ?? "Good";
    const buttons = Array.from(ratingWrap.querySelectorAll("button"));
    for (const b of buttons) {
      const isActive = b.textContent === chosen;
      // Use Obsidian's `mod-cta` sparingly; just bold active for minimal.
      b.toggleClass("mod-cta", isActive);
    }
  }

  private updateNextButtonText(): void {
    if (!this.nextBtn) return;
    const r = this.chosenRating ?? this.suggestedRating;
    this.nextBtn.setText(
      r ? t("review.next_with_rating", { rating: r }) : t("common.next"),
    );
  }

  private async onNext(): Promise<void> {
    const item = this.items[this.idx];
    if (!item || item.question.type !== "mcq") return;

    if (this.phase !== "result") {
      // Prevent skipping without scoring - user can always close.
      new Notice(t("review.submit_first"));
      return;
    }

    const q = item.question as McqQuestion;

    const now = Date.now();
    const rating: ReviewRating =
      this.chosenRating ?? this.suggestedRating ?? "Good";

    const score = this.lastScore?.f1;

    const prev = await this.reviewStateStore.getOrCreate(q.id, now);
    const { next } = applySrsUpdate({
      previous: prev,
      questionId: q.id,
      rating,
      score,
      nowMs: now,
    });

    await this.reviewStateStore.upsert(next);

    // advance
    this.idx++;
    await this.renderCurrent();
  }

  private finishSession(): void {
    new Notice(t("review.session.completed_notice"));
    this.close();
  }
}

// ---------------------------
// helpers
// ---------------------------

function toChoiceLabel(idx: number): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
  if (idx >= 0 && idx < alphabet.length) return alphabet[idx];
  return String(idx + 1);
}

function stripHeadingHashes(h: string): string {
  return (h ?? "").trim().replace(/^#+\s*/, "");
}

function escapeHtml(s: string): string {
  return (s ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}
