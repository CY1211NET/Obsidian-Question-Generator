import { App, Modal, Setting, Notice } from "obsidian";
import type QuestionGeneratorPlugin from "../main";
import { QuestionType } from "../types/models";

export class GenerateOptionsModal extends Modal {
  private plugin: QuestionGeneratorPlugin;
  private selectedTypes: Set<QuestionType>;
  private allowMultiMcq: boolean;
  private customPrompt: string;
  private onGenerate: (options: { types: QuestionType[]; mcqMultiRatio: number }) => Promise<void>;

  constructor(
    app: App,
    plugin: QuestionGeneratorPlugin,
    onGenerate: (options: { types: QuestionType[]; mcqMultiRatio: number }) => Promise<void>
  ) {
    super(app);
    this.plugin = plugin;
    this.onGenerate = onGenerate;

    // Initialize with current settings defaults
    this.selectedTypes = new Set(this.plugin.settings.generation.defaultTypes as QuestionType[]);
    this.allowMultiMcq = this.plugin.settings.generation.mcqMultiRatio > 0;
    // Use local copy — do NOT mutate settings directly during editing
    this.customPrompt = this.plugin.settings.generation.customPrompt ?? "";
  }

  onOpen() {
    const { contentEl } = this;
    const t = (key: string, vars?: any) => this.plugin.i18n.t(key, vars);

    contentEl.empty();
    contentEl.createEl("h2", { text: t("sidebar.action.generate_questions") });

    // Question Types Selection
    contentEl.createEl("h3", { text: t("modal.generate.types_title") });

    const typeOptions = [
      { id: "mcq", label: t("review.type_label.mcq") },
      { id: "tf", label: t("review.type_label.tf") },
      { id: "cloze", label: t("review.type_label.cloze") },
      { id: "qa", label: t("review.type_label.qa") }
    ];

    typeOptions.forEach((to) => {
      new Setting(contentEl)
        .setName(to.label)
        .addToggle((toggle) =>
          toggle
            .setValue(this.selectedTypes.has(to.id as QuestionType))
            .onChange((val) => {
              if (val) this.selectedTypes.add(to.id as QuestionType);
              else this.selectedTypes.delete(to.id as QuestionType);
            })
        );
    });

    // Options
    contentEl.createEl("h3", { text: t("modal.generate.options_title") });
    
    new Setting(contentEl)
      .setName(t("modal.generate.allow_multi_mcq.name"))
      .setDesc(t("modal.generate.allow_multi_mcq.desc"))
      .addToggle((toggle) =>
        toggle
          .setValue(this.allowMultiMcq)
          .onChange((val) => {
            this.allowMultiMcq = val;
          })
      );

    // Custom Prompt — local state only, NOT mutating settings during editing
    contentEl.createEl("h3", { text: t("modal.generate.custom_prompt_title") });
    new Setting(contentEl)
      .setDesc(t("modal.generate.custom_prompt_desc"))
      .addTextArea((text) =>
        text
          .setPlaceholder("e.g. Please use professional medical terminology...")
          .setValue(this.customPrompt)
          .onChange((val) => {
            this.customPrompt = val;
          })
      ).settingEl.addClass("qgr-wide-textarea");

    // Actions
    new Setting(contentEl)
      .addButton((btn) =>
        btn
          .setButtonText(t("modal.generate.btn_generate"))
          .setCta()
          .onClick(async () => {
            if (this.selectedTypes.size === 0) {
              new Notice(t("modal.generate.no_types_selected"));
              return;
            }

            // Write back customPrompt to settings only on explicit generate
            this.plugin.settings.generation.customPrompt = this.customPrompt;
            await this.plugin.saveSettings();

            this.close();

            const ratio = this.allowMultiMcq
              ? (this.plugin.settings.generation.mcqMultiRatio > 0 ? this.plugin.settings.generation.mcqMultiRatio : 0.3)
              : 0;

            await this.onGenerate({
              types: Array.from(this.selectedTypes),
              mcqMultiRatio: ratio
            });
          })
      )
      .addButton((btn) =>
        btn
          .setButtonText(t("modal.generate.btn_cancel"))
          .onClick(() => {
            this.close();
          })
      );
  }

  onClose() {
    const { contentEl } = this;
    contentEl.empty();
  }
}
