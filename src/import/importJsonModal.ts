import { App, Modal, Notice, Setting } from "obsidian";
import type { I18n, TranslateParams } from "../i18n/i18n";

export class ImportJsonModal extends Modal {
  private filePath = "";
  private readonly i18n: I18n;
  private readonly onImport: (filePath: string) => Promise<void>;

  constructor(
    app: App,
    params: {
      i18n: I18n;
      onImport: (filePath: string) => Promise<void>;
    },
  ) {
    super(app);
    this.i18n = params.i18n;
    this.onImport = params.onImport;
  }

  private t(key: string, vars?: TranslateParams): string {
    return this.i18n.t(key, vars);
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("qgr-modal");
    contentEl.createEl("h2", { text: this.t("modal.import_json.title") });
    contentEl.createEl("p", {
      cls: "qgr-muted",
      text: this.t("modal.import_json.description"),
    });

    new Setting(contentEl)
      .setName(this.t("common.type"))
      .addText((text) =>
        text
          .setPlaceholder(this.t("modal.import_json.placeholder"))
          .setValue(this.filePath)
          .onChange((v) => (this.filePath = v.trim())),
      );

    new Setting(contentEl)
      .addButton((btn) =>
        btn
          .setButtonText(this.t("common.import"))
          .setCta()
          .onClick(async () => {
            if (!this.filePath) {
              new Notice(this.t("notice.file_not_found", { path: "" }));
              return;
            }
            this.close();
            await this.onImport(this.filePath);
          }),
      )
      .addButton((btn) =>
        btn
          .setButtonText(this.t("common.cancel"))
          .onClick(() => this.close()),
      );
  }

  onClose(): void {
    this.contentEl.empty();
  }
}
