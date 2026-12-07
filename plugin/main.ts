import { Modal, Notice, Platform, Plugin, PluginSettingTab, Setting, type App, type ButtonComponent, type TextComponent } from "obsidian";
import { isAccessToken } from "../shared/protocol";
import { renderBackupSettings } from "./backup-settings";
import { normalizeServiceUrl, SyncRemote } from "./remote";
import { StateStore, type Connection } from "./state";
import { setupDownload, setupUpload, syncVault } from "./sync";
import { SyncLock } from "./sync-lock";
import { VaultFiles } from "./vault-files";

type SetupMode = "upload" | "download";
interface DailySuccessRecord {
  day: string;
  syncedAt?: string;
  url: string;
  deviceId: string;
  vaultId: string;
}

function localDate(date = new Date()): string {
  return [
    date.getFullYear(),
    String(date.getMonth() + 1).padStart(2, "0"),
    String(date.getDate()).padStart(2, "0"),
  ].join("-");
}

function formatSyncTime(record: DailySuccessRecord | null): string {
  if (!record) return "尚未记录同步时间。";
  if (record.syncedAt && Number.isFinite(Date.parse(record.syncedAt))) {
    const d = new Date(record.syncedAt);
    const pad = (n: number) => String(n).padStart(2, "0");
    return `最近同步：${localDate(d)} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }
  return `最近同步日期：${record.day}`;
}

export default class PersonalSyncPlugin extends Plugin {
  connection: Connection | null = null;
  private store!: StateStore;
  private busy = false;
  private syncLock?: SyncLock;
  private choice?: FirstSyncModal;
  private unloaded = false;

  private dailySuccessKey(): string {
    return `${this.manifest.id}:daily-success`;
  }

  lastSuccessRecord(connection: Connection): DailySuccessRecord | null {
    const saved = this.app.loadLocalStorage(this.dailySuccessKey()) as Partial<DailySuccessRecord> | null;
    if (saved && saved.deviceId === connection.deviceId && saved.url === connection.url &&
        saved.vaultId === connection.vaultId && typeof saved.day === "string") {
      return saved as DailySuccessRecord;
    }
    return null;
  }

  async onload(): Promise<void> {
    if (!Platform.isMacOS) return;
    this.store = new StateStore(this.app.vault, this.manifest.id);

    try {
      this.connection = await this.store.readConnection();
    } catch (error) {
      new Notice(`Personal Sync：${error instanceof Error ? error.message : "无法读取已保存的连接。"}`);
    }

    this.addSettingTab(new PersonalSyncSettingTab(this));
    this.addCommand({ id: "sync-now", name: "立即同步", callback: () => { void this.syncNow(); } });

    this.app.workspace.onLayoutReady(() => {
      if (this.unloaded) return;
      const doc = this.app.workspace.rootSplit.doc;
      const foreground = () => {
        if (doc.visibilityState === "visible" && !this.busy && this.connection?.vaultId &&
            this.lastSuccessRecord(this.connection)?.day !== localDate()) {
          void this.run();
        }
      };
      this.registerDomEvent(doc, "visibilitychange", foreground);
      if (doc.defaultView) this.registerDomEvent(doc.defaultView, "focus", foreground);
      foreground();
    });
  }

  onunload(): void {
    this.unloaded = true;
    this.choice?.close();
    this.syncLock?.close();
  }

  async saveConnection(rawUrl: string, rawToken: string): Promise<void> {
    if (this.busy) throw new Error("正在同步中，请稍后再修改连接设置。");
    const url = normalizeServiceUrl(rawUrl);
    const existing = this.connection;
    const sameServer = existing?.url === url;
    const token = rawToken.trim() || (sameServer ? existing.token : "");
    if (!isAccessToken(token)) throw new Error("请输入有效的访问令牌。");
    const next: Connection = {
      url,
      token,
      deviceId: existing?.deviceId ?? crypto.randomUUID(),
      vaultId: sameServer ? existing.vaultId : null,
    };
    this.busy = true;
    try {
      await this.store.writeConnection(next);
      this.connection = next;
    } finally {
      this.busy = false;
    }
  }

  startSetup(mode: SetupMode): Promise<void> {
    return this.run(mode);
  }

  syncNow(): Promise<void> {
    return this.run();
  }

  private async run(mode?: SetupMode): Promise<void> {
    if (this.busy) {
      new Notice("Personal Sync：正在同步中。");
      return;
    }
    const connection = this.connection;
    if (!connection) {
      new Notice("Personal Sync：请先在插件设置中保存服务器地址和访问令牌。");
      return;
    }

    const lock = new SyncLock(this.app);
    this.syncLock = lock;
    this.busy = true;
    let choose = false;
    try {
      let effectiveMode = mode;
      if (!effectiveMode && !connection.vaultId) {
        const saved = await this.store.readSyncState(connection);
        if (saved?.pending?.etag === null) {
          effectiveMode = "upload";
        } else {
          choose = true;
        }
      }
      if (!choose) {
        if (effectiveMode && connection.vaultId) {
          throw new Error("当前仓库已关联云端，请使用「立即同步」。");
        }

        const key = this.dailySuccessKey();
        if (connection.vaultId && this.lastSuccessRecord(connection)) {
          this.app.saveLocalStorage(key, null);
        }

        lock.open();
        const files = new VaultFiles(this.app);
        const remote = new SyncRemote(connection.url, connection.token, lock.signal);
        const outcome = effectiveMode === "upload"
          ? await setupUpload(connection, this.store, files, remote, lock.signal)
          : effectiveMode === "download"
            ? await setupDownload(connection, this.store, files, remote, lock.signal)
            : await syncVault(connection, this.store, files, remote, lock.signal);

        this.connection = outcome.connection;
        if (!lock.signal.aborted && outcome.connection.vaultId) {
          const { url, deviceId, vaultId } = outcome.connection;
          this.app.saveLocalStorage(key, {
            day: localDate(),
            syncedAt: new Date().toISOString(),
            url,
            deviceId,
            vaultId,
          } satisfies DailySuccessRecord);
        }
        new Notice(`Personal Sync：${outcome.message}`);
      }
    } catch (error) {
      if (lock.signal.aborted) {
        if (!this.unloaded) new Notice("Personal Sync：已取消同步。");
      } else {
        new Notice(`Personal Sync：${error instanceof Error ? error.message : "同步失败。"}`, 10000);
      }
    } finally {
      this.syncLock = undefined;
      this.busy = false;
      lock.close();
    }

    if (choose) {
      this.choice?.close();
      this.choice = new FirstSyncModal(this.app, (direction) => { void this.startSetup(direction); });
      this.choice.open();
    }
  }
}

function addSetupButtons(container: HTMLElement, choose: (mode: SetupMode) => void): ButtonComponent[] {
  const buttons: ButtonComponent[] = [];
  const add = (mode: SetupMode, name: string, desc: string, label: string) => {
    new Setting(container).setClass("personal-sync-action").setName(name).setDesc(desc).addButton((button) => {
      buttons.push(button.setButtonText(label).onClick(() => choose(mode)));
    });
  };
  add("upload", "从这台 Mac 开始", "用本机笔记和附件建立第一份云端副本。", "上传本机笔记");
  add("download", "使用已有云端副本", "把云端笔记和附件下载到本机，保留本机独有文件。", "从云端下载");
  return buttons;
}

class FirstSyncModal extends Modal {
  constructor(app: App, private readonly choose: (mode: SetupMode) => void) {
    super(app);
  }

  onOpen(): void {
    this.titleEl.setText("首次同步");
    addSetupButtons(this.contentEl, (mode) => {
      this.close();
      this.choose(mode);
    });
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

class PersonalSyncSettingTab extends PluginSettingTab {
  private section: "connection" | "backups" = "connection";
  private backupView?: AbortController;

  constructor(private readonly plugin: PersonalSyncPlugin) {
    super(plugin.app, plugin);
  }

  hide(): void {
    this.backupView?.abort();
  }

  display(): void {
    this.hide();
    this.containerEl.empty();
    const page = this.containerEl.createDiv({ cls: "personal-sync-settings" });
    const nav = page.createDiv({
      cls: "personal-sync-tabs",
      attr: { role: "tablist", "aria-label": "Personal Sync" },
    });
    const group = "personal-sync-" + crypto.randomUUID();
    const sections = ["connection", "backups"] as const;
    const tabs = sections.map((section) => {
      const id = group + "-" + section;
      const button = nav.createEl("button", {
        text: section === "connection" ? "同步" : "备份",
        attr: { type: "button", role: "tab", id, "aria-controls": id + "-panel" },
      });
      const panel = page.createDiv({ attr: { role: "tabpanel", id: id + "-panel", "aria-labelledby": id } });
      button.onclick = () => select(section);
      button.onkeydown = (event) => {
        let next: typeof section;
        if (event.key === "Home") next = "connection";
        else if (event.key === "End") next = "backups";
        else if (event.key === "ArrowRight" || event.key === "ArrowLeft") {
          next = section === "connection" ? "backups" : "connection";
        } else return;
        event.preventDefault();
        select(next);
        tabs[sections.indexOf(next)].button.focus();
      };
      return { section, button, panel };
    });

    const select = (section: typeof this.section) => {
      this.section = section;
      for (const tab of tabs) {
        const active = tab.section === section;
        tab.button.setAttribute("aria-selected", String(active));
        tab.button.tabIndex = active ? 0 : -1;
        tab.panel.hidden = !active;
      }
      if (section === "backups") {
        if (this.backupView && !this.backupView.signal.aborted) return;
        this.backupView = new AbortController();
        tabs[1].panel.empty();
        renderBackupSettings(tabs[1].panel, this.plugin.connection, this.backupView.signal, () => {
          select("connection");
          tabs[0].button.focus();
        });
      } else {
        this.hide();
      }
    };

    this.displayConnection(tabs[0].panel);
    select(this.section);
  }

  private displayConnection(panel: HTMLElement, confirmation = ""): void {
    panel.empty();
    const connection = this.plugin.connection;
    const linked = Boolean(connection?.vaultId);
    let url = connection?.url ?? "";
    let token = "";
    let pending = false;
    let urlInput: TextComponent;
    let tokenInput: TextComponent;
    let saveButton: ButtonComponent;
    const actions: ButtonComponent[] = [];

    const updateControls = () => {
      const changed = url.trim() !== (connection?.url ?? "") || Boolean(token.trim());
      urlInput.setDisabled(pending);
      tokenInput.setDisabled(pending);
      saveButton.setDisabled(pending || !changed);
      for (const button of actions) button.setDisabled(pending || changed);
    };

    const summary = new Setting(panel).setClass("personal-sync-summary").setClass("personal-sync-action");
    if (linked && connection) {
      const record = this.plugin.lastSuccessRecord(connection);
      summary.setName("已关联云端").setDesc(`Mac 双向同步 · ${formatSyncTime(record)}`);
      summary.addButton((button) => {
        actions.push(button.setButtonText("立即同步").setCta().onClick(() => transfer(() => this.plugin.syncNow(), button)));
      });
    } else if (connection) {
      summary.setName("首次同步").setDesc("连接设置已保存，请选择笔记来源。");
      actions.push(...addSetupButtons(panel, (mode) => transfer(() => this.plugin.startSetup(mode))));
    } else {
      summary.setName("设置同步").setDesc("保存服务器地址和访问令牌后，即可开始首次同步。");
    }

    panel.createEl("h3", { text: "连接设置", cls: "personal-sync-heading" });
    const fields = panel.createDiv({ cls: "personal-sync-fields" });
    new Setting(fields).setName("服务器地址").addText((input) => {
      urlInput = input;
      input.inputEl.inputMode = "url";
      input.inputEl.autocapitalize = "none";
      input.inputEl.autocomplete = "off";
      input.inputEl.spellcheck = false;
      input.inputEl.setAttribute("aria-label", "服务器地址");
      input.setPlaceholder("https://sync.example.com").setValue(url).onChange((value) => {
        url = value;
        updateControls();
      });
    });
    new Setting(fields).setName("访问令牌").addText((input) => {
      tokenInput = input;
      input.inputEl.type = "password";
      input.inputEl.autocomplete = "off";
      input.inputEl.setAttribute("aria-label", "访问令牌");
      input.setPlaceholder(connection ? "已保存，同一地址可留空" : "粘贴访问令牌").onChange((value) => {
        token = value;
        updateControls();
      });
    });
    const status = panel.createEl("p", { cls: "personal-sync-feedback", text: confirmation, attr: { role: "status" } });
    new Setting(panel).setClass("personal-sync-save").addButton((button) => {
      saveButton = button.setButtonText("保存连接");
      if (!connection) button.setCta();
      button.onClick(async () => {
        pending = true;
        updateControls();
        status.setText("正在保存连接…");
        try {
          await this.plugin.saveConnection(url, token);
          refreshConnection("连接设置已保存。");
        } catch (error) {
          status.setText(error instanceof Error ? error.message : "无法保存连接设置。");
          pending = false;
          updateControls();
        }
      });
    });
    updateControls();

    const refreshConnection = (message?: string) => {
      if (panel.hidden && panel.isConnected) {
        this.display();
        return;
      }
      this.displayConnection(panel, message);
      panel.querySelector<HTMLButtonElement>(".personal-sync-action button, input")?.focus();
    };

    const transfer = async (action: () => Promise<void>, button?: ButtonComponent) => {
      pending = true;
      button?.setButtonText("同步中…");
      updateControls();
      try {
        await action();
      } finally {
        pending = false;
        button?.setButtonText("立即同步");
        updateControls();
      }
      refreshConnection();
    };
  }
}
