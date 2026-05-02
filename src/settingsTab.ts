import { App, Modal, Notice, PluginSettingTab, Setting, requestUrl } from "obsidian";
import type { PluginSettings, ProviderProfile } from "./types/settings";
import { DEFAULT_SETTINGS, generateProfileId } from "./types/settings";
import type { I18n } from "./i18n/i18n";
import { OpenAiCompatibleProvider } from "./providers/openAiCompatibleProvider";

/**
 * Settings tab for the Question Generator & Review plugin.
 * Providers section manages a dynamic list of ProviderProfile entries.
 */
export class QuestionGeneratorSettingsTab extends PluginSettingTab {
  private plugin: {
    settings: PluginSettings;
    saveSettings: () => Promise<void>;
    i18n: I18n;
  };

  constructor(
    app: App,
    plugin: {
      settings: PluginSettings;
      saveSettings: () => Promise<void>;
      i18n: I18n;
    },
  ) {
    super(app, plugin as any);
    this.plugin = plugin;
  }

  private t(key: string, params?: Record<string, string | number>): string {
    return this.plugin.i18n.t(key, params);
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();
    containerEl.createEl("h2", { text: this.t("settings.title") });

    this.renderPathsSection(containerEl);
    this.renderProvidersSection(containerEl);
    this.renderGenerationSection(containerEl);
    this.renderReviewSection(containerEl);
    this.renderLastFiltersSection(containerEl);
    this.renderResetSection(containerEl);
  }

  // ── Storage & Category ──────────────────────────────────────

  private renderPathsSection(containerEl: HTMLElement): void {
    containerEl.createEl("h3", { text: this.t("settings.section.storage") });

    new Setting(containerEl)
      .setName(this.t("settings.question_bank_root.name"))
      .setDesc(this.t("settings.question_bank_root.desc"))
      .addText((text) =>
        text
          .setPlaceholder(DEFAULT_SETTINGS.questionBankRoot)
          .setValue(this.plugin.settings.questionBankRoot)
          .onChange(async (value) => {
            this.plugin.settings.questionBankRoot =
              value.trim() || DEFAULT_SETTINGS.questionBankRoot;
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName(this.t("settings.notes_root_for_category.name"))
      .setDesc(this.t("settings.notes_root_for_category.desc"))
      .addText((text) =>
        text
          .setPlaceholder('e.g. "Notes"')
          .setValue(this.plugin.settings.notesRootForCategory)
          .onChange(async (value) => {
            this.plugin.settings.notesRootForCategory = value.trim();
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName(this.t("settings.locale.name"))
      .setDesc(this.t("settings.locale.desc"))
      .addDropdown((dd) => {
        dd.addOption("auto", this.t("settings.locale.auto"));
        dd.addOption("zh-CN", this.t("settings.locale.zh_cn"));
        dd.addOption("en-US", this.t("settings.locale.en_us"));
        dd.setValue(this.plugin.settings.ui?.locale ?? "auto");
        dd.onChange(async (v) => {
          this.plugin.settings.ui = {
            ...(this.plugin.settings.ui ?? {}),
            locale: v as any,
          };
          await this.plugin.saveSettings();
        });
      });
  }

  // ── Providers ───────────────────────────────────────────────

  private renderProvidersSection(containerEl: HTMLElement): void {
    containerEl.createEl("h3", { text: this.t("settings.section.providers") });
    containerEl.createEl("p", {
      cls: "qgr-muted",
      text: this.t("settings.section.providers.desc"),
    });

    const { profiles, activeProfileId } = this.plugin.settings.providers;

    // ── Active profile selector ──
    new Setting(containerEl)
      .setName(this.t("settings.providers.active.name"))
      .setDesc(this.t("settings.providers.active.desc"))
      .addDropdown((dd) => {
        for (const p of profiles) {
          dd.addOption(p.id, p.name);
        }
        if (profiles.length === 0) dd.addOption("", "(none)");
        dd.setValue(activeProfileId);
        dd.onChange(async (val) => {
          this.plugin.settings.providers.activeProfileId = val;
          await this.plugin.saveSettings();
        });
      });

    // ── Profile list ──
    for (const profile of profiles) {
      this.renderProfileRow(containerEl, profile);
    }

    // ── Add new profile button ──
    new Setting(containerEl)
      .setName(this.t("settings.providers.add.name"))
      .setDesc(this.t("settings.providers.add.desc"))
      .addButton((btn) =>
        btn
          .setButtonText(this.t("settings.providers.add.button"))
          .setCta()
          .onClick(() => {
            const newProfile: ProviderProfile = {
              id: generateProfileId(),
              name: this.t("modal.provider.name.placeholder"),
              baseUrl: "http://localhost:1234/v1",
              apiKey: "",
              model: "model-name",
            };
            new EditProfileModal(this.app, {
              profile: newProfile,
              isNew: true,
              i18n: this.plugin.i18n,
              onSave: async (updated) => {
                this.plugin.settings.providers.profiles.push(updated);
                if (this.plugin.settings.providers.profiles.length === 1) {
                  this.plugin.settings.providers.activeProfileId = updated.id;
                }
                await this.plugin.saveSettings();
                this.display();
              },
            }).open();
          }),
      );
  }

  private renderProfileRow(
    containerEl: HTMLElement,
    profile: ProviderProfile,
  ): void {
    const isActive =
      this.plugin.settings.providers.activeProfileId === profile.id;

    const activePrefix = isActive
      ? this.t("settings.providers.profile.active_prefix")
      : "";
    const keyLabel = profile.apiKey
      ? `  ·  ${this.t("settings.providers.profile.key_set")}`
      : "";

    const setting = new Setting(containerEl)
      .setName(`${activePrefix}${profile.name}`)
      .setDesc(`${profile.baseUrl}  ·  model: ${profile.model}${keyLabel}`);

    if (!isActive) {
      setting.addButton((btn) =>
        btn
          .setButtonText(this.t("settings.providers.profile.use"))
          .setTooltip(this.t("settings.providers.profile.use_tooltip"))
          .onClick(async () => {
            this.plugin.settings.providers.activeProfileId = profile.id;
            await this.plugin.saveSettings();
            this.display();
          }),
      );
    }

    setting.addButton((btn) =>
      btn
        .setButtonText(this.t("settings.providers.profile.edit"))
        .setTooltip(this.t("settings.providers.profile.edit_tooltip"))
        .onClick(() => {
          new EditProfileModal(this.app, {
            profile: { ...profile },
            isNew: false,
            i18n: this.plugin.i18n,
            onSave: async (updated) => {
              const idx = this.plugin.settings.providers.profiles.findIndex(
                (p) => p.id === updated.id,
              );
              if (idx >= 0)
                this.plugin.settings.providers.profiles[idx] = updated;
              await this.plugin.saveSettings();
              this.display();
            },
          }).open();
        }),
    );

    setting.addButton((btn) =>
      btn
        .setButtonText(this.t("settings.providers.profile.delete"))
        .setWarning()
        .setTooltip(this.t("settings.providers.profile.delete_tooltip"))
        .onClick(async () => {
          const profiles = this.plugin.settings.providers.profiles;
          if (profiles.length <= 1) {
            new Notice(this.t("notice.cannot_delete_last_profile"));
            return;
          }
          const idx = profiles.findIndex((p) => p.id === profile.id);
          if (idx >= 0) profiles.splice(idx, 1);
          if (this.plugin.settings.providers.activeProfileId === profile.id) {
            this.plugin.settings.providers.activeProfileId =
              profiles[0]?.id ?? "";
          }
          await this.plugin.saveSettings();
          this.display();
        }),
    );
  }

  // ── Generation ──────────────────────────────────────────────

  private renderGenerationSection(containerEl: HTMLElement): void {
    containerEl.createEl("h3", {
      text: this.t("settings.section.generation"),
    });

    new Setting(containerEl)
      .setName(this.t("settings.generation.question_count.name"))
      .setDesc(this.t("settings.generation.question_count.desc"))
      .addText((text) =>
        text
          .setPlaceholder(String(DEFAULT_SETTINGS.generation.questionCount))
          .setValue(String(this.plugin.settings.generation.questionCount))
          .onChange(async (value) => {
            const n = Number(value);
            if (!Number.isFinite(n) || n <= 0) return;
            this.plugin.settings.generation.questionCount = Math.floor(n);
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName(this.t("settings.generation.temperature.name"))
      .setDesc(this.t("settings.generation.temperature.desc"))
      .addText((text) =>
        text
          .setPlaceholder(String(DEFAULT_SETTINGS.generation.temperature))
          .setValue(String(this.plugin.settings.generation.temperature))
          .onChange(async (value) => {
            const n = Number(value);
            if (!Number.isFinite(n) || n < 0 || n > 2) return;
            this.plugin.settings.generation.temperature = n;
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName(this.t("settings.generation.mcq_choice_count.name"))
      .setDesc(this.t("settings.generation.mcq_choice_count.desc"))
      .addText((text) =>
        text
          .setPlaceholder(String(DEFAULT_SETTINGS.generation.mcqChoiceCount))
          .setValue(String(this.plugin.settings.generation.mcqChoiceCount))
          .onChange(async (value) => {
            const n = Number(value);
            if (!Number.isFinite(n) || n < 2 || n > 12) return;
            this.plugin.settings.generation.mcqChoiceCount = Math.floor(n);
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName(this.t("settings.generation.mcq_multi_min.name"))
      .setDesc(this.t("settings.generation.mcq_multi_min.desc"))
      .addText((text) =>
        text
          .setPlaceholder(
            String(DEFAULT_SETTINGS.generation.mcqMultiCorrectMin),
          )
          .setValue(
            String(this.plugin.settings.generation.mcqMultiCorrectMin),
          )
          .onChange(async (value) => {
            const n = Number(value);
            if (!Number.isFinite(n) || n < 1 || n > 10) return;
            this.plugin.settings.generation.mcqMultiCorrectMin = Math.floor(n);
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName(this.t("settings.generation.mcq_multi_max.name"))
      .setDesc(this.t("settings.generation.mcq_multi_max.desc"))
      .addText((text) =>
        text
          .setPlaceholder(
            String(DEFAULT_SETTINGS.generation.mcqMultiCorrectMax),
          )
          .setValue(
            String(this.plugin.settings.generation.mcqMultiCorrectMax),
          )
          .onChange(async (value) => {
            const n = Number(value);
            if (!Number.isFinite(n) || n < 1 || n > 10) return;
            this.plugin.settings.generation.mcqMultiCorrectMax = Math.floor(n);
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName(this.t("settings.generation.mcq_multi_ratio.name"))
      .setDesc(this.t("settings.generation.mcq_multi_ratio.desc"))
      .addText((text) =>
        text
          .setPlaceholder(String(DEFAULT_SETTINGS.generation.mcqMultiRatio))
          .setValue(String(this.plugin.settings.generation.mcqMultiRatio))
          .onChange(async (value) => {
            const n = Number(value);
            if (!Number.isFinite(n) || n < 0 || n > 1) return;
            this.plugin.settings.generation.mcqMultiRatio = n;
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName(this.t("settings.generation.types.name"))
      .setDesc(this.t("settings.generation.types.desc"))
      .addText((text) =>
        text
          .setPlaceholder(DEFAULT_SETTINGS.generation.defaultTypes.join(","))
          .setValue(this.plugin.settings.generation.defaultTypes.join(","))
          .onChange(async (value) => {
            const types = value
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean) as any[];
            const allowed = new Set(["mcq", "cloze", "qa", "tf"]);
            const filtered = types.filter((t) => allowed.has(t));
            this.plugin.settings.generation.defaultTypes = (
              filtered.length ? filtered : ["mcq"]
            ) as any;
            await this.plugin.saveSettings();
          }),
      );
  }

  // ── Review ──────────────────────────────────────────────────

  private renderReviewSection(containerEl: HTMLElement): void {
    containerEl.createEl("h3", { text: this.t("settings.section.review") });

    new Setting(containerEl)
      .setName(this.t("settings.review.default_due_only.name"))
      .setDesc(this.t("settings.review.default_due_only.desc"))
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.review.defaultDueOnly)
          .onChange(async (value) => {
            this.plugin.settings.review.defaultDueOnly = value;
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName(this.t("settings.review.default_limit.name"))
      .setDesc(this.t("settings.review.default_limit.desc"))
      .addText((text) =>
        text
          .setPlaceholder(String(DEFAULT_SETTINGS.review.defaultLimit))
          .setValue(String(this.plugin.settings.review.defaultLimit))
          .onChange(async (value) => {
            const n = Number(value);
            if (!Number.isFinite(n) || n <= 0) return;
            this.plugin.settings.review.defaultLimit = Math.floor(n);
            await this.plugin.saveSettings();
          }),
      );

    containerEl.createEl("h4", {
      text: this.t("settings.review.thresholds.title"),
    });

    const thresholdConfig = [
      {
        key: "again" as const,
        nameKey: "settings.review.threshold.again.name",
        descKey: "settings.review.threshold.again.desc",
      },
      {
        key: "hard" as const,
        nameKey: "settings.review.threshold.hard.name",
        descKey: "settings.review.threshold.hard.desc",
      },
      {
        key: "good" as const,
        nameKey: "settings.review.threshold.good.name",
        descKey: "settings.review.threshold.good.desc",
      },
    ];

    for (const { key, nameKey, descKey } of thresholdConfig) {
      new Setting(containerEl)
        .setName(this.t(nameKey))
        .setDesc(this.t(descKey))
        .addText((text) =>
          text
            .setPlaceholder(
              String(DEFAULT_SETTINGS.review.suggestThresholds[key]),
            )
            .setValue(
              String(this.plugin.settings.review.suggestThresholds[key]),
            )
            .onChange(async (value) => {
              const n = Number(value);
              if (!Number.isFinite(n) || n < 0 || n > 1) return;
              this.plugin.settings.review.suggestThresholds[key] = n;
              await this.plugin.saveSettings();
            }),
        );
    }
  }

  // ── Last Filters ────────────────────────────────────────────

  private renderLastFiltersSection(containerEl: HTMLElement): void {
    containerEl.createEl("h3", { text: this.t("settings.last_filters.title") });

    const filters = this.plugin.settings.review.lastReviewFilters;

    new Setting(containerEl)
      .setName(this.t("settings.last_filters.categories.name"))
      .setDesc(this.t("settings.last_filters.categories.desc"))
      .addText((text) =>
        text
          .setPlaceholder("")
          .setValue((filters.categories ?? []).join(","))
          .onChange(async (value) => {
            filters.categories = splitCsv(value);
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName(this.t("settings.last_filters.tags_any.name"))
      .setDesc(this.t("settings.last_filters.tags_any.desc"))
      .addText((text) =>
        text
          .setPlaceholder("")
          .setValue((filters.tagsAny ?? []).join(","))
          .onChange(async (value) => {
            filters.tagsAny = splitCsv(value);
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName(this.t("settings.last_filters.tags_all.name"))
      .setDesc(this.t("settings.last_filters.tags_all.desc"))
      .addText((text) =>
        text
          .setPlaceholder("")
          .setValue((filters.tagsAll ?? []).join(","))
          .onChange(async (value) => {
            filters.tagsAll = splitCsv(value);
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName(this.t("settings.last_filters.types.name"))
      .setDesc(this.t("settings.last_filters.types.desc"))
      .addText((text) =>
        text
          .setPlaceholder(DEFAULT_SETTINGS.review.lastReviewFilters.types.join(","))
          .setValue((filters.types ?? []).join(","))
          .onChange(async (value) => {
            const types = splitCsv(value);
            const allowed = new Set(["mcq", "cloze", "qa", "tf"]);
            const filtered = types.filter((t) => allowed.has(t));
            filters.types = (filtered.length ? (filtered as any) : []) as any;
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName(this.t("settings.last_filters.due_only.name"))
      .setDesc(this.t("settings.last_filters.due_only.desc"))
      .addToggle((toggle) =>
        toggle.setValue(!!filters.dueOnly).onChange(async (value) => {
          filters.dueOnly = value;
          await this.plugin.saveSettings();
        }),
      );

    new Setting(containerEl)
      .setName(this.t("settings.last_filters.limit.name"))
      .setDesc(this.t("settings.last_filters.limit.desc"))
      .addText((text) =>
        text
          .setPlaceholder(
            String(DEFAULT_SETTINGS.review.lastReviewFilters.limit),
          )
          .setValue(
            String(
              filters.limit ?? DEFAULT_SETTINGS.review.lastReviewFilters.limit,
            ),
          )
          .onChange(async (value) => {
            const n = Number(value);
            if (!Number.isFinite(n) || n <= 0) return;
            filters.limit = Math.floor(n);
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName(this.t("settings.last_filters.sort.name"))
      .setDesc(this.t("settings.last_filters.sort.desc"))
      .addDropdown((dd) => {
        dd.addOption("dueAtAsc", this.t("settings.last_filters.sort.dueAtAsc"));
        dd.addOption("random", this.t("settings.last_filters.sort.random"));
        dd.setValue(filters.sort ?? "dueAtAsc");
        dd.onChange(async (value) => {
          if (value !== "dueAtAsc" && value !== "random") return;
          filters.sort = value;
          await this.plugin.saveSettings();
        });
      });
  }

  // ── Reset ───────────────────────────────────────────────────

  private renderResetSection(containerEl: HTMLElement): void {
    containerEl.createEl("h3", { text: this.t("settings.section.reset") });

    new Setting(containerEl)
      .setName(this.t("settings.reset.name"))
      .setDesc(this.t("settings.reset.desc"))
      .addButton((btn) =>
        btn
          .setButtonText(this.t("settings.reset.button"))
          .setCta()
          .onClick(async () => {
            this.plugin.settings = JSON.parse(
              JSON.stringify(DEFAULT_SETTINGS),
            ) as PluginSettings;
            await this.plugin.saveSettings();
            this.display();
          }),
      );
  }
}

// ---------------------------------------------------------------------------
// EditProfileModal — add / edit a single ProviderProfile
// ---------------------------------------------------------------------------

class EditProfileModal extends Modal {
  private profile: ProviderProfile;
  private availableModels: string[] = [];
  private readonly isNew: boolean;
  private readonly i18n: I18n;
  private readonly onSave: (profile: ProviderProfile) => Promise<void>;

  constructor(
    app: App,
    params: {
      profile: ProviderProfile;
      isNew: boolean;
      i18n: I18n;
      onSave: (profile: ProviderProfile) => Promise<void>;
    },
  ) {
    super(app);
    this.profile = { ...params.profile };
    this.isNew = params.isNew;
    this.i18n = params.i18n;
    this.onSave = params.onSave;
  }

  private t(key: string, params?: Record<string, string | number>): string {
    return this.i18n.t(key, params);
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("qgr-modal");

    contentEl.createEl("h3", {
      text: this.isNew
        ? this.t("modal.provider.add_title")
        : this.t("modal.provider.edit_title"),
    });

    new Setting(contentEl)
      .setName(this.t("modal.provider.name.name"))
      .setDesc(this.t("modal.provider.name.desc"))
      .addText((text) =>
        text
          .setValue(this.profile.name)
          .setPlaceholder(this.t("modal.provider.name.placeholder"))
          .onChange((v) => (this.profile.name = v.trim())),
      );

    new Setting(contentEl)
      .setName(this.t("modal.provider.base_url.name"))
      .setDesc(this.t("modal.provider.base_url.desc"))
      .addText((text) =>
        text
          .setValue(this.profile.baseUrl)
          .setPlaceholder("https://api.openai.com/v1")
          .onChange((v) => (this.profile.baseUrl = v.trim())),
      );

    new Setting(contentEl)
      .setName(this.t("modal.provider.api_key.name"))
      .setDesc(this.t("modal.provider.api_key.desc"))
      .addText((text) => {
        text.inputEl.type = "password";
        text
          .setValue(this.profile.apiKey)
          .onChange((v) => (this.profile.apiKey = v));
      });

    new Setting(contentEl)
      .setName(this.t("modal.provider.model.name"))
      .setDesc(this.t("modal.provider.model.desc"))
      .addText((text) => {
        if (this.availableModels.length > 0) {
          text.inputEl.style.display = "none";
        }
        text
          .setValue(this.profile.model)
          .setPlaceholder(this.t("modal.provider.model.placeholder"))
          .onChange((v) => (this.profile.model = v.trim()));
      })
      .addDropdown((dd) => {
        if (this.availableModels.length === 0) {
          dd.selectEl.style.display = "none";
          return;
        }
        // If current model is not in the list, add it as an option so it's visible
        if (!this.availableModels.includes(this.profile.model)) {
          dd.addOption(this.profile.model, this.profile.model);
        }
        for (const m of this.availableModels) {
          dd.addOption(m, m);
        }
        dd.setValue(this.profile.model);
        dd.onChange((v) => {
          this.profile.model = v;
        });
      })
      .addButton((btn) =>
        btn
          .setButtonText(this.t("modal.provider.model.fetch"))
          .onClick(async () => {
            if (!this.profile.baseUrl) {
              new Notice(this.t("notice.profile_base_url_empty"));
              return;
            }
            btn.setDisabled(true);
            try {
              const provider = new OpenAiCompatibleProvider();
              const models = await provider.fetchModels(this.profile);
              if (models.length === 0) {
                new Notice(this.t("modal.provider.model.fetch_success", { count: 0 }));
              } else {
                this.availableModels = models;
                new Notice(this.t("modal.provider.model.fetch_success", { count: models.length }));
                this.onOpen(); // Re-render to show dropdown
              }
            } catch (e) {
              new Notice(this.t("modal.provider.model.fetch_failed", { error: String(e) }));
            } finally {
              btn.setDisabled(false);
            }
          }),
      );

    // Quick presets
    contentEl.createEl("p", {
      text: this.t("modal.provider.presets"),
      cls: "qgr-muted",
    });
    const presetsEl = contentEl.createDiv({ cls: "qgr-actions" });

    const PRESETS: Array<{ label: string; baseUrl: string; model: string }> = [
      { label: "OpenAI", baseUrl: "https://api.openai.com/v1", model: "gpt-4o-mini" },
      { label: "Anthropic (Claude 3.5)", baseUrl: "https://api.anthropic.com/v1", model: "claude-3-5-sonnet-20241022" },
      { label: "Gemini", baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai", model: "gemini-2.0-flash" },
      { label: "DeepSeek", baseUrl: "https://api.deepseek.com/v1", model: "deepseek-chat" },
      { label: "Ollama", baseUrl: "http://localhost:11434/v1", model: "llama3.2" },
      { label: "LM Studio", baseUrl: "http://localhost:1234/v1", model: "local-model" },
    ];

    for (const preset of PRESETS) {
      const btn = presetsEl.createEl("button", { text: preset.label });
      btn.style.fontSize = "0.8em";
      btn.onclick = () => {
        this.profile.baseUrl = preset.baseUrl;
        this.profile.model = preset.model;
        if (!this.profile.name || this.profile.name === this.t("modal.provider.name.placeholder")) {
          this.profile.name = preset.label;
        }
        this.onOpen(); // Re-render
      };
    }

    // Save / Cancel
    const actions = contentEl.createDiv({ cls: "qgr-actions" });
    actions.style.marginTop = "1.2em";

    const saveBtn = actions.createEl("button", {
      text: this.isNew
        ? this.t("modal.provider.save.add")
        : this.t("modal.provider.save.edit"),
    });
    saveBtn.addClass("mod-cta");
    saveBtn.onclick = async () => {
      if (!this.profile.name) {
        new Notice(this.t("notice.profile_name_empty"));
        return;
      }
      if (!this.profile.baseUrl) {
        new Notice(this.t("notice.profile_base_url_empty"));
        return;
      }
      if (!this.profile.model) {
        new Notice(this.t("notice.profile_model_empty"));
        return;
      }
      this.close();
      await this.onSave(this.profile);
    };

    const cancelBtn = actions.createEl("button", {
      text: this.t("common.cancel"),
    });
    cancelBtn.onclick = () => this.close();
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function splitCsv(value: string): string[] {
  return (value ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/** Alias for backward compatibility with main.ts import */
export { QuestionGeneratorSettingsTab as QgrSettingTab };
