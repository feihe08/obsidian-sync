import { Scope, type App, type EventRef } from "obsidian";

const blockedEvents = ["keydown", "keypress", "keyup", "contextmenu", "dragover", "drop", "paste", "cut"];

function block(event: Event): void {
  event.preventDefault();
  event.stopImmediatePropagation();
}

export class SyncLock {
  private readonly scope = new Scope();
  private readonly controller = new AbortController();
  private readonly dialogs = new Map<Document, HTMLDialogElement>();
  private windowOpen?: EventRef;
  private opened = false;

  constructor(private readonly app: App) {
    this.scope.register(null, null, () => false);
  }

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  open(): void {
    const { keymap, workspace } = this.app;
    keymap.pushScope(this.scope);
    this.opened = true;
    this.windowOpen = workspace.on("window-open", (win) => this.lockDocument(win.doc));
    this.lockDocument(workspace.rootSplit.doc);
    workspace.iterateAllLeaves((leaf) => this.lockDocument(leaf.view.containerEl.ownerDocument));
  }

  abort(): void {
    this.controller.abort();
  }

  close(): void {
    if (!this.opened) return;
    this.opened = false;
    this.controller.abort();
    if (this.windowOpen) this.app.workspace.offref(this.windowOpen);
    this.app.keymap.popScope(this.scope);
    for (const dialog of this.dialogs.values()) {
      dialog.close();
      dialog.remove();
    }
    this.dialogs.clear();
  }

  private lockDocument(document: Document): void {
    const win = document.defaultView;
    if (!win || win.closed || this.dialogs.has(document)) return;

    const dialog = document.createElement("dialog");
    dialog.classList.add("modal", "personal-sync-lock");
    dialog.setAttribute("aria-label", "正在同步");
    dialog.createEl("div", { cls: "modal-title", text: "正在同步笔记库" });
    const desc = dialog.createEl("p", { text: "同步期间暂停编辑，完成后自动恢复。" });
    const actions = dialog.createDiv({ cls: "personal-sync-lock-actions" });
    const cancel = actions.createEl("button", { text: "取消同步", attr: { type: "button" } });
    cancel.onclick = () => {
      cancel.disabled = true;
      desc.setText("正在取消同步…");
      this.abort();
    };
    dialog.addEventListener("cancel", block);
    document.body.append(dialog);
    this.dialogs.set(document, dialog);
    dialog.showModal();

    for (const name of blockedEvents) {
      win.addEventListener(name, block, { capture: true, signal: this.signal });
    }
  }
}
