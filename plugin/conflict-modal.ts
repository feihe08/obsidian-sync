import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { Modal, Notice, type App } from "obsidian";
import { foldPath, isValidPath } from "../shared/protocol";
import {
  type BinaryConflictItem,
  type ConflictItem,
  type ConflictResolution,
  type FileDirConflictItem,
  type ModifyDeleteConflictItem,
  type PathCaseConflictItem,
  type TextConflictItem,
  conflictLabel,
  conflictTargetPaths,
  hasTargetCollision,
  mimeTypeForPath,
  suggestRenamedPath,
} from "./conflicts";
import {
  type HunkChoice,
  type TextMergePlan,
  type TextSegment,
  assembleMergedText,
  buildTextConflictHunks,
  computeInlineDiff,
  resolveHunkText,
} from "./merge";
import type { StateStore } from "./state";
import { conflictCopyPath } from "./sync";
import type { VaultFiles } from "./vault-files";

type TextViewMode = "side-by-side" | "unified" | "preview";

interface TextItemUiState {
  plan: TextMergePlan | null;
  loading: boolean;
  error: string | null;
  viewMode: TextViewMode;
  showBase: boolean;
  mode: "hunks" | "keep-local" | "keep-remote" | "keep-both";
  hunkChoices: Map<number, HunkChoice>;
  expandedCommon: Set<number>;
  editingHunkId: number | null;
  copyPath: string;
}

interface BinaryItemUiState {
  localBytes: Uint8Array | null;
  remoteBytes: Uint8Array | null;
  loading: boolean;
  action: "keep-local" | "keep-remote" | "keep-both" | null;
  copyPath: string;
}

interface ModifyDeleteUiState {
  modifiedBytes: Uint8Array | null;
  baseBytes: Uint8Array | null;
  diffPlan: TextMergePlan | null;
  loading: boolean;
  action: "keep-modified" | "confirm-delete" | null;
}

interface PathCaseUiState {
  action: "use-remote" | "use-remote-name-keep-local" | "use-local" | "rename-local" | null;
  newLocalPrefix: string;
  updateLinks: boolean;
}

interface FileDirUiState {
  action: "rename-local" | "keep-remote" | "keep-local" | null;
  newLocalPath: string;
  updateLinks: boolean;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatTime(ms: number | null): string {
  if (!ms || !Number.isFinite(ms)) return "未知";
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function kindMeta(item: ConflictItem): { icon: string; badge: string } {
  switch (item.kind) {
    case "text":
      return { icon: "📝", badge: "文本" };
    case "binary":
      if (item.mediaType === "image") return { icon: "🖼️", badge: "图片" };
      if (item.mediaType === "audio") return { icon: "🎵", badge: "音频" };
      if (item.mediaType === "video") return { icon: "🎬", badge: "视频" };
      return { icon: "📦", badge: "文件" };
    case "modify-delete":
      return { icon: "🗑️", badge: "删改" };
    case "path-case":
      return { icon: "🔤", badge: "大小写" };
    case "file-dir":
      return { icon: "📁", badge: "目录" };
  }
}

function resolutionSummary(res: ConflictResolution | undefined): string {
  if (!res) return "待决定";
  switch (res.kind) {
    case "text":
      if (res.action === "keep-local") return "采用本机";
      if (res.action === "keep-remote") return "采用云端";
      if (res.action === "keep-both") return "保留两份";
      return "逐块合并";
    case "binary":
      if (res.action === "keep-local") return "保留本机";
      if (res.action === "keep-remote") return "保留云端";
      return "两者都保留";
    case "modify-delete":
      return res.action === "keep-modified" ? "保留修改版" : "确认删除";
    case "path-case":
      if (res.action === "use-remote") return "采用云端名";
      if (res.action === "use-remote-name-keep-local") return "云端名+本机内容";
      if (res.action === "use-local") return "采用本机名";
      return "重命名保留两者";
    case "file-dir":
      if (res.action === "rename-local") return "重命名保留两者";
      if (res.action === "keep-remote") return "保留云端";
      return "保留本机";
  }
}

export class ConflictResolutionModal extends Modal {
  private selectedId: string;
  private readonly resolutions = new Map<string, ConflictResolution>();
  private readonly textStates = new Map<string, TextItemUiState>();
  private readonly binaryStates = new Map<string, BinaryItemUiState>();
  private readonly modDelStates = new Map<string, ModifyDeleteUiState>();
  private readonly pathCaseStates = new Map<string, PathCaseUiState>();
  private readonly fileDirStates = new Map<string, FileDirUiState>();
  private readonly objectUrls: string[] = [];
  private readonly tempDirs: string[] = [];
  private existingPaths: string[] = [];
  private occupiedFolded = new Set<string>();
  private applying = false;
  private closed = false;

  private headerProgressEl!: HTMLElement;
  private listEl!: HTMLElement;
  private detailEl!: HTMLElement;
  private applyBtn!: HTMLButtonElement;
  private footerHintEl!: HTMLElement;

  constructor(
    app: App,
    private readonly items: ConflictItem[],
    private readonly store: StateStore,
    private readonly files: VaultFiles,
    private readonly onApply: (resolutions: Map<string, ConflictResolution>) => Promise<boolean>,
  ) {
    super(app);
    this.selectedId = items[0]?.id ?? "";
  }

  async onOpen(): Promise<void> {
    this.modalEl.addClass("personal-sync-conflict-modal");
    this.contentEl.empty();

    try {
      this.existingPaths = await this.files.listPaths();
    } catch {
      this.existingPaths = [];
    }
    this.occupiedFolded = new Set(this.existingPaths.map(foldPath));
    for (const item of this.items) {
      if (item.kind === "path-case" || item.kind === "file-dir") {
        for (const r of item.remoteEntries) this.occupiedFolded.add(foldPath(r.path));
      } else {
        this.occupiedFolded.add(foldPath(item.path));
      }
    }

    // Header
    const header = this.contentEl.createDiv({ cls: "ps-conflict-header" });
    const titleWrap = header.createDiv({ cls: "ps-conflict-title-wrap" });
    titleWrap.createEl("h2", { text: "解决同步冲突" });
    this.headerProgressEl = titleWrap.createSpan({ cls: "ps-conflict-progress" });

    const batchWrap = header.createDiv({ cls: "ps-conflict-batch" });
    const allLocalBtn = batchWrap.createEl("button", { text: "全部选本机", attr: { type: "button" } });
    allLocalBtn.onclick = () => this.applyBatch("local");
    const allRemoteBtn = batchWrap.createEl("button", { text: "全部选云端", attr: { type: "button" } });
    allRemoteBtn.onclick = () => this.applyBatch("remote");

    // Body (two-pane)
    const body = this.contentEl.createDiv({ cls: "ps-conflict-body" });
    this.listEl = body.createDiv({ cls: "ps-conflict-list", attr: { role: "listbox", "aria-label": "待解决冲突列表" } });
    this.detailEl = body.createDiv({ cls: "ps-conflict-detail" });

    // Footer
    const footer = this.contentEl.createDiv({ cls: "ps-conflict-footer" });
    this.footerHintEl = footer.createSpan({ cls: "ps-conflict-footer-hint" });
    const footerBtns = footer.createDiv({ cls: "ps-conflict-footer-actions" });
    const laterBtn = footerBtns.createEl("button", { text: "稍后处理", attr: { type: "button" } });
    laterBtn.onclick = () => this.close();
    this.applyBtn = footerBtns.createEl("button", {
      text: "应用并同步",
      cls: "mod-cta",
      attr: { type: "button" },
    });
    this.applyBtn.onclick = () => { void this.handleApply(); };

    this.renderChrome();
    await this.renderSelectedDetail();
  }

  onClose(): void {
    this.closed = true;
    for (const url of this.objectUrls) URL.revokeObjectURL(url);
    this.objectUrls.length = 0;
    for (const dir of this.tempDirs) void rm(dir, { recursive: true, force: true });
    this.tempDirs.length = 0;
    this.contentEl.empty();
  }

  private createBlobUrl(bytes: Uint8Array, path: string): string {
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const url = URL.createObjectURL(new Blob([copy], { type: mimeTypeForPath(path) }));
    this.objectUrls.push(url);
    return url;
  }

  private async openExternally(bytes: Uint8Array, path: string): Promise<void> {
    try {
      const dir = await mkdtemp(join(tmpdir(), "personal-sync-preview-"));
      this.tempDirs.push(dir);
      const target = join(dir, basename(path));
      await writeFile(target, bytes, { mode: 0o600 });
      const child = spawn("/usr/bin/open", [target], { stdio: "ignore", detached: true });
      child.unref();
    } catch {
      new Notice("无法调用系统应用预览此文件。");
    }
  }

  private applyBatch(side: "local" | "remote"): void {
    for (const item of this.items) {
      if (item.kind === "text") {
        const st = this.getTextState(item);
        st.mode = side === "local" ? "keep-local" : "keep-remote";
        st.editingHunkId = null;
        if (st.plan) {
          for (const seg of st.plan.segments) {
            if (seg.kind === "conflict") st.hunkChoices.set(seg.id, { mode: side });
          }
        }
        this.resolutions.set(item.id, { kind: "text", action: side === "local" ? "keep-local" : "keep-remote" });
      } else if (item.kind === "binary") {
        const st = this.getBinaryState(item);
        st.action = side === "local" ? "keep-local" : "keep-remote";
        this.resolutions.set(item.id, { kind: "binary", action: st.action });
      } else if (item.kind === "modify-delete") {
        const st = this.getModDelState(item);
        const keep = side === "local"
          ? item.direction === "local-edited-remote-deleted"
          : item.direction === "remote-edited-local-deleted";
        st.action = keep ? "keep-modified" : "confirm-delete";
        this.resolutions.set(item.id, { kind: "modify-delete", action: st.action });
      } else if (item.kind === "path-case") {
        const st = this.getPathCaseState(item);
        st.action = side === "local" ? "use-local" : "use-remote";
        this.resolutions.set(
          item.id,
          side === "local"
            ? { kind: "path-case", action: "use-local" }
            : { kind: "path-case", action: "use-remote", updateLinks: st.updateLinks },
        );
      } else if (item.kind === "file-dir") {
        const st = this.getFileDirState(item);
        st.action = side === "local" ? "keep-local" : "keep-remote";
        this.resolutions.set(item.id, { kind: "file-dir", action: st.action });
      }
    }
    this.renderChrome();
    void this.renderSelectedDetail();
  }

  private async handleApply(): Promise<void> {
    if (this.applying || this.resolutions.size === 0) return;
    this.applying = true;
    this.applyBtn.disabled = true;
    this.applyBtn.setText("正在应用并同步…");
    try {
      const shouldClose = await this.onApply(new Map(this.resolutions));
      if (shouldClose && !this.closed) this.close();
    } finally {
      this.applying = false;
      if (!this.closed) this.renderChrome();
    }
  }

  private renderChrome(): void {
    const resolvedCount = this.resolutions.size;
    const total = this.items.length;
    this.headerProgressEl.setText(`已决定 ${resolvedCount} / ${total}`);

    this.listEl.empty();
    for (const item of this.items) {
      const meta = kindMeta(item);
      const res = this.resolutions.get(item.id);
      const row = this.listEl.createEl("button", {
        cls: "ps-conflict-list-item",
        attr: {
          type: "button",
          role: "option",
          "aria-selected": String(item.id === this.selectedId),
          title: conflictLabel(item),
        },
      });
      if (item.id === this.selectedId) row.addClass("is-selected");
      if (res) row.addClass("is-resolved");

      const top = row.createDiv({ cls: "ps-conflict-list-top" });
      top.createSpan({ cls: "ps-conflict-badge", text: `${meta.icon} ${meta.badge}` });
      top.createSpan({
        cls: res ? "ps-conflict-status is-done" : "ps-conflict-status",
        text: res ? `✓ ${resolutionSummary(res)}` : "待决定",
      });
      row.createDiv({ cls: "ps-conflict-list-path", text: conflictLabel(item) });

      row.onclick = () => {
        if (this.selectedId === item.id) return;
        this.selectedId = item.id;
        this.renderChrome();
        void this.renderSelectedDetail();
      };
    }

    this.applyBtn.disabled = this.applying || resolvedCount === 0;
    this.applyBtn.setText(
      resolvedCount === total
        ? `应用全部方案并同步 (${resolvedCount}/${total})`
        : `应用已决定项并同步 (${resolvedCount}/${total})`,
    );
    this.footerHintEl.setText(
      resolvedCount === 0
        ? "决策期间不会修改任何笔记文件；点击右侧应用后才落盘并同步。"
        : "被覆盖或移除的本地原件会自动备份到恢复区保留 14 天。",
    );
  }

  private renderBacklinksBanner(container: HTMLElement, item: ConflictItem): void {
    const backlinks = this.files.getBacklinks(conflictTargetPaths(item));
    if (backlinks.length === 0) return;
    const details = container.createEl("details", { cls: "ps-backlinks-banner" });
    details.createEl("summary", { text: `🔗 有 ${backlinks.length} 篇笔记引用了此文件（点击查看受影响笔记）` });
    const ul = details.createEl("ul");
    for (const source of backlinks) {
      ul.createEl("li", { text: source });
    }
  }

  private async renderSelectedDetail(): Promise<void> {
    const item = this.items.find((i) => i.id === this.selectedId);
    this.detailEl.empty();
    if (!item) return;

    const head = this.detailEl.createDiv({ cls: "ps-detail-head" });
    const meta = kindMeta(item);
    head.createEl("h3", { text: `${meta.icon} ${conflictLabel(item)}` });
    this.renderBacklinksBanner(this.detailEl, item);

    switch (item.kind) {
      case "text":
        await this.renderTextDetail(item);
        break;
      case "binary":
        await this.renderBinaryDetail(item);
        break;
      case "modify-delete":
        await this.renderModifyDeleteDetail(item);
        break;
      case "path-case":
        this.renderPathCaseDetail(item);
        break;
      case "file-dir":
        this.renderFileDirDetail(item);
        break;
    }
  }

  // --- Text Conflict View ---

  private getTextState(item: TextConflictItem): TextItemUiState {
    let st = this.textStates.get(item.id);
    if (!st) {
      st = {
        plan: null,
        loading: false,
        error: null,
        viewMode: "side-by-side",
        showBase: false,
        mode: "hunks",
        hunkChoices: new Map(),
        expandedCommon: new Set(),
        editingHunkId: null,
        copyPath: conflictCopyPath(item.path, new Set(this.occupiedFolded)),
      };
      this.textStates.set(item.id, st);
    }
    return st;
  }

  private syncTextResolution(item: TextConflictItem, st: TextItemUiState): void {
    if (st.mode === "keep-local") {
      this.resolutions.set(item.id, { kind: "text", action: "keep-local" });
      return;
    }
    if (st.mode === "keep-remote") {
      this.resolutions.set(item.id, { kind: "text", action: "keep-remote" });
      return;
    }
    if (st.mode === "keep-both") {
      const target = st.copyPath.trim();
      if (this.validateTargetPath(target) === null) {
        this.resolutions.set(item.id, { kind: "text", action: "keep-both", copyPath: target });
      } else {
        this.resolutions.delete(item.id);
      }
      return;
    }
    if (!st.plan) {
      this.resolutions.delete(item.id);
      return;
    }
    const conflictSegs = st.plan.segments.filter(
      (s): s is Extract<TextSegment, { kind: "conflict" }> => s.kind === "conflict",
    );
    if (conflictSegs.length === 0) {
      const bytes = assembleMergedText(st.plan, st.hunkChoices);
      this.resolutions.set(item.id, { kind: "text", action: "merged", bytes });
      return;
    }
    if (conflictSegs.every((s) => st.hunkChoices.has(s.id))) {
      const bytes = assembleMergedText(st.plan, st.hunkChoices);
      this.resolutions.set(item.id, { kind: "text", action: "merged", bytes });
    } else {
      this.resolutions.delete(item.id);
    }
  }

  private async renderTextDetail(item: TextConflictItem): Promise<void> {
    const st = this.getTextState(item);
    if (!st.plan && !st.loading && !st.error) {
      st.loading = true;
      const loadingEl = this.detailEl.createDiv({ cls: "ps-loading", text: "正在计算文本冲突块…" });
      try {
        const [localBytes, remoteBytes, baseBytes] = await Promise.all([
          this.files.readFile(item.path),
          this.store.readConflictBlob(item.remoteEntry.hash),
          item.baseEntry ? this.store.readConflictBlob(item.baseEntry.hash) : Promise.resolve(null),
        ]);
        if (!localBytes || !remoteBytes) {
          st.error = "找不到本地文件或云端冲突缓存，请关闭弹窗并重新同步。";
        } else {
          st.plan = await buildTextConflictHunks(localBytes, remoteBytes, baseBytes);
          if (st.mode === "keep-local" || st.mode === "keep-remote") {
            const side = st.mode === "keep-local" ? "local" : "remote";
            for (const seg of st.plan.segments) {
              if (seg.kind === "conflict") st.hunkChoices.set(seg.id, { mode: side });
            }
          }
          this.syncTextResolution(item, st);
        }
      } catch (err) {
        st.error = err instanceof Error ? err.message : "解析文本冲突失败。";
      } finally {
        st.loading = false;
        loadingEl.remove();
      }
      if (this.closed || this.selectedId !== item.id) return;
      this.renderChrome();
    }

    if (st.error) {
      this.detailEl.createDiv({ cls: "ps-error-box", text: st.error });
      return;
    }
    const plan = st.plan;
    if (!plan) return;

    // Toolbar
    const toolbar = this.detailEl.createDiv({ cls: "ps-text-toolbar" });
    const viewGroup = toolbar.createDiv({ cls: "ps-segmented" });
    const views: Array<{ id: TextViewMode; label: string }> = [
      { id: "side-by-side", label: "并排对比" },
      { id: "unified", label: "统一视图" },
      { id: "preview", label: "结果预览" },
    ];
    for (const v of views) {
      const btn = viewGroup.createEl("button", { text: v.label, attr: { type: "button" } });
      if (st.mode !== "keep-both" && st.viewMode === v.id) btn.addClass("is-active");
      btn.onclick = () => {
        if (st.mode === "keep-both") st.mode = "hunks";
        st.viewMode = v.id;
        this.syncTextResolution(item, st);
        this.renderChrome();
        void this.renderSelectedDetail();
      };
    }

    if (plan.hasBase) {
      const baseLabel = toolbar.createEl("label", { cls: "ps-checkbox-label" });
      const cb = baseLabel.createEl("input", { attr: { type: "checkbox" } });
      cb.checked = st.showBase;
      cb.onchange = () => {
        st.showBase = cb.checked;
        void this.renderSelectedDetail();
      };
      baseLabel.appendText(" 显示共同祖先 (Base)");
    }

    const quickGroup = toolbar.createDiv({ cls: "ps-quick-actions" });
    const setAll = (side: "local" | "remote") => {
      st.mode = side === "local" ? "keep-local" : "keep-remote";
      st.editingHunkId = null;
      for (const seg of plan.segments) {
        if (seg.kind === "conflict") st.hunkChoices.set(seg.id, { mode: side });
      }
      this.syncTextResolution(item, st);
      this.renderChrome();
      void this.renderSelectedDetail();
    };
    const btnLocal = quickGroup.createEl("button", { text: "全选本机", attr: { type: "button" } });
    if (st.mode === "keep-local") btnLocal.addClass("is-active");
    btnLocal.onclick = () => setAll("local");

    const btnRemote = quickGroup.createEl("button", { text: "全选云端", attr: { type: "button" } });
    if (st.mode === "keep-remote") btnRemote.addClass("is-active");
    btnRemote.onclick = () => setAll("remote");

    const btnBoth = quickGroup.createEl("button", { text: "另存为两份", attr: { type: "button" } });
    if (st.mode === "keep-both") btnBoth.addClass("is-active");
    btnBoth.onclick = () => {
      st.mode = "keep-both";
      st.editingHunkId = null;
      this.syncTextResolution(item, st);
      this.renderChrome();
      void this.renderSelectedDetail();
    };

    if (st.mode === "keep-both") {
      this.renderKeepBothBox(this.detailEl, st.copyPath, (next) => {
        st.copyPath = next;
        this.syncTextResolution(item, st);
        this.renderChrome();
      });
      return;
    }

    if (st.viewMode === "preview") {
      this.renderTextPreview(this.detailEl, plan, st.hunkChoices);
      return;
    }

    const body = this.detailEl.createDiv({ cls: "ps-hunks-container" });
    if (plan.conflictCount === 0) {
      body.createDiv({
        cls: "ps-info-box",
        text: "Git 三方合并未检测到重叠行冲突（可能仅换行符差异），可直接应用合并结果。",
      });
    }

    plan.segments.forEach((seg, segIndex) => {
      if (seg.kind === "common") {
        this.renderCommonSegment(body, seg.text, segIndex, st.expandedCommon, () => {
          st.expandedCommon.add(segIndex);
          void this.renderSelectedDetail();
        });
      } else {
        this.renderConflictHunk(body, item, seg, st);
      }
    });
  }

  private renderCommonSegment(
    container: HTMLElement,
    text: string,
    index: number,
    expanded: Set<number>,
    onExpand: () => void,
  ): void {
    const lines = text.endsWith("\n") ? text.slice(0, -1).split("\n") : text.split("\n");
    const block = container.createDiv({ cls: "ps-common-block" });
    if (lines.length <= 6 || expanded.has(index)) {
      block.createEl("pre", { text: lines.join("\n") });
      return;
    }
    block.createEl("pre", { text: lines.slice(0, 2).join("\n") });
    const expandBtn = block.createEl("button", {
      cls: "ps-expand-context",
      text: `⋯ 展开中间 ${lines.length - 4} 行未冲突内容 ⋯`,
      attr: { type: "button" },
    });
    expandBtn.onclick = onExpand;
    block.createEl("pre", { text: lines.slice(-2).join("\n") });
  }

  private renderConflictHunk(
    container: HTMLElement,
    item: TextConflictItem,
    seg: Extract<TextSegment, { kind: "conflict" }>,
    st: TextItemUiState,
  ): void {
    const choice = st.hunkChoices.get(seg.id);
    const card = container.createDiv({ cls: "ps-hunk-card" });
    if (choice) card.addClass("is-resolved");

    const cardHead = card.createDiv({ cls: "ps-hunk-head" });
    cardHead.createSpan({ cls: "ps-hunk-title", text: `冲突块 #${seg.id}` });

    const actions = cardHead.createDiv({ cls: "ps-hunk-actions" });
    const pick = (next: HunkChoice) => {
      st.mode = "hunks";
      st.hunkChoices.set(seg.id, next);
      if (next.mode !== "custom") st.editingHunkId = null;
      this.syncTextResolution(item, st);
      this.renderChrome();
      void this.renderSelectedDetail();
    };

    const buttons: Array<{ mode: HunkChoice["mode"]; label: string; make: () => HunkChoice }> = [
      { mode: "local", label: "选本机", make: () => ({ mode: "local" }) },
      { mode: "remote", label: "选云端", make: () => ({ mode: "remote" }) },
      { mode: "both-local-first", label: "本机+云端", make: () => ({ mode: "both-local-first" }) },
      { mode: "both-remote-first", label: "云端+本机", make: () => ({ mode: "both-remote-first" }) },
    ];
    for (const spec of buttons) {
      const btn = actions.createEl("button", { text: spec.label, attr: { type: "button" } });
      if (choice?.mode === spec.mode) btn.addClass("is-active");
      btn.onclick = () => pick(spec.make());
    }

    const editBtn = actions.createEl("button", {
      text: st.editingHunkId === seg.id ? "完成编辑" : "手动编辑",
      attr: { type: "button" },
    });
    if (choice?.mode === "custom" || st.editingHunkId === seg.id) editBtn.addClass("is-active");
    editBtn.onclick = () => {
      if (st.editingHunkId === seg.id) {
        st.editingHunkId = null;
      } else {
        st.editingHunkId = seg.id;
        st.mode = "hunks";
        if (!choice || choice.mode !== "custom") {
          const seed = choice ? resolveHunkText(seg, choice) : resolveHunkText(seg, { mode: "both-local-first" });
          st.hunkChoices.set(seg.id, { mode: "custom", text: seed });
          this.syncTextResolution(item, st);
          this.renderChrome();
        }
      }
      void this.renderSelectedDetail();
    };

    if (st.showBase && seg.base !== null) {
      const baseBox = card.createDiv({ cls: "ps-hunk-base" });
      baseBox.createDiv({ cls: "ps-hunk-pane-label", text: "共同祖先 (Base)" });
      baseBox.createEl("pre", { text: seg.base || "（空）" });
    }

    if (st.editingHunkId === seg.id) {
      const hadTrailingNl = seg.local.endsWith("\n") || seg.remote.endsWith("\n");
      const currentText = choice?.mode === "custom" ? choice.text : "";
      const displayVal = hadTrailingNl && currentText.endsWith("\n") ? currentText.slice(0, -1) : currentText;
      const editorWrap = card.createDiv({ cls: "ps-hunk-editor" });
      editorWrap.createDiv({ cls: "ps-hunk-pane-label", text: "编辑此冲突块的最终内容（不影响原笔记，点击底部「应用并同步」后生效）" });
      const textarea = editorWrap.createEl("textarea", { cls: "ps-hunk-textarea" });
      textarea.value = displayVal;
      textarea.rows = Math.min(18, Math.max(4, displayVal.split("\n").length + 1));
      textarea.oninput = () => {
        const nextVal = hadTrailingNl && textarea.value.length > 0 ? textarea.value + "\n" : textarea.value;
        st.hunkChoices.set(seg.id, { mode: "custom", text: nextVal });
        this.syncTextResolution(item, st);
        this.renderChrome();
      };
      return;
    }

    const { localSpans, remoteSpans } = computeInlineDiff(seg.local, seg.remote);
    const renderSpans = (pre: HTMLElement, spans: ReturnType<typeof computeInlineDiff>["localSpans"], emptyLabel: string, hlClass: string) => {
      if (spans.length === 0) {
        pre.createSpan({ cls: "ps-diff-empty", text: emptyLabel });
        return;
      }
      for (const span of spans) {
        if (span.changed) pre.createSpan({ cls: hlClass, text: span.text });
        else pre.appendText(span.text);
      }
    };

    if (st.viewMode === "side-by-side") {
      const grid = card.createDiv({ cls: "ps-hunk-sbs" });
      const left = grid.createDiv({ cls: "ps-hunk-pane ps-pane-local" });
      if (choice?.mode === "local" || choice?.mode === "both-local-first" || choice?.mode === "both-remote-first") {
        left.addClass("is-picked");
      }
      left.createDiv({ cls: "ps-hunk-pane-label", text: "本机 (Ours)" });
      const leftPre = left.createEl("pre");
      renderSpans(leftPre, localSpans, "（本机此处无内容）", "ps-hl-del");

      const right = grid.createDiv({ cls: "ps-hunk-pane ps-pane-remote" });
      if (choice?.mode === "remote" || choice?.mode === "both-local-first" || choice?.mode === "both-remote-first") {
        right.addClass("is-picked");
      }
      right.createDiv({ cls: "ps-hunk-pane-label", text: "云端 (Theirs)" });
      const rightPre = right.createEl("pre");
      renderSpans(rightPre, remoteSpans, "（云端此处无内容）", "ps-hl-add");
    } else {
      const unified = card.createDiv({ cls: "ps-hunk-unified" });
      const loc = unified.createDiv({ cls: "ps-hunk-pane ps-pane-local" });
      if (choice?.mode === "local" || choice?.mode === "both-local-first" || choice?.mode === "both-remote-first") {
        loc.addClass("is-picked");
      }
      loc.createDiv({ cls: "ps-hunk-pane-label", text: "− 本机 (Ours)" });
      renderSpans(loc.createEl("pre"), localSpans, "（本机此处无内容）", "ps-hl-del");

      const rem = unified.createDiv({ cls: "ps-hunk-pane ps-pane-remote" });
      if (choice?.mode === "remote" || choice?.mode === "both-local-first" || choice?.mode === "both-remote-first") {
        rem.addClass("is-picked");
      }
      rem.createDiv({ cls: "ps-hunk-pane-label", text: "+ 云端 (Theirs)" });
      renderSpans(rem.createEl("pre"), remoteSpans, "（云端此处无内容）", "ps-hl-add");
    }

    if (choice?.mode === "custom") {
      const customBox = card.createDiv({ cls: "ps-hunk-custom-preview" });
      customBox.createDiv({ cls: "ps-hunk-pane-label", text: "✓ 已手动编辑此块（最终内容）" });
      customBox.createEl("pre", { text: choice.text || "（空）" });
    }
  }

  private renderTextPreview(
    container: HTMLElement,
    plan: TextMergePlan,
    choices: ReadonlyMap<number, HunkChoice>,
  ): void {
    const pre = container.createEl("pre", { cls: "ps-text-preview" });
    for (const seg of plan.segments) {
      if (seg.kind === "common") {
        pre.appendText(seg.text);
      } else {
        const choice = choices.get(seg.id);
        if (choice) {
          pre.createSpan({ cls: "ps-preview-resolved", text: resolveHunkText(seg, choice) });
        } else {
          pre.createSpan({ cls: "ps-preview-unresolved", text: `[ 冲突块 #${seg.id} 尚未选择 ]\n` });
        }
      }
    }
  }

  // --- Binary Conflict View ---

  private getBinaryState(item: BinaryConflictItem): BinaryItemUiState {
    let st = this.binaryStates.get(item.id);
    if (!st) {
      st = {
        localBytes: null,
        remoteBytes: null,
        loading: false,
        action: null,
        copyPath: conflictCopyPath(item.path, new Set(this.occupiedFolded)),
      };
      this.binaryStates.set(item.id, st);
    }
    return st;
  }

  private async renderBinaryDetail(item: BinaryConflictItem): Promise<void> {
    const st = this.getBinaryState(item);
    if (!st.localBytes && !st.loading) {
      st.loading = true;
      const loadingEl = this.detailEl.createDiv({ cls: "ps-loading", text: "正在加载文件预览…" });
      try {
        [st.localBytes, st.remoteBytes] = await Promise.all([
          this.files.readFile(item.path),
          this.store.readConflictBlob(item.remoteEntry.hash),
        ]);
      } finally {
        st.loading = false;
        loadingEl.remove();
      }
      if (this.closed || this.selectedId !== item.id) return;
    }

    const grid = this.detailEl.createDiv({ cls: "ps-binary-grid" });
    this.renderMediaCard(grid, "本机版本", item.path, item.mediaType, st.localBytes, item.localEntry.size, item.localEntry.hash, item.localMtimeMs, st.action === "keep-local");
    this.renderMediaCard(grid, "云端版本", item.path, item.mediaType, st.remoteBytes, item.remoteEntry.size, item.remoteEntry.hash, null, st.action === "keep-remote");

    const choices = this.detailEl.createDiv({ cls: "ps-choice-bar" });
    const pick = (action: "keep-local" | "keep-remote" | "keep-both") => {
      st.action = action;
      if (action === "keep-both") {
        const target = st.copyPath.trim();
        if (this.validateTargetPath(target) === null) {
          this.resolutions.set(item.id, { kind: "binary", action: "keep-both", copyPath: target });
        } else {
          this.resolutions.delete(item.id);
        }
      } else {
        this.resolutions.set(item.id, { kind: "binary", action });
      }
      this.renderChrome();
      void this.renderSelectedDetail();
    };

    for (const [act, label] of [
      ["keep-local", "保留本机版本"],
      ["keep-remote", "保留云端版本"],
      ["keep-both", "两者都保留"],
    ] as const) {
      const btn = choices.createEl("button", { text: label, attr: { type: "button" } });
      if (st.action === act) btn.addClass("is-active");
      btn.onclick = () => pick(act);
    }

    if (st.action === "keep-both") {
      this.renderKeepBothBox(this.detailEl, st.copyPath, (next) => {
        st.copyPath = next;
        if (this.validateTargetPath(next.trim()) === null) {
          this.resolutions.set(item.id, { kind: "binary", action: "keep-both", copyPath: next.trim() });
        } else {
          this.resolutions.delete(item.id);
        }
        this.renderChrome();
      });
    }
  }

  private renderMediaCard(
    container: HTMLElement,
    title: string,
    path: string,
    mediaType: BinaryConflictItem["mediaType"],
    bytes: Uint8Array | null,
    size: number,
    hash: string,
    mtimeMs: number | null,
    picked: boolean,
  ): void {
    const card = container.createDiv({ cls: "ps-media-card" });
    if (picked) card.addClass("is-picked");
    card.createEl("h4", { text: title });

    const meta = card.createDiv({ cls: "ps-media-meta" });
    meta.createSpan({ text: `大小：${formatBytes(size)}` });
    if (mtimeMs !== null) meta.createSpan({ text: `修改时间：${formatTime(mtimeMs)}` });
    meta.createSpan({ text: `指纹：${hash.slice(0, 8)}` });

    const preview = card.createDiv({ cls: "ps-media-preview" });
    if (!bytes) {
      preview.createDiv({ cls: "ps-error-box", text: "未能读取文件数据。" });
      return;
    }

    if (mediaType === "image") {
      const img = preview.createEl("img", { attr: { src: this.createBlobUrl(bytes, path), alt: title } });
      const dim = card.createDiv({ cls: "ps-media-dim" });
      img.onload = () => {
        if (img.naturalWidth && img.naturalHeight) {
          dim.setText(`分辨率：${img.naturalWidth} × ${img.naturalHeight} px`);
        }
      };
    } else if (mediaType === "audio") {
      const audio = preview.createEl("audio", { attr: { controls: "true", src: this.createBlobUrl(bytes, path) } });
      audio.preload = "metadata";
    } else if (mediaType === "video") {
      const video = preview.createEl("video", { attr: { controls: "true", muted: "true", src: this.createBlobUrl(bytes, path) } });
      video.preload = "metadata";
    } else {
      preview.createDiv({ cls: "ps-other-file-icon", text: basename(path) });
      const openBtn = preview.createEl("button", { text: "用系统应用预览", attr: { type: "button" } });
      openBtn.onclick = () => { void this.openExternally(bytes, path); };
    }
  }

  // --- Modify vs Delete View ---

  private getModDelState(item: ModifyDeleteConflictItem): ModifyDeleteUiState {
    let st = this.modDelStates.get(item.id);
    if (!st) {
      st = { modifiedBytes: null, baseBytes: null, diffPlan: null, loading: false, action: null };
      this.modDelStates.set(item.id, st);
    }
    return st;
  }

  private async renderModifyDeleteDetail(item: ModifyDeleteConflictItem): Promise<void> {
    const st = this.getModDelState(item);
    const localEdited = item.direction === "local-edited-remote-deleted";

    this.detailEl.createDiv({
      cls: "ps-info-box",
      text: localEdited
        ? "本机修改了此文件，但云端（另一台设备）已将其删除。请选择保留本机修改版，或确认删除。"
        : "云端（另一台设备）修改了此文件，但本机已将其删除。请选择恢复并保留云端修改版，或确认从云端删除。",
    });

    if (!st.modifiedBytes && !st.loading) {
      st.loading = true;
      const loadingEl = this.detailEl.createDiv({ cls: "ps-loading", text: "正在加载修改内容预览…" });
      try {
        const [modBytes, baseBytes] = await Promise.all([
          localEdited ? this.files.readFile(item.path) : this.store.readConflictBlob(item.modifiedEntry.hash),
          this.store.readConflictBlob(item.baseEntry.hash),
        ]);
        st.modifiedBytes = modBytes;
        st.baseBytes = baseBytes;
        if (item.isText && modBytes && baseBytes) {
          st.diffPlan = await buildTextConflictHunks(baseBytes, modBytes, null);
        }
      } finally {
        st.loading = false;
        loadingEl.remove();
      }
      if (this.closed || this.selectedId !== item.id) return;
    }

    if (item.isText && st.diffPlan) {
      const diffBox = this.detailEl.createDiv({ cls: "ps-moddel-diff" });
      diffBox.createDiv({ cls: "ps-hunk-pane-label", text: "相对于上次同步版本的改动（左：删除前的旧版 / 右：修改后的新版）" });
      for (const seg of st.diffPlan.segments) {
        if (seg.kind === "common") {
          const lines = seg.text.endsWith("\n") ? seg.text.slice(0, -1).split("\n") : seg.text.split("\n");
          const pre = diffBox.createEl("pre", { cls: "ps-common-mini" });
          pre.setText(lines.length > 4 ? [...lines.slice(0, 2), `⋯（略去 ${lines.length - 4} 行）⋯`, ...lines.slice(-2)].join("\n") : lines.join("\n"));
        } else {
          const grid = diffBox.createDiv({ cls: "ps-hunk-sbs" });
          const left = grid.createDiv({ cls: "ps-hunk-pane ps-pane-local" });
          left.createDiv({ cls: "ps-hunk-pane-label", text: "删除前的旧版" });
          left.createEl("pre", { text: seg.local || "（无）" });
          const right = grid.createDiv({ cls: "ps-hunk-pane ps-pane-remote" });
          right.createDiv({ cls: "ps-hunk-pane-label", text: localEdited ? "本机修改版" : "云端修改版" });
          right.createEl("pre", { text: seg.remote || "（无）" });
        }
      }
    } else if (item.isText && st.modifiedBytes) {
      const box = this.detailEl.createDiv({ cls: "ps-moddel-diff" });
      box.createDiv({ cls: "ps-hunk-pane-label", text: localEdited ? "本机修改后的文本内容" : "云端修改后的文本内容" });
      box.createEl("pre", { cls: "ps-text-preview", text: new TextDecoder("utf-8").decode(st.modifiedBytes) });
    } else {
      const single = this.detailEl.createDiv({ cls: "ps-binary-single" });
      this.renderMediaCard(
        single,
        localEdited ? "本机修改后的版本" : "云端修改后的版本",
        item.path,
        item.mediaType,
        st.modifiedBytes,
        item.modifiedEntry.size,
        item.modifiedEntry.hash,
        item.localMtimeMs,
        st.action === "keep-modified",
      );
    }

    const choices = this.detailEl.createDiv({ cls: "ps-choice-bar" });
    const pick = (action: "keep-modified" | "confirm-delete") => {
      st.action = action;
      this.resolutions.set(item.id, { kind: "modify-delete", action });
      this.renderChrome();
      void this.renderSelectedDetail();
    };
    const keepBtn = choices.createEl("button", {
      text: localEdited ? "保留本机修改版（重新上传）" : "恢复并保留云端修改版",
      attr: { type: "button" },
    });
    if (st.action === "keep-modified") keepBtn.addClass("is-active");
    keepBtn.onclick = () => pick("keep-modified");

    const delBtn = choices.createEl("button", {
      text: localEdited ? "确认删除（本机原件移入恢复区）" : "确认删除（从云端移除）",
      cls: "mod-warning",
      attr: { type: "button" },
    });
    if (st.action === "confirm-delete") delBtn.addClass("is-active");
    delBtn.onclick = () => pick("confirm-delete");
  }

  // --- Path-Case Conflict View ---

  private getPathCaseState(item: PathCaseConflictItem): PathCaseUiState {
    let st = this.pathCaseStates.get(item.id);
    if (!st) {
      st = {
        action: null,
        newLocalPrefix: suggestRenamedPath(item.conflictPrefixLocal, [...this.existingPaths, ...this.allRemotePaths()], "local"),
        updateLinks: true,
      };
      this.pathCaseStates.set(item.id, st);
    }
    return st;
  }

  private renderPathCaseDetail(item: PathCaseConflictItem): void {
    const st = this.getPathCaseState(item);

    this.detailEl.createDiv({
      cls: "ps-info-box",
      text: item.sameContent
        ? "两端文件内容完全一致，仅名称大小写不同。macOS 文件系统不区分大小写，请选择要统一保留的名称。"
        : item.isFolder
          ? "本机与云端存在仅大小写不同的目录名，请选择合并到哪一个目录名，或将本机目录改名保留两者。"
          : "本机与云端存在仅大小写不同且内容不同的文件，请选择统一方式或重命名保留两者。",
    });

    const grid = this.detailEl.createDiv({ cls: "ps-path-grid" });
    const left = grid.createDiv({ cls: "ps-path-card" });
    left.createEl("h4", { text: `本机：${item.conflictPrefixLocal}${item.isFolder ? "/" : ""}` });
    left.createDiv({ cls: "ps-media-meta", text: `包含 ${item.localEntries.length} 个文件，共 ${formatBytes(item.localEntries.reduce((s, e) => s + e.size, 0))}` });
    this.renderEntryPreviewList(left, item.localEntries);

    const right = grid.createDiv({ cls: "ps-path-card" });
    right.createEl("h4", { text: `云端：${item.conflictPrefixRemote}${item.isFolder ? "/" : ""}` });
    right.createDiv({ cls: "ps-media-meta", text: `包含 ${item.remoteEntries.length} 个文件，共 ${formatBytes(item.remoteEntries.reduce((s, e) => s + e.size, 0))}` });
    this.renderEntryPreviewList(right, item.remoteEntries);

    const syncRes = () => {
      if (!st.action) {
        this.resolutions.delete(item.id);
      } else if (st.action === "use-local") {
        this.resolutions.set(item.id, { kind: "path-case", action: "use-local" });
      } else if (st.action === "use-remote" || st.action === "use-remote-name-keep-local") {
        this.resolutions.set(item.id, { kind: "path-case", action: st.action, updateLinks: st.updateLinks });
      } else {
        const target = st.newLocalPrefix.trim().replace(/^\/+|\/+$/g, "");
        if (this.validateTargetPath(target, item.conflictPrefixLocal) === null) {
          this.resolutions.set(item.id, {
            kind: "path-case",
            action: "rename-local",
            newLocalPrefix: target,
            updateLinks: st.updateLinks,
          });
        } else {
          this.resolutions.delete(item.id);
        }
      }
      this.renderChrome();
    };

    const choices = this.detailEl.createDiv({ cls: "ps-choice-stack" });
    const addOption = (
      act: NonNullable<PathCaseUiState["action"]>,
      label: string,
      desc: string,
    ) => {
      const btn = choices.createEl("button", { cls: "ps-choice-card", attr: { type: "button" } });
      if (st.action === act) btn.addClass("is-active");
      btn.createDiv({ cls: "ps-choice-card-title", text: label });
      btn.createDiv({ cls: "ps-choice-card-desc", text: desc });
      btn.onclick = () => {
        st.action = act;
        syncRes();
        void this.renderSelectedDetail();
      };
    };

    if (item.sameContent) {
      addOption("use-remote", `统一使用云端名称（${item.conflictPrefixRemote}）`, "推荐：原地安全改名，与云端保持一致。");
      addOption("use-local", `统一使用本机名称（${item.conflictPrefixLocal}）`, "保留本机大小写并同步更新云端。");
    } else if (item.isFolder) {
      addOption("use-remote", `合并到云端目录名（${item.conflictPrefixRemote}/）`, "推荐：本机目录改名为云端大小写并自动合并目录内文件。");
      addOption("use-local", `合并到本机目录名（${item.conflictPrefixLocal}/）`, "将云端独有文件下载到本机目录名，并移除云端旧大小写目录。");
      addOption("rename-local", "重命名本机目录以保留两者", "给本机目录换一个独立名称，两端文件互不覆盖。");
    } else {
      addOption("use-remote", `采用云端名称与云端内容（${item.conflictPrefixRemote}）`, "本机文件移入恢复区保留 14 天，下载云端版本。");
      addOption("use-remote-name-keep-local", `采用云端名称但保留本机内容（${item.conflictPrefixRemote}）`, "将本机文件改名为云端大小写并覆盖上传到云端。");
      addOption("use-local", `采用本机名称与本机内容（${item.conflictPrefixLocal}）`, "保留本机文件，从云端移除另一大小写版本。");
      addOption("rename-local", "重命名本机文件以保留两者", "给本机文件改一个新名字，云端版本同时下载到原路径。");
    }

    if (st.action === "rename-local") {
      this.renderRenameInput(this.detailEl, "本机新路径", st.newLocalPrefix, item.conflictPrefixLocal, (val) => {
        st.newLocalPrefix = val;
        syncRes();
      });
    }

    const willRename = st.action === "rename-local" ||
      st.action === "use-remote-name-keep-local" ||
      (st.action === "use-remote" && (item.isFolder || item.sameContent));
    if (willRename) {
      this.renderUpdateLinksToggle(this.detailEl, st.updateLinks, (checked) => {
        st.updateLinks = checked;
        syncRes();
      });
    }
  }

  // --- File vs Directory Conflict View ---

  private getFileDirState(item: FileDirConflictItem): FileDirUiState {
    let st = this.fileDirStates.get(item.id);
    if (!st) {
      st = {
        action: null,
        newLocalPath: suggestRenamedPath(
          item.conflictRootLocal,
          [...this.existingPaths, ...this.allRemotePaths()],
          item.localKind === "file" ? "file" : "dir",
        ),
        updateLinks: true,
      };
      this.fileDirStates.set(item.id, st);
    }
    return st;
  }

  private renderFileDirDetail(item: FileDirConflictItem): void {
    const st = this.getFileDirState(item);
    const localLabel = item.localKind === "file" ? "单文件" : "目录";
    const remoteLabel = item.remoteKind === "file" ? "单文件" : "目录";

    this.detailEl.createDiv({
      cls: "ps-info-box",
      text: `同一路径在本机是「${localLabel}」，在云端是「${remoteLabel}」，无法直接共存。建议重命名本机${localLabel}以保留两端内容。`,
    });

    const grid = this.detailEl.createDiv({ cls: "ps-path-grid" });
    const left = grid.createDiv({ cls: "ps-path-card" });
    left.createEl("h4", { text: `本机（${localLabel}）：${item.conflictRootLocal}${item.localKind === "dir" ? "/" : ""}` });
    left.createDiv({ cls: "ps-media-meta", text: `包含 ${item.localEntries.length} 个文件，共 ${formatBytes(item.localEntries.reduce((s, e) => s + e.size, 0))}` });
    this.renderEntryPreviewList(left, item.localEntries);

    const right = grid.createDiv({ cls: "ps-path-card" });
    right.createEl("h4", { text: `云端（${remoteLabel}）：${item.conflictRootRemote}${item.remoteKind === "dir" ? "/" : ""}` });
    right.createDiv({ cls: "ps-media-meta", text: `包含 ${item.remoteEntries.length} 个文件，共 ${formatBytes(item.remoteEntries.reduce((s, e) => s + e.size, 0))}` });
    this.renderEntryPreviewList(right, item.remoteEntries);

    const syncRes = () => {
      if (!st.action) {
        this.resolutions.delete(item.id);
      } else if (st.action === "rename-local") {
        const target = st.newLocalPath.trim().replace(/^\/+|\/+$/g, "");
        if (this.validateTargetPath(target, item.conflictRootLocal) === null) {
          this.resolutions.set(item.id, {
            kind: "file-dir",
            action: "rename-local",
            newLocalPath: target,
            updateLinks: st.updateLinks,
          });
        } else {
          this.resolutions.delete(item.id);
        }
      } else {
        this.resolutions.set(item.id, { kind: "file-dir", action: st.action });
      }
      this.renderChrome();
    };

    const choices = this.detailEl.createDiv({ cls: "ps-choice-stack" });
    const addOption = (act: NonNullable<FileDirUiState["action"]>, label: string, desc: string) => {
      const btn = choices.createEl("button", { cls: "ps-choice-card", attr: { type: "button" } });
      if (st.action === act) btn.addClass("is-active");
      btn.createDiv({ cls: "ps-choice-card-title", text: label });
      btn.createDiv({ cls: "ps-choice-card-desc", text: desc });
      btn.onclick = () => {
        st.action = act;
        syncRes();
        void this.renderSelectedDetail();
      };
    };

    addOption("rename-local", `重命名本机${localLabel}以保留两者（推荐）`, "保留两端所有文件，原路径交由云端使用。");
    addOption("keep-remote", `保留云端${remoteLabel}，放弃本机${localLabel}`, "本机原件会先完整备份到恢复区保留 14 天。");
    addOption("keep-local", `保留本机${localLabel}，从云端移除冲突${remoteLabel}`, "将删除云端该路径下的对应文件。");

    if (st.action === "rename-local") {
      this.renderRenameInput(this.detailEl, `本机${localLabel}新路径`, st.newLocalPath, item.conflictRootLocal, (val) => {
        st.newLocalPath = val;
        syncRes();
      });
      this.renderUpdateLinksToggle(this.detailEl, st.updateLinks, (checked) => {
        st.updateLinks = checked;
        syncRes();
      });
    }
  }

  // --- Shared UI Helpers ---

  private renderEntryPreviewList(container: HTMLElement, entries: readonly { path: string; size: number }[]): void {
    const ul = container.createEl("ul", { cls: "ps-entry-list" });
    for (const entry of entries.slice(0, 6)) {
      ul.createEl("li", { text: `${entry.path} (${formatBytes(entry.size)})` });
    }
    if (entries.length > 6) {
      ul.createEl("li", { cls: "ps-entry-more", text: `…… 以及另外 ${entries.length - 6} 个文件` });
    }
  }

  private validateTargetPath(raw: string, forbidSameFolded?: string): string | null {
    const target = raw.trim().replace(/^\/+|\/+$/g, "");
    if (!target) return "路径不能为空。";
    if (!isValidPath(target) || !this.files.includesPath(target)) {
      return "路径格式不合法或包含不支持同步的字符（不能以 . 开头）。";
    }
    if (forbidSameFolded && foldPath(target) === foldPath(forbidSameFolded)) {
      return "新路径不能与原路径相同（含仅大小写不同）。";
    }
    if (hasTargetCollision(target, [...this.existingPaths, ...this.allRemotePaths()])) {
      return "目标路径已存在或与现有目录冲突，请换一个名称。";
    }
    return null;
  }

  private allRemotePaths(): string[] {
    const paths: string[] = [];
    for (const item of this.items) {
      if (item.kind === "path-case" || item.kind === "file-dir") {
        for (const r of item.remoteEntries) paths.push(r.path);
      } else {
        paths.push(item.path);
      }
    }
    return paths;
  }

  private renderRenameInput(
    container: HTMLElement,
    label: string,
    value: string,
    forbidSameFolded: string | undefined,
    onChange: (next: string) => void,
  ): void {
    const box = container.createDiv({ cls: "ps-rename-box" });
    box.createEl("label", { text: label });
    const input = box.createEl("input", { attr: { type: "text", spellcheck: "false" } });
    input.value = value;
    const errEl = box.createDiv({ cls: "ps-input-error" });
    const updateError = (val: string) => {
      const msg = this.validateTargetPath(val, forbidSameFolded);
      errEl.setText(msg ?? "");
    };
    updateError(value);
    input.oninput = () => {
      updateError(input.value);
      onChange(input.value);
    };
  }

  private renderKeepBothBox(container: HTMLElement, value: string, onChange: (next: string) => void): void {
    const box = container.createDiv({ cls: "ps-rename-box" });
    box.createDiv({
      cls: "ps-info-box",
      text: "云端版本将保留在原路径（现有双向链接继续指向原路径），本机版本另存为下方路径并同步到云端：",
    });
    box.createEl("label", { text: "本机副本保存路径" });
    const input = box.createEl("input", { attr: { type: "text", spellcheck: "false" } });
    input.value = value;
    const errEl = box.createDiv({ cls: "ps-input-error" });
    const updateError = (val: string) => {
      const msg = this.validateTargetPath(val);
      errEl.setText(msg ?? "");
    };
    updateError(value);
    input.oninput = () => {
      updateError(input.value);
      onChange(input.value);
    };
  }

  private renderUpdateLinksToggle(
    container: HTMLElement,
    checked: boolean,
    onChange: (next: boolean) => void,
  ): void {
    const label = container.createEl("label", { cls: "ps-checkbox-label ps-update-links-toggle" });
    const cb = label.createEl("input", { attr: { type: "checkbox" } });
    cb.checked = checked;
    cb.onchange = () => onChange(cb.checked);
    label.appendText(" 同时更新其他笔记中指向该路径的双向链接（调用 Obsidian 原生重命名）");
  }
}
