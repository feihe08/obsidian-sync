import { randomUUID } from "node:crypto";
import { extname } from "node:path";
import {
  type FileEntry,
  foldPath,
  isConfigPath,
  isValidPath,
  sameContent,
} from "../shared/protocol";
import { type Current, sha256, type SyncRemote } from "./remote";
import type { Connection, StateStore, SyncState } from "./state";
import type { VaultFiles } from "./vault-files";

export type MediaType = "image" | "audio" | "video" | "other";

export interface TextConflictItem {
  id: string;
  kind: "text";
  path: string;
  localEntry: FileEntry;
  remoteEntry: FileEntry;
  baseEntry: FileEntry | null;
  detectedAt: string;
}

export interface BinaryConflictItem {
  id: string;
  kind: "binary";
  path: string;
  mediaType: MediaType;
  localEntry: FileEntry;
  remoteEntry: FileEntry;
  localMtimeMs: number | null;
  detectedAt: string;
}

export interface ModifyDeleteConflictItem {
  id: string;
  kind: "modify-delete";
  path: string;
  direction: "local-edited-remote-deleted" | "remote-edited-local-deleted";
  modifiedEntry: FileEntry;
  baseEntry: FileEntry;
  isText: boolean;
  mediaType: MediaType;
  localMtimeMs: number | null;
  detectedAt: string;
}

export interface PathCaseConflictItem {
  id: string;
  kind: "path-case";
  conflictPrefixLocal: string;
  conflictPrefixRemote: string;
  isFolder: boolean;
  localEntries: FileEntry[];
  remoteEntries: FileEntry[];
  sameContent: boolean;
  detectedAt: string;
}

export interface FileDirConflictItem {
  id: string;
  kind: "file-dir";
  conflictRootLocal: string;
  conflictRootRemote: string;
  localKind: "file" | "dir";
  remoteKind: "file" | "dir";
  localEntries: FileEntry[];
  remoteEntries: FileEntry[];
  detectedAt: string;
}

export type ConflictItem =
  | TextConflictItem
  | BinaryConflictItem
  | ModifyDeleteConflictItem
  | PathCaseConflictItem
  | FileDirConflictItem;

export type ConflictResolution =
  | { kind: "text"; action: "keep-local" }
  | { kind: "text"; action: "keep-remote" }
  | { kind: "text"; action: "merged"; bytes: Uint8Array }
  | { kind: "text"; action: "keep-both"; copyPath: string }
  | { kind: "binary"; action: "keep-local" }
  | { kind: "binary"; action: "keep-remote" }
  | { kind: "binary"; action: "keep-both"; copyPath: string }
  | { kind: "modify-delete"; action: "keep-modified" }
  | { kind: "modify-delete"; action: "confirm-delete" }
  | { kind: "path-case"; action: "use-remote"; updateLinks: boolean }
  | { kind: "path-case"; action: "use-remote-name-keep-local"; updateLinks: boolean }
  | { kind: "path-case"; action: "use-local" }
  | { kind: "path-case"; action: "rename-local"; newLocalPrefix: string; updateLinks: boolean }
  | { kind: "file-dir"; action: "rename-local"; newLocalPath: string; updateLinks: boolean }
  | { kind: "file-dir"; action: "keep-remote" }
  | { kind: "file-dir"; action: "keep-local" };

interface PersistedConflicts {
  schemaVersion: 1;
  url: string;
  vaultId: string;
  deviceId: string;
  items: ConflictItem[];
}

const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".bmp", ".avif", ".ico"]);
const AUDIO_EXTS = new Set([".mp3", ".m4a", ".wav", ".ogg", ".flac", ".aac", ".opus", ".weba"]);
const VIDEO_EXTS = new Set([".mp4", ".mov", ".webm", ".mkv", ".m4v"]);

const MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".bmp": "image/bmp",
  ".avif": "image/avif",
  ".ico": "image/x-icon",
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".flac": "audio/flac",
  ".aac": "audio/aac",
  ".opus": "audio/opus",
  ".weba": "audio/webm",
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
  ".m4v": "video/mp4",
  ".mkv": "video/x-matroska",
  ".pdf": "application/pdf",
};

export function detectMediaType(path: string): MediaType {
  const ext = extname(path).toLowerCase();
  if (IMAGE_EXTS.has(ext)) return "image";
  if (AUDIO_EXTS.has(ext)) return "audio";
  if (VIDEO_EXTS.has(ext)) return "video";
  return "other";
}

export function mimeTypeForPath(path: string): string {
  return MIME_BY_EXT[extname(path).toLowerCase()] ?? "application/octet-stream";
}

export function conflictLabel(item: ConflictItem): string {
  switch (item.kind) {
    case "text":
    case "binary":
    case "modify-delete":
      return item.path;
    case "path-case":
      return `${item.conflictPrefixLocal} ↔ ${item.conflictPrefixRemote}`;
    case "file-dir":
      return item.conflictRootLocal;
  }
}

export function conflictTargetPaths(item: ConflictItem): string[] {
  switch (item.kind) {
    case "text":
    case "binary":
    case "modify-delete":
      return [item.path];
    case "path-case":
    case "file-dir":
      return item.localEntries.map((e) => e.path);
  }
}

export function conflictFoldedRoots(item: ConflictItem): string[] {
  switch (item.kind) {
    case "text":
    case "binary":
    case "modify-delete":
      return [foldPath(item.path)];
    case "path-case":
      return [foldPath(item.conflictPrefixLocal)];
    case "file-dir":
      return [foldPath(item.conflictRootLocal)];
  }
}

export function collectConflictBlobHashes(items: readonly ConflictItem[]): Set<string> {
  const hashes = new Set<string>();
  for (const item of items) {
    switch (item.kind) {
      case "text":
        hashes.add(item.remoteEntry.hash);
        if (item.baseEntry) hashes.add(item.baseEntry.hash);
        break;
      case "binary":
        hashes.add(item.remoteEntry.hash);
        break;
      case "modify-delete":
        hashes.add(item.baseEntry.hash);
        if (item.direction === "remote-edited-local-deleted") hashes.add(item.modifiedEntry.hash);
        break;
      case "path-case":
      case "file-dir":
        for (const entry of item.remoteEntries) hashes.add(entry.hash);
        break;
    }
  }
  return hashes;
}

export async function readPendingConflicts(store: StateStore, connection: Connection): Promise<ConflictItem[]> {
  if (!connection.vaultId) return [];
  const raw = await store.readConflictData() as Partial<PersistedConflicts> | undefined;
  if (!raw || raw.schemaVersion !== 1 || !Array.isArray(raw.items)) return [];
  if (raw.url !== connection.url || raw.vaultId !== connection.vaultId || raw.deviceId !== connection.deviceId) {
    return [];
  }
  return raw.items;
}

export async function writePendingConflicts(
  store: StateStore,
  connection: Connection,
  items: ConflictItem[],
): Promise<void> {
  if (!connection.vaultId || items.length === 0) {
    await store.writeConflictData(null);
    await store.pruneConflictBlobs(new Set());
    return;
  }
  const payload: PersistedConflicts = {
    schemaVersion: 1,
    url: connection.url,
    vaultId: connection.vaultId,
    deviceId: connection.deviceId,
    items,
  };
  await store.writeConflictData(payload);
  await store.pruneConflictBlobs(collectConflictBlobHashes(items));
}

export function hasTargetCollision(target: string, existingPaths: readonly string[]): boolean {
  const foldedTarget = foldPath(target);
  const targetPrefix = foldedTarget + "/";
  for (const path of existingPaths) {
    const folded = foldPath(path);
    if (folded === foldedTarget || folded.startsWith(targetPrefix) || foldedTarget.startsWith(folded + "/")) {
      return true;
    }
  }
  return false;
}

export function suggestRenamedPath(
  originalPath: string,
  existingPaths: readonly string[],
  suffixWord = "2",
): string {
  const slash = originalPath.lastIndexOf("/");
  const dir = slash >= 0 ? originalPath.slice(0, slash + 1) : "";
  const name = slash >= 0 ? originalPath.slice(slash + 1) : originalPath;
  const dot = name.lastIndexOf(".");
  const hasExt = dot > 0;
  const stem = hasExt ? name.slice(0, dot) : name;
  const ext = hasExt ? name.slice(dot) : "";

  for (let index = 1; index < 1000; index++) {
    const tag = index === 1 ? `-${suffixWord}` : `-${suffixWord}-${index}`;
    const candidate = `${dir}${stem}${tag}${ext}`;
    if (isValidPath(candidate) && !hasTargetCollision(candidate, existingPaths)) {
      return candidate;
    }
  }
  return `${dir}${stem}-${randomUUID().slice(0, 6)}${ext}`;
}

interface TrieNode {
  localSpellings: Set<string>;
  remoteSpellings: Set<string>;
  localPrefix: string | null;
  remotePrefix: string | null;
  localAsFile: FileEntry[];
  remoteAsFile: FileEntry[];
  localUnderDir: FileEntry[];
  remoteUnderDir: FileEntry[];
  children: Map<string, TrieNode>;
}

function makeTrieNode(): TrieNode {
  return {
    localSpellings: new Set(),
    remoteSpellings: new Set(),
    localPrefix: null,
    remotePrefix: null,
    localAsFile: [],
    remoteAsFile: [],
    localUnderDir: [],
    remoteUnderDir: [],
    children: new Map(),
  };
}

export function findPathConflictGroups(
  localCandidateEntries: readonly FileEntry[],
  serverKeptEntries: readonly FileEntry[],
  allLocalDisk: ReadonlyMap<string, FileEntry>,
): Array<PathCaseConflictItem | FileDirConflictItem> {
  const root = makeTrieNode();

  const insert = (entry: FileEntry, side: "local" | "remote") => {
    const parts = entry.path.split("/");
    let node = root;
    let prefix = "";
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      prefix = prefix ? `${prefix}/${part}` : part;
      const key = foldPath(part);
      let child = node.children.get(key);
      if (!child) {
        child = makeTrieNode();
        node.children.set(key, child);
      }
      if (side === "local") {
        child.localSpellings.add(part);
        child.localPrefix ??= prefix;
      } else {
        child.remoteSpellings.add(part);
        child.remotePrefix ??= prefix;
      }
      const isLast = i === parts.length - 1;
      if (isLast) {
        if (side === "local") child.localAsFile.push(entry);
        else child.remoteAsFile.push(entry);
      } else {
        if (side === "local") child.localUnderDir.push(entry);
        else child.remoteUnderDir.push(entry);
      }
      node = child;
    }
  };

  for (const entry of localCandidateEntries) {
    if (!isConfigPath(entry.path)) insert(entry, "local");
  }
  for (const entry of serverKeptEntries) {
    if (!isConfigPath(entry.path)) insert(entry, "remote");
  }

  const results: Array<PathCaseConflictItem | FileDirConflictItem> = [];
  const now = new Date().toISOString();

  const collectDiskUnderPrefix = (prefix: string, isDir: boolean, fallback: FileEntry[]): FileEntry[] => {
    const found: FileEntry[] = [];
    const prefixSlash = prefix + "/";
    for (const entry of allLocalDisk.values()) {
      if (isDir ? entry.path.startsWith(prefixSlash) : entry.path === prefix) {
        found.push(entry);
      }
    }
    return found.length > 0 ? found.sort((a, b) => a.path.localeCompare(b.path)) : [...fallback];
  };

  const walk = (node: TrieNode) => {
    for (const child of node.children.values()) {
      const localHasFile = child.localAsFile.length > 0;
      const localHasDir = child.localUnderDir.length > 0;
      const remoteHasFile = child.remoteAsFile.length > 0;
      const remoteHasDir = child.remoteUnderDir.length > 0;

      // File vs Directory collision across local and remote.
      if ((localHasFile && remoteHasDir) || (remoteHasFile && localHasDir)) {
        const localKind: "file" | "dir" = localHasFile ? "file" : "dir";
        const remoteKind: "file" | "dir" = remoteHasFile ? "file" : "dir";
        const conflictRootLocal = child.localPrefix!;
        const conflictRootRemote = child.remotePrefix!;
        const localEntries = collectDiskUnderPrefix(
          conflictRootLocal,
          localKind === "dir",
          [...child.localAsFile, ...child.localUnderDir],
        );
        const remoteEntries = [...child.remoteAsFile, ...child.remoteUnderDir]
          .sort((a, b) => a.path.localeCompare(b.path));
        results.push({
          id: randomUUID(),
          kind: "file-dir",
          conflictRootLocal,
          conflictRootRemote,
          localKind,
          remoteKind,
          localEntries,
          remoteEntries,
          detectedAt: now,
        });
        continue;
      }

      // Case-only spelling collision at this segment between local and remote.
      if (child.localSpellings.size > 0 && child.remoteSpellings.size > 0) {
        const localSpelling = [...child.localSpellings][0];
        const remoteSpelling = [...child.remoteSpellings][0];
        if (localSpelling !== remoteSpelling) {
          const isFolder = localHasDir || remoteHasDir;
          const conflictPrefixLocal = child.localPrefix!;
          const conflictPrefixRemote = child.remotePrefix!;
          const localEntries = collectDiskUnderPrefix(
            conflictPrefixLocal,
            isFolder,
            [...child.localAsFile, ...child.localUnderDir],
          );
          const remoteEntries = [...child.remoteAsFile, ...child.remoteUnderDir]
            .sort((a, b) => a.path.localeCompare(b.path));

          let same = localEntries.length === remoteEntries.length;
          if (same) {
            const remoteByRel = new Map(remoteEntries.map((entry) => [
              isFolder ? entry.path.slice(conflictPrefixRemote.length) : "",
              entry,
            ]));
            for (const loc of localEntries) {
              const rel = isFolder ? loc.path.slice(conflictPrefixLocal.length) : "";
              const rem = remoteByRel.get(rel);
              if (!rem || !sameContent(loc, rem)) {
                same = false;
                break;
              }
            }
          }

          results.push({
            id: randomUUID(),
            kind: "path-case",
            conflictPrefixLocal,
            conflictPrefixRemote,
            isFolder,
            localEntries,
            remoteEntries,
            sameContent: same,
            detectedAt: now,
          });
          continue;
        }
      }

      walk(child);
    }
  };

  walk(root);
  return results;
}

export function pathUnderFoldedRoot(path: string, foldedRoot: string): boolean {
  const folded = foldPath(path);
  return folded === foldedRoot || folded.startsWith(foldedRoot + "/");
}

function entryFromBytes(path: string, bytes: Uint8Array): FileEntry {
  return { path, hash: sha256(bytes), size: bytes.byteLength };
}

async function loadRemoteBlob(
  entry: FileEntry,
  store: StateStore,
  remote: SyncRemote,
): Promise<Uint8Array> {
  const cached = await store.readConflictBlob(entry.hash);
  if (cached && cached.byteLength === entry.size && sha256(cached) === entry.hash) {
    return cached;
  }
  return remote.downloadBlob(entry);
}

export interface ApplyResult {
  appliedIds: string[];
  staleIds: string[];
  errors: string[];
}

export async function applyConflictResolutions(
  connection: Connection,
  store: StateStore,
  files: VaultFiles,
  remote: SyncRemote,
  items: readonly ConflictItem[],
  resolutions: ReadonlyMap<string, ConflictResolution>,
  signal: AbortSignal,
): Promise<ApplyResult> {
  if (!connection.vaultId) throw new Error("当前仓库尚未关联云端。");
  await files.flushOpenEditors();

  const current: Current | null = await remote.readManifest();
  if (!current || current.manifest.vaultId !== connection.vaultId) {
    throw new Error("云端仓库缺失或 Vault ID 已变化，请检查服务配置。");
  }
  const serverMap = new Map(current.manifest.files.map((e) => [e.path, e]));

  const savedState: SyncState = (await store.readSyncState(connection)) ?? {
    schemaVersion: 1,
    url: connection.url,
    vaultId: connection.vaultId,
    deviceId: connection.deviceId,
    files: [],
    pending: null,
  };
  const baseline = new Map(savedState.files.map((e) => [e.path, e]));
  const backup = async (path: string, bytes: Uint8Array) => {
    await store.saveRecovery(path, bytes);
  };

  const appliedIds: string[] = [];
  const staleIds: string[] = [];
  const errors: string[] = [];

  for (const item of items) {
    const resolution = resolutions.get(item.id);
    if (!resolution) continue;
    signal.throwIfAborted();

    try {
      if (item.kind === "text" && resolution.kind === "text") {
        const localBytes = await files.readFile(item.path);
        const latestRemote = serverMap.get(item.path);
        if (!localBytes || !sameContent(entryFromBytes(item.path, localBytes), item.localEntry) ||
            !latestRemote || !sameContent(latestRemote, item.remoteEntry)) {
          staleIds.push(item.id);
          continue;
        }
        if (resolution.action === "keep-local") {
          baseline.set(item.path, item.remoteEntry);
        } else if (resolution.action === "keep-remote") {
          const remoteBytes = await loadRemoteBlob(item.remoteEntry, store, remote);
          await files.replaceFile(item.path, remoteBytes, backup);
          baseline.set(item.path, item.remoteEntry);
        } else if (resolution.action === "merged") {
          await files.replaceFile(item.path, resolution.bytes, backup);
          baseline.set(item.path, item.remoteEntry);
        } else {
          if (!files.includesPath(resolution.copyPath)) {
            throw new Error(`无效的副本路径：${resolution.copyPath}`);
          }
          const allExisting = [
            ...(await files.listPaths()),
            ...current.manifest.files.map((f) => f.path),
          ];
          if (hasTargetCollision(resolution.copyPath, allExisting)) {
            throw new Error(`副本路径已存在或与现有目录冲突：${resolution.copyPath}`);
          }
          const remoteBytes = await loadRemoteBlob(item.remoteEntry, store, remote);
          await files.writeFile(resolution.copyPath, localBytes);
          await files.replaceFile(item.path, remoteBytes, backup);
          baseline.set(item.path, item.remoteEntry);
        }
        appliedIds.push(item.id);
      } else if (item.kind === "binary" && resolution.kind === "binary") {
        const localBytes = await files.readFile(item.path);
        const latestRemote = serverMap.get(item.path);
        if (!localBytes || !sameContent(entryFromBytes(item.path, localBytes), item.localEntry) ||
            !latestRemote || !sameContent(latestRemote, item.remoteEntry)) {
          staleIds.push(item.id);
          continue;
        }
        if (resolution.action === "keep-local") {
          baseline.set(item.path, item.remoteEntry);
        } else if (resolution.action === "keep-remote") {
          const remoteBytes = await loadRemoteBlob(item.remoteEntry, store, remote);
          await files.replaceFile(item.path, remoteBytes, backup);
          baseline.set(item.path, item.remoteEntry);
        } else {
          if (!files.includesPath(resolution.copyPath)) {
            throw new Error(`无效的副本路径：${resolution.copyPath}`);
          }
          const allExisting = [
            ...(await files.listPaths()),
            ...current.manifest.files.map((f) => f.path),
          ];
          if (hasTargetCollision(resolution.copyPath, allExisting)) {
            throw new Error(`副本路径已存在或与现有目录冲突：${resolution.copyPath}`);
          }
          const remoteBytes = await loadRemoteBlob(item.remoteEntry, store, remote);
          await files.writeFile(resolution.copyPath, localBytes);
          await files.replaceFile(item.path, remoteBytes, backup);
          baseline.set(item.path, item.remoteEntry);
        }
        appliedIds.push(item.id);
      } else if (item.kind === "modify-delete" && resolution.kind === "modify-delete") {
        if (item.direction === "local-edited-remote-deleted") {
          const localBytes = await files.readFile(item.path);
          if (!localBytes || !sameContent(entryFromBytes(item.path, localBytes), item.modifiedEntry) ||
              serverMap.has(item.path)) {
            staleIds.push(item.id);
            continue;
          }
          if (resolution.action === "keep-modified") {
            baseline.delete(item.path);
          } else {
            await files.removeFile(item.path, backup);
            baseline.delete(item.path);
          }
        } else {
          const localBytes = await files.readFile(item.path);
          const latestRemote = serverMap.get(item.path);
          if (localBytes !== null || !latestRemote || !sameContent(latestRemote, item.modifiedEntry)) {
            staleIds.push(item.id);
            continue;
          }
          if (resolution.action === "keep-modified") {
            const remoteBytes = await loadRemoteBlob(item.modifiedEntry, store, remote);
            await files.writeFile(item.path, remoteBytes);
            baseline.set(item.path, item.modifiedEntry);
          } else {
            baseline.set(item.path, item.modifiedEntry);
          }
        }
        appliedIds.push(item.id);
      } else if (item.kind === "path-case" && resolution.kind === "path-case") {
        let stale = false;
        for (const loc of item.localEntries) {
          const bytes = await files.readFile(loc.path);
          if (!bytes || !sameContent(entryFromBytes(loc.path, bytes), loc)) {
            stale = true;
            break;
          }
        }
        for (const rem of item.remoteEntries) {
          const latest = serverMap.get(rem.path);
          if (!latest || !sameContent(latest, rem)) {
            stale = true;
            break;
          }
        }
        if (stale) {
          staleIds.push(item.id);
          continue;
        }

        if (resolution.action === "use-remote") {
          if (item.isFolder || item.sameContent) {
            await files.renamePath(item.conflictPrefixLocal, item.conflictPrefixRemote, resolution.updateLinks);
            for (const loc of item.localEntries) baseline.delete(loc.path);
            if (item.sameContent) {
              for (const rem of item.remoteEntries) baseline.set(rem.path, rem);
            }
          } else {
            // Single file with different content: remove local (to recovery) and place remote.
            for (const loc of item.localEntries) {
              await files.removeFile(loc.path, backup);
              baseline.delete(loc.path);
            }
            for (const rem of item.remoteEntries) {
              const bytes = await loadRemoteBlob(rem, store, remote);
              await files.writeFile(rem.path, bytes);
              baseline.set(rem.path, rem);
            }
          }
        } else if (resolution.action === "use-remote-name-keep-local") {
          await files.renamePath(item.conflictPrefixLocal, item.conflictPrefixRemote, resolution.updateLinks);
          for (const loc of item.localEntries) baseline.delete(loc.path);
          for (const rem of item.remoteEntries) baseline.set(rem.path, rem);
        } else if (resolution.action === "use-local") {
          if (item.isFolder) {
            const localFolded = new Set(item.localEntries.map((e) => foldPath(e.path)));
            for (const rem of item.remoteEntries) {
              const rel = rem.path.slice(item.conflictPrefixRemote.length);
              const target = item.conflictPrefixLocal + rel;
              if (!localFolded.has(foldPath(target))) {
                const bytes = await loadRemoteBlob(rem, store, remote);
                await files.writeFile(target, bytes);
              }
              baseline.set(rem.path, rem);
            }
          } else {
            for (const rem of item.remoteEntries) baseline.set(rem.path, rem);
          }
        } else {
          const target = resolution.newLocalPrefix.trim().replace(/^\/+|\/+$/g, "");
          if (!files.includesPath(target)) {
            throw new Error(`无效的重命名路径：${target}`);
          }
          if (foldPath(target) === foldPath(item.conflictPrefixLocal)) {
            throw new Error("新路径不能与原路径仅大小写不同，请换一个名称。");
          }
          const allExisting = [
            ...(await files.listPaths()),
            ...current.manifest.files.map((f) => f.path),
          ];
          if (hasTargetCollision(target, allExisting)) {
            throw new Error(`目标路径已存在或与现有目录冲突：${target}`);
          }
          await files.renamePath(item.conflictPrefixLocal, target, resolution.updateLinks);
          for (const loc of item.localEntries) baseline.delete(loc.path);
        }
        appliedIds.push(item.id);
      } else if (item.kind === "file-dir" && resolution.kind === "file-dir") {
        let stale = false;
        for (const loc of item.localEntries) {
          const bytes = await files.readFile(loc.path);
          if (!bytes || !sameContent(entryFromBytes(loc.path, bytes), loc)) {
            stale = true;
            break;
          }
        }
        for (const rem of item.remoteEntries) {
          const latest = serverMap.get(rem.path);
          if (!latest || !sameContent(latest, rem)) {
            stale = true;
            break;
          }
        }
        if (stale) {
          staleIds.push(item.id);
          continue;
        }

        if (resolution.action === "rename-local") {
          const target = resolution.newLocalPath.trim().replace(/^\/+|\/+$/g, "");
          if (!files.includesPath(target)) {
            throw new Error(`无效的重命名路径：${target}`);
          }
          const allExisting = [
            ...(await files.listPaths()),
            ...current.manifest.files.map((f) => f.path),
          ];
          if (hasTargetCollision(target, allExisting)) {
            throw new Error(`目标路径已存在或与现有目录冲突：${target}`);
          }
          await files.renamePath(item.conflictRootLocal, target, resolution.updateLinks);
          for (const loc of item.localEntries) baseline.delete(loc.path);
        } else if (resolution.action === "keep-remote") {
          for (const loc of item.localEntries) {
            await files.removeFile(loc.path, backup);
            baseline.delete(loc.path);
          }
        } else {
          for (const rem of item.remoteEntries) baseline.set(rem.path, rem);
        }
        appliedIds.push(item.id);
      }
    } catch (error) {
      errors.push(`${conflictLabel(item)}：${error instanceof Error ? error.message : "应用失败"}`);
    }
  }

  if (appliedIds.length > 0) {
    await store.writeSyncState({
      ...savedState,
      files: [...baseline.values()],
      pending: null,
    });
    const appliedSet = new Set(appliedIds);
    const remaining = items.filter((item) => !appliedSet.has(item.id));
    await writePendingConflicts(store, connection, remaining);
  }

  return { appliedIds, staleIds, errors };
}
