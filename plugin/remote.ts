import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import type { EventEmitter } from "node:events";
import {
  type BackupEntry,
  type FileEntry,
  type Manifest,
  type PublishManifest,
  isAccessToken,
  isFileEntry,
  isManifest,
  isRecord,
  isStrongEtag,
  isUuid,
  isValidDate,
} from "../shared/protocol";

export interface Current {
  manifest: Manifest;
  etag: string;
}

const JSON_TIMEOUT_MS = 30_000;
const BLOB_TIMEOUT_MS = 120_000;
const MAX_MANIFEST_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_CONTROL_RESPONSE_BYTES = 4096;
const MAX_BACKUP_PAGE_BYTES = 64 * 1024;
const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

interface RequestOptions {
  method?: "GET" | "PUT" | "POST";
  headers?: Record<string, string>;
  body?: string | Uint8Array;
  responseLimits?: Partial<Record<number, number>>;
  timeoutMs?: number;
}

interface DesktopRequest extends EventEmitter {
  setHeader(name: string, value: string): void;
  end(body?: Buffer): void;
  abort(): void;
}

interface DesktopResponse extends EventEmitter {
  statusCode: number;
  rawHeaders: string[];
}

// Desktop Obsidian exposes Electron's main-process net module, which honors macOS system proxies.
interface DesktopWindow extends Window {
  electron: {
    remote: {
      net: {
        request(options: {
          url: string;
          method: string;
          redirect: "error";
          credentials: "omit";
        }): DesktopRequest;
      };
    };
  };
}

export function sha256(bytes: Uint8Array | ArrayBuffer): string {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  return createHash("sha256").update(view).digest("hex");
}

export function normalizeServiceUrl(value: string): string {
  const input = value.trim();
  if (/^https:\/\/[^/?#\\\s@\u0000-\u001F\u007F]+\/?$/i.test(input)) {
    try {
      return new URL(input).origin;
    } catch {
      // Fall through to generic message.
    }
  }
  throw new Error("请输入完整的 HTTPS 服务器地址（不含路径、参数或认证信息）。");
}

function parseJson(bytes: Uint8Array): unknown {
  try {
    return JSON.parse(utf8Decoder.decode(bytes));
  } catch {
    throw new Error("同步服务返回了无效的 JSON 数据。");
  }
}

function statusError(status: number): Error {
  if (status >= 300 && status < 400) {
    return new Error("同步服务返回了重定向，请填写最终的 HTTPS 地址。");
  }
  if (status === 401) {
    return new Error("访问令牌无效，请检查连接设置（HTTP 401）。");
  }
  return new Error(`同步服务请求失败（HTTP ${status}）。`);
}

function isBackupEntry(value: unknown): value is BackupEntry {
  if (!isRecord(value) || typeof value.id !== "string" || !value.id || !isValidDate(value.date) ||
      (value.kind !== "daily" && value.kind !== "manual")) {
    return false;
  }
  if (value.kind === "daily" && value.capturedAt === null && value.revision === null && value.fileCount === null) {
    return true;
  }
  return typeof value.capturedAt === "string" && Number.isFinite(Date.parse(value.capturedAt)) &&
    isUuid(value.revision) && typeof value.fileCount === "number" &&
    Number.isSafeInteger(value.fileCount) && value.fileCount >= 0;
}

export class SyncRemote {
  private readonly origin: string;

  constructor(origin: string, private readonly token: string, private readonly signal: AbortSignal) {
    this.origin = normalizeServiceUrl(origin);
    if (!isAccessToken(token)) throw new Error("请输入有效的访问令牌。");
  }

  async readManifest(): Promise<Current | null> {
    return (await this.fetchManifest()).current;
  }

  async readVault(): Promise<{ vaultId: string; current: Current | null }> {
    const result = await this.fetchManifest();
    if (!result.vaultId) throw new Error("服务端未返回 Vault ID，请确认 Worker 已更新。");
    return { vaultId: result.vaultId, current: result.current };
  }

  private async fetchManifest(): Promise<{ current: Current | null; vaultId: string | null }> {
    const { status, etag, bytes } = await this.send("/v1/manifest", {
      responseLimits: { 200: MAX_MANIFEST_RESPONSE_BYTES, 404: MAX_CONTROL_RESPONSE_BYTES },
    });
    if (status === 404) {
      const body = parseJson(bytes);
      if (isRecord(body) && body.error === "manifest_not_initialized") {
        return { current: null, vaultId: typeof body.vaultId === "string" ? body.vaultId : null };
      }
    }
    if (status !== 200) throw statusError(status);
    const manifest = parseJson(bytes);
    if (!isManifest(manifest) || !isStrongEtag(etag)) {
      throw new Error("同步服务返回的清单或 ETag 无效。");
    }
    return { current: { manifest, etag }, vaultId: manifest.vaultId };
  }

  async uploadBlob(entry: FileEntry, bytes: Uint8Array): Promise<void> {
    if (!isFileEntry(entry) || bytes.byteLength !== entry.size || sha256(bytes) !== entry.hash) {
      throw new Error(`上传前文件内容已变化：${entry.path}`);
    }
    const { status } = await this.send(`/v1/blobs/${entry.hash}`, {
      method: "PUT",
      headers: { "Content-Type": "application/octet-stream" },
      body: bytes,
      timeoutMs: BLOB_TIMEOUT_MS,
    });
    if (status !== 200 && status !== 204) throw statusError(status);
  }

  async downloadBlob(entry: FileEntry): Promise<Uint8Array> {
    if (!isFileEntry(entry)) throw new Error("云端清单包含无效的文件记录。");
    const { status, bytes } = await this.send(`/v1/blobs/${entry.hash}`, {
      responseLimits: { 200: entry.size },
      timeoutMs: BLOB_TIMEOUT_MS,
    });
    if (status !== 200) throw statusError(status);
    if (bytes.byteLength !== entry.size || sha256(bytes) !== entry.hash) {
      throw new Error(`下载的文件内容校验失败：${entry.path}`);
    }
    return bytes;
  }

  async publishManifest(input: PublishManifest, etag: string | null): Promise<boolean> {
    if (etag !== null && !isStrongEtag(etag)) throw new Error("清单 ETag 无效。");
    const { status, bytes } = await this.send("/v1/manifest", {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        ...(etag === null ? { "If-None-Match": "*" } : { "If-Match": etag }),
      },
      body: JSON.stringify(input),
      responseLimits: { 200: MAX_CONTROL_RESPONSE_BYTES },
    });
    if (status === 412) return false;
    if (status !== 200) throw statusError(status);
    const receipt = parseJson(bytes);
    if (!isRecord(receipt) || receipt.operationId !== input.operationId) {
      throw new Error("同步服务返回的发布回执无效。");
    }
    return true;
  }

  async listBackups(vaultId: string): Promise<BackupEntry[]> {
    const backups = new Map<string, BackupEntry>();
    const seenCursors = new Set<string>();
    let path = "/v1/backups";
    while (true) {
      const { status, bytes } = await this.send(path, {
        responseLimits: { 200: MAX_BACKUP_PAGE_BYTES },
      });
      if (status !== 200) throw statusError(status);
      const page = parseJson(bytes);
      if (!isRecord(page) || page.vaultId !== vaultId || !Array.isArray(page.backups) ||
          !page.backups.every(isBackupEntry)) {
        throw new Error("备份服务返回了无效的列表数据。");
      }
      for (const entry of page.backups) backups.set(entry.id, entry);
      if (page.cursor === null) break;
      if (typeof page.cursor !== "string" || !page.cursor || seenCursors.has(page.cursor)) {
        throw new Error("备份服务返回了无效的分页游标。");
      }
      seenCursors.add(page.cursor);
      path = "/v1/backups?" + new URLSearchParams({ cursor: page.cursor });
    }
    return [...backups.values()].sort((a, b) =>
      b.date.localeCompare(a.date) ||
      (b.capturedAt ? Date.parse(b.capturedAt) : 0) - (a.capturedAt ? Date.parse(a.capturedAt) : 0) ||
      b.id.localeCompare(a.id),
    );
  }

  async createManualBackup(vaultId: string): Promise<BackupEntry> {
    const { status, bytes } = await this.send("/v1/backups/manual", {
      method: "POST",
      headers: { "X-Backup-Vault-Id": encodeURIComponent(vaultId) },
      responseLimits: { 200: MAX_CONTROL_RESPONSE_BYTES },
    });
    if (status !== 200) throw statusError(status);
    const result = parseJson(bytes);
    if (!isRecord(result) || result.vaultId !== vaultId || result.result !== "saved" ||
        !isBackupEntry(result.backup) || result.backup.kind !== "manual") {
      throw new Error("备份服务未确认手动备份结果。");
    }
    return result.backup;
  }

  private async send(
    path: string,
    { method = "GET", body, headers, responseLimits, timeoutMs = JSON_TIMEOUT_MS }: RequestOptions,
  ) {
    this.signal.throwIfAborted();
    const payload = typeof body === "string"
      ? Buffer.from(body, "utf8")
      : body && Buffer.from(body.buffer, body.byteOffset, body.byteLength);
    const net = (window as unknown as DesktopWindow).electron.remote.net;
    const outgoing = net.request({ url: this.origin + path, method, redirect: "error", credentials: "omit" });
    const timeout = AbortSignal.timeout(timeoutMs);
    const combined = AbortSignal.any([this.signal, timeout]);
    const networkFailure = () => this.signal.aborted
      ? new Error("已取消同步。")
      : new Error("无法连接同步服务或请求超时。");
    let onAbort: (() => void) | undefined;
    try {
      return await new Promise<{ status: number; etag?: string; bytes: Uint8Array }>((resolve, reject) => {
        onAbort = () => {
          reject(networkFailure());
          outgoing.abort();
        };
        combined.addEventListener("abort", onAbort, { once: true });
        outgoing.once("error", () => reject(networkFailure()));
        outgoing.once("response", (response: DesktopResponse) => {
          const status = response.statusCode;
          const raw = response.rawHeaders;
          const etags: string[] = [];
          let declaredLength: number | undefined;
          for (let i = 0; i < raw.length; i += 2) {
            const name = raw[i].toLowerCase();
            if (name === "etag") etags.push(raw[i + 1]);
            if (name === "content-length") declaredLength = Number(raw[i + 1]);
          }
          const etag = etags.length === 1 ? etags[0] : undefined;
          const limit = responseLimits?.[status];
          if (limit === undefined) {
            resolve({ status, etag, bytes: new Uint8Array(0) });
            outgoing.abort();
            return;
          }
          const tooLarge = () => {
            reject(new Error("同步服务响应大小超过预期限制。"));
            outgoing.abort();
          };
          if (declaredLength !== undefined && declaredLength > limit) return tooLarge();
          const bytes = new Uint8Array(limit);
          let size = 0;
          response.once("error", () => reject(networkFailure()));
          response.once("aborted", () => reject(networkFailure()));
          response.once("end", () => resolve({ status, etag, bytes: bytes.subarray(0, size) }));
          response.on("data", (chunk: Uint8Array) => {
            if (size + chunk.byteLength > limit) return tooLarge();
            bytes.set(chunk, size);
            size += chunk.byteLength;
          });
        });
        for (const [name, value] of Object.entries(headers ?? {})) outgoing.setHeader(name, value);
        outgoing.setHeader("Authorization", `Bearer ${this.token}`);
        outgoing.end(payload);
      });
    } finally {
      if (onAbort) combined.removeEventListener("abort", onAbort);
    }
  }
}
