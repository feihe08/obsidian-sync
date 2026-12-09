import { createHash, randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { FileSystemAdapter, type Vault } from "obsidian";
import {
  type FileEntry,
  type PublishManifest,
  hasValidFiles,
  hasValidPaths,
  isAccessToken,
  isHash,
  isPublishManifest,
  isRecord,
  isStrongEtag,
  isUuid,
  isValidDate,
} from "../shared/protocol";
import { normalizeServiceUrl } from "./remote";

export interface Connection {
  url: string;
  token: string;
  deviceId: string;
  vaultId: string | null;
}

export interface PendingPublish {
  kind: "publish";
  etag: string | null;
  request: PublishManifest;
  uploads: FileEntry[];
  removals: string[];
}

export interface SyncState {
  schemaVersion: 1;
  url: string;
  vaultId: string;
  deviceId: string;
  files: FileEntry[];
  pending: PendingPublish | null;
}

function localDateStamp(date = new Date()): string {
  return [
    date.getFullYear(),
    String(date.getMonth() + 1).padStart(2, "0"),
    String(date.getDate()).padStart(2, "0"),
  ].join("-");
}

function isPendingPublish(value: unknown, vaultId: string, deviceId: string): value is PendingPublish {
  if (!isRecord(value) || value.kind !== "publish") return false;
  if (value.etag !== null && !isStrongEtag(value.etag)) return false;
  if (!isPublishManifest(value.request) || value.request.vaultId !== vaultId || value.request.deviceId !== deviceId) {
    return false;
  }
  return hasValidFiles(value.uploads) && Array.isArray(value.removals) &&
    value.removals.every((path): path is string => typeof path === "string") &&
    hasValidPaths(value.removals);
}

function isSyncState(value: unknown): value is SyncState {
  if (!isRecord(value) || value.schemaVersion !== 1 || typeof value.url !== "string" ||
      typeof value.vaultId !== "string" || !value.vaultId || !isUuid(value.deviceId) ||
      !hasValidFiles(value.files)) {
    return false;
  }
  try {
    if (normalizeServiceUrl(value.url) !== value.url) return false;
  } catch {
    return false;
  }
  if (value.pending === null) return true;
  return isPendingPublish(value.pending, value.vaultId, value.deviceId);
}

export class StateStore {
  private readonly dir: string;

  constructor(vault: Vault, pluginId: string) {
    if (!(vault.adapter instanceof FileSystemAdapter)) {
      throw new Error("当前版本仅支持 macOS 桌面端 Obsidian。");
    }
    const installed = resolve(vault.adapter.getBasePath(), vault.configDir, "plugins", pluginId);
    const key = createHash("sha256").update(installed).digest("hex");
    this.dir = join(homedir(), "Library", "Application Support", "Obsidian Personal Sync", key);
  }

  get stateDir(): string {
    return this.dir;
  }

  private async readJson(name: string): Promise<unknown> {
    try {
      const text = await readFile(join(this.dir, `${name}.json`), "utf8");
      return JSON.parse(text);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  }

  private async writeJson(name: string, value: unknown): Promise<void> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    const temp = join(this.dir, `${name}-${randomUUID()}.tmp`);
    try {
      await writeFile(temp, JSON.stringify(value), { mode: 0o600 });
      await rename(temp, join(this.dir, `${name}.json`));
    } finally {
      await rm(temp, { force: true });
    }
  }

  async readConnection(): Promise<Connection | null> {
    try {
      const value = await this.readJson("connection");
      if (value === undefined) return null;
      if (!isRecord(value)) throw new Error();
      const { url, token, deviceId, vaultId } = value;
      if (typeof url !== "string" || !isAccessToken(token) || !isUuid(deviceId) ||
          !(vaultId === null || (typeof vaultId === "string" && vaultId.length > 0))) {
        throw new Error();
      }
      return { url: normalizeServiceUrl(url), token, deviceId, vaultId };
    } catch {
      throw new Error("无法读取本机已保存的连接配置。");
    }
  }

  async writeConnection(connection: Connection): Promise<void> {
    await this.writeJson("connection", connection);
  }

  async readSyncState(connection: Connection): Promise<SyncState | null> {
    let raw: unknown;
    try {
      raw = await this.readJson("sync-state");
    } catch {
      throw new Error("无法读取本机同步状态，已暂停同步。");
    }
    if (raw === undefined) return null;
    if (!isSyncState(raw)) {
      throw new Error("本机同步状态格式无效或有旧版未完成任务，请检查后重试。");
    }
    if (raw.url === connection.url && (!connection.vaultId || raw.vaultId === connection.vaultId) &&
        raw.deviceId === connection.deviceId) {
      return raw;
    }
    if (raw.pending) {
      throw new Error("存在另一个连接未完成的发布记录，请恢复原连接后再同步。");
    }
    return null;
  }

  async writeSyncState(state: SyncState): Promise<void> {
    await this.writeJson("sync-state", state);
  }

  async readConflictData(): Promise<unknown> {
    try {
      return await this.readJson("conflicts");
    } catch {
      return undefined;
    }
  }

  async writeConflictData(data: unknown | null): Promise<void> {
    if (data === null) {
      await rm(join(this.dir, "conflicts.json"), { force: true });
      return;
    }
    await this.writeJson("conflicts", data);
  }

  async saveConflictBlob(hash: string, bytes: Uint8Array): Promise<void> {
    if (!isHash(hash)) throw new Error(`无效的冲突缓存哈希：${hash}`);
    const dir = join(this.dir, "conflict-blobs");
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const target = join(dir, hash);
    const temp = join(dir, `.tmp-${randomUUID()}`);
    try {
      await writeFile(temp, bytes, { mode: 0o600 });
      await rename(temp, target);
    } finally {
      await rm(temp, { force: true });
    }
  }

  async readConflictBlob(hash: string): Promise<Uint8Array | null> {
    if (!isHash(hash)) return null;
    try {
      return await readFile(join(this.dir, "conflict-blobs", hash));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }

  async pruneConflictBlobs(keepHashes: ReadonlySet<string>): Promise<void> {
    const dir = join(this.dir, "conflict-blobs");
    let entries: string[];
    try {
      entries = await readdir(dir);
    } catch {
      return;
    }
    for (const name of entries) {
      if (!keepHashes.has(name)) {
        await rm(join(dir, name), { force: true }).catch(() => {});
      }
    }
  }

  async saveRecovery(relativePath: string, bytes: Uint8Array): Promise<string> {
    const now = new Date();
    const day = localDateStamp(now);
    const stamp = [
      String(now.getHours()).padStart(2, "0"),
      String(now.getMinutes()).padStart(2, "0"),
      String(now.getSeconds()).padStart(2, "0"),
    ].join("") + "-" + randomUUID().slice(0, 8);
    const target = join(this.dir, "recovery", day, stamp, relativePath);
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    await writeFile(target, bytes, { mode: 0o600 });
    return target;
  }

  async pruneRecovery(keepDays = 14): Promise<void> {
    const root = join(this.dir, "recovery");
    let entries: string[];
    try {
      entries = await readdir(root);
    } catch {
      return;
    }
    const cutoff = localDateStamp(new Date(Date.now() - keepDays * 24 * 60 * 60 * 1000));
    for (const name of entries) {
      if (isValidDate(name) && name < cutoff) {
        await rm(join(root, name), { recursive: true, force: true }).catch(() => {});
      }
    }
  }
}
