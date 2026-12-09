import { isUtf8 } from "node:buffer";
import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, rmdir, stat, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { FileSystemAdapter, MarkdownView, type App } from "obsidian";
import { CONFIG_DIR, foldPath, isConfigPath, isValidPath, MAX_BLOB_BYTES } from "../shared/protocol";

const utf8Decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const EXCLUDED_CONFIG_FILES = new Set([
  `${CONFIG_DIR}/workspace.json`,
  `${CONFIG_DIR}/workspace-mobile.json`,
].map(foldPath));

export type BackupFn = (relativePath: string, bytes: Uint8Array) => Promise<void>;

export class VaultFiles {
  readonly basePath: string;
  private readonly configKey: string;
  private readonly syncConfigDir: boolean;

  constructor(private readonly app: App) {
    if (process.platform !== "darwin" || !(app.vault.adapter instanceof FileSystemAdapter)) {
      throw new Error("当前版本仅支持 macOS 桌面端 Obsidian。");
    }
    this.basePath = resolve(app.vault.adapter.getBasePath());
    this.configKey = foldPath(app.vault.configDir);
    this.syncConfigDir = app.vault.configDir === CONFIG_DIR;
  }

  includesPath(path: string): boolean {
    if (!isValidPath(path)) return false;
    const key = foldPath(path);
    if (isConfigPath(path)) {
      return this.syncConfigDir && !EXCLUDED_CONFIG_FILES.has(key);
    }
    return key !== this.configKey && !key.startsWith(this.configKey + "/");
  }

  private excludesEntry(relative: string, isDirectory: boolean): boolean {
    if (isDirectory && relative === CONFIG_DIR) return !this.syncConfigDir;
    const key = foldPath(relative);
    if (isConfigPath(relative)) {
      return !this.syncConfigDir ||
        EXCLUDED_CONFIG_FILES.has(key) ||
        relative.split("/").slice(1).some((part) => part.startsWith("."));
    }
    return key === this.configKey || key.startsWith(this.configKey + "/") ||
      relative.split("/").some((part) => part.startsWith("."));
  }

  private fullPath(relativePath: string): string {
    if (!this.includesPath(relativePath)) throw new Error(`不支持同步的路径：${relativePath}`);
    return join(this.basePath, relativePath);
  }

  async flushOpenEditors(): Promise<void> {
    for (const { view } of this.app.workspace.getLeavesOfType("markdown")) {
      if (view instanceof MarkdownView && view.file && view.getMode() === "source" &&
          typeof view.save === "function" &&
          (view.data === undefined || view.editor.getValue() !== view.data)) {
        await view.save();
      }
    }
  }

  async listPaths(): Promise<string[]> {
    const paths: string[] = [];
    const walk = async (dir: string, prefix: string): Promise<void> => {
      const entries = await readdir(dir, { withFileTypes: true });
      for (const entry of entries) {
        const relative = prefix + entry.name;
        if (entry.isSymbolicLink()) continue;
        if (this.excludesEntry(relative, entry.isDirectory())) continue;
        if (!(entry.isDirectory() && relative === CONFIG_DIR) && !isValidPath(relative)) {
          throw new Error(`文件名包含不支持同步的字符或格式：${relative}`);
        }
        if (entry.isDirectory()) {
          await walk(join(dir, entry.name), relative + "/");
        } else if (entry.isFile()) {
          paths.push(relative);
        }
      }
    };
    await walk(this.basePath, "");
    return paths.sort();
  }

  async readFile(relativePath: string): Promise<Uint8Array | null> {
    const full = this.fullPath(relativePath);
    try {
      const info = await stat(full);
      if (!info.isFile()) return null;
      if (info.size > MAX_BLOB_BYTES) throw new Error(`文件超过 64 MiB 同步限制：${relativePath}`);
      return await readFile(full);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }

  async writeFile(relativePath: string, bytes: Uint8Array): Promise<void> {
    if (bytes.byteLength > MAX_BLOB_BYTES) throw new Error(`文件超过 64 MiB 同步限制：${relativePath}`);
    const full = this.fullPath(relativePath);
    const parent = dirname(full);
    await mkdir(parent, { recursive: true });
    const temp = join(parent, `.personal-sync-${randomUUID()}.tmp`);
    try {
      await writeFile(temp, bytes);
      await rename(temp, full);
    } finally {
      await rm(temp, { force: true });
    }
  }

  async replaceFile(relativePath: string, bytes: Uint8Array, backup: BackupFn): Promise<void> {
    const existing = await this.readFile(relativePath);
    if (existing) await backup(relativePath, existing);

    if (relativePath.toLowerCase().endsWith(".md") && existing && isUtf8(existing) && isUtf8(bytes) &&
        !existing.includes(0) && !bytes.includes(0)) {
      const note = this.app.vault.getFileByPath(relativePath);
      if (note) {
        const nextText = utf8Decoder.decode(bytes);
        await this.app.vault.process(note, () => nextText);
        return;
      }
    }
    await this.writeFile(relativePath, bytes);
  }

  async statMtime(relativePath: string): Promise<number | null> {
    const full = this.fullPath(relativePath);
    try {
      const info = await stat(full);
      return info.mtimeMs;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }

  getBacklinks(targetPaths: readonly string[]): string[] {
    const resolved = this.app.metadataCache?.resolvedLinks;
    if (!resolved || targetPaths.length === 0) return [];
    const targets = new Set(targetPaths);
    const sources: string[] = [];
    for (const [source, links] of Object.entries(resolved)) {
      if (targets.has(source)) continue;
      for (const dest of Object.keys(links)) {
        if (targets.has(dest)) {
          sources.push(source);
          break;
        }
      }
    }
    return sources.sort();
  }

  async renamePath(oldPath: string, newPath: string, updateLinks: boolean): Promise<void> {
    if (oldPath === newPath) return;
    const oldFull = this.fullPath(oldPath);
    const newFull = this.fullPath(newPath);
    const caseOnly = foldPath(oldPath) === foldPath(newPath);

    await mkdir(dirname(newFull), { recursive: true });

    if (updateLinks && typeof this.app.fileManager?.renameFile === "function") {
      const abstractFile = this.app.vault.getAbstractFileByPath?.(oldPath);
      if (abstractFile) {
        if (caseOnly) {
          try {
            await this.app.fileManager.renameFile(abstractFile, newPath);
            const names = await readdir(dirname(newFull));
            if (names.includes(basename(newFull))) {
              await this.flushOpenEditors();
              return;
            }
          } catch {
            // Fall through to APFS-safe two-step rename below.
          }
        } else {
          await this.app.fileManager.renameFile(abstractFile, newPath);
          await this.flushOpenEditors();
          await this.pruneEmptyDirs(dirname(oldFull));
          return;
        }
      }
    }

    if (caseOnly) {
      const tempFull = join(dirname(oldFull), `.personal-sync-case-${randomUUID()}.tmp`);
      await rename(oldFull, tempFull);
      try {
        await rename(tempFull, newFull);
      } catch (error) {
        await rename(tempFull, oldFull).catch(() => {});
        throw error;
      }
      return;
    }

    await rename(oldFull, newFull);
    await this.pruneEmptyDirs(dirname(oldFull));
  }

  async removeFile(relativePath: string, backup: BackupFn): Promise<void> {
    const existing = await this.readFile(relativePath);
    if (existing) await backup(relativePath, existing);
    const full = this.fullPath(relativePath);
    await unlink(full).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    await this.pruneEmptyDirs(dirname(full));
  }

  private async pruneEmptyDirs(dir: string): Promise<void> {
    let current = resolve(dir);
    while (current !== this.basePath && current.startsWith(this.basePath + "/")) {
      let names: string[];
      try {
        names = await readdir(current);
      } catch {
        break;
      }
      if (names.length === 1 && names[0] === ".DS_Store") {
        await unlink(join(current, ".DS_Store")).catch(() => {});
        names = [];
      }
      if (names.length > 0) break;
      try {
        await rmdir(current);
      } catch {
        break;
      }
      current = dirname(current);
    }
  }
}
