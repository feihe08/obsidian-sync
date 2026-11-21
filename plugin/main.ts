import { Plugin, PluginSettingTab } from "obsidian";

export default class PersonalSyncPlugin extends Plugin {
  onload(): void {
    this.addSettingTab(new PersonalSyncSettingTab(this.app, this));
  }
}

class PersonalSyncSettingTab extends PluginSettingTab {
  display(): void {
    this.containerEl.empty();
    this.containerEl.createEl("p", {
      text: "Cloudflare sync will be available in a later build.",
    });
  }
}
