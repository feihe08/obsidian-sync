import { Setting, type ButtonComponent } from "obsidian";
import type { BackupEntry } from "../shared/protocol";
import { SyncRemote } from "./remote";
import type { Connection } from "./state";

const backupTime = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Asia/Singapore",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});

export function renderBackupSettings(
  panel: HTMLElement,
  connection: Connection | null,
  signal: AbortSignal,
  openSync: () => void,
): void {
  if (!connection?.vaultId) {
    new Setting(panel).setClass("personal-sync-summary").setClass("personal-sync-action")
      .setName("备份尚未可用").setDesc("完成首次同步后，即可查看或创建云端备份。")
      .addButton((button) => button.setButtonText("前往同步设置").onClick(openSync));
    return;
  }

  const vaultId = connection.vaultId;
  const remote = new SyncRemote(connection.url, connection.token, signal);
  let busy = false;
  let records: BackupEntry[] = [];
  let createButton: ButtonComponent;

  new Setting(panel).setClass("personal-sync-summary").setClass("personal-sync-action")
    .setName("云端备份").setDesc("保存当前云端版本。要备份本机的新改动，请先同步。")
    .addButton((button) => {
      createButton = button.setButtonText("立即备份").setCta().onClick(() => void update(true));
    });

  const feedback = panel.createDiv({ cls: "personal-sync-backup-feedback" });
  const status = feedback.createEl("p", { cls: "personal-sync-feedback", attr: { role: "status" } });
  const retry = feedback.createEl("button", { text: "重新加载", attr: { type: "button" } });
  retry.hidden = true;
  retry.onclick = () => void update(false);

  const heading = panel.createDiv({ cls: "personal-sync-history-heading" });
  heading.createEl("h3", { text: "历史备份", cls: "personal-sync-heading" });
  heading.createSpan({ cls: "setting-item-description", text: "新加坡时间" });
  const empty = panel.createEl("p", { cls: "setting-item-description" });
  const history = panel.createEl("ul", { cls: "personal-sync-history", attr: { role: "list" } });

  function showRecords(): void {
    history.empty();
    empty.setText(records.length ? "" : "还没有备份。点击「立即备份」保存第一份。");
    for (const item of records) {
      const label = item.capturedAt ? backupTime.format(new Date(item.capturedAt)) : item.date;
      const kind = item.kind === "manual" ? "手动备份" : "按日备份";
      const row = history.createEl("li");
      row.createEl("time", { text: label, attr: { datetime: item.capturedAt ?? item.date } });
      row.createSpan({
        cls: "setting-item-description",
        text: item.fileCount === null ? kind : `${kind} · ${item.fileCount} 个文件`,
      });
    }
  }

  async function update(create: boolean): Promise<void> {
    if (busy || signal.aborted) return;
    busy = true;
    createButton.setDisabled(true);
    retry.hidden = true;
    status.setText(create ? "正在创建备份…" : "正在读取备份记录…");
    let confirmation = "";
    try {
      if (create) {
        const backup = await remote.createManualBackup(vaultId);
        if (signal.aborted) return;
        const existing = records.some((item) => item.id === backup.id);
        confirmation = existing ? "当前云端版本已有手动备份。" : "已保存当前云端版本。";
        if (!existing) {
          records = [backup, ...records];
          showRecords();
        }
      }
      const latest = await remote.listBackups(vaultId);
      if (signal.aborted) return;
      records = latest;
      showRecords();
      status.setText(confirmation);
    } catch (error) {
      if (signal.aborted) return;
      const message = error instanceof Error ? error.message : "";
      const failed = create && !confirmation ? "未能确认备份结果。" : "未能读取备份记录。";
      status.setText([confirmation, failed, message].filter(Boolean).join(" "));
      retry.hidden = false;
    } finally {
      busy = false;
      if (!signal.aborted) createButton.setDisabled(false);
    }
  }

  void update(false);
}
