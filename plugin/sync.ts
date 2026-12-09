import { randomUUID } from "node:crypto";
import {
  type FileEntry,
  type PublishManifest,
  findPathConflict,
  foldPath,
  isConfigPath,
  isValidPath,
  MAX_MANIFEST_BYTES,
  sameContent,
} from "../shared/protocol";
import {
  type ConflictItem,
  conflictFoldedRoots,
  detectMediaType,
  findPathConflictGroups,
  pathUnderFoldedRoot,
  writePendingConflicts,
} from "./conflicts";
import { canMergeText, mergeMarkdown } from "./merge";
import { type Current, sha256, type SyncRemote } from "./remote";
import type { Connection, PendingPublish, StateStore, SyncState } from "./state";
import type { VaultFiles } from "./vault-files";

export interface SyncOutcome {
  connection: Connection;
  message: string;
  conflicts: ConflictItem[];
}

const fileMap = (files: readonly FileEntry[]) => new Map(files.map((entry) => [entry.path, entry]));

function entryFor(path: string, bytes: Uint8Array): FileEntry {
  return { path, hash: sha256(bytes), size: bytes.byteLength };
}

function formatConflictStamp(date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}-${pad(date.getMinutes())}-${pad(date.getSeconds())}`;
}

export function conflictCopyPath(originalPath: string, occupiedFolded: Set<string>, now = new Date()): string {
  const slash = originalPath.lastIndexOf("/");
  const dir = slash >= 0 ? originalPath.slice(0, slash + 1) : "";
  const name = slash >= 0 ? originalPath.slice(slash + 1) : originalPath;
  const dot = name.lastIndexOf(".");
  const hasExt = dot > 0;
  const rawStem = hasExt ? name.slice(0, dot) : name;
  const ext = hasExt ? name.slice(dot) : "";
  const stamp = formatConflictStamp(now);

  for (let index = 1; index < 1000; index++) {
    const suffix = index === 1 ? ` (conflict ${stamp})` : ` (conflict ${stamp} ${index})`;
    let stem = rawStem;
    // Trim stem if needed so the generated path stays within protocol byte limits.
    while (stem.length > 1 && !isValidPath(`${dir}${stem}${suffix}${ext}`)) {
      stem = stem.slice(0, -1).trimEnd();
    }
    const candidate = `${dir}${stem}${suffix}${ext}`;
    const folded = foldPath(candidate);
    if (isValidPath(candidate) && !occupiedFolded.has(folded)) {
      occupiedFolded.add(folded);
      return candidate;
    }
  }
  throw new Error(`无法为冲突文件生成副本路径：${originalPath}`);
}

async function refreshManifest(remote: SyncRemote, vaultId: string): Promise<Current> {
  const current = await remote.readManifest();
  if (!current || current.manifest.vaultId !== vaultId) {
    throw new Error("云端仓库缺失或 Vault ID 已变化，请检查服务配置。");
  }
  return current;
}

async function publishWithRetry(
  remote: SyncRemote,
  pending: PendingPublish,
  signal: AbortSignal,
): Promise<{ committed: boolean; current?: Current }> {
  const { request, etag } = pending;
  for (let attempt = 0; ; attempt++) {
    let lastError = new Error("同步期间云端已被其他设备更新，请重试。");
    signal.throwIfAborted();
    try {
      if (await remote.publishManifest(request, etag)) return { committed: true };
    } catch (cause) {
      if (signal.aborted) throw cause;
      if (cause instanceof Error) lastError = cause;
    }
    const vault = await remote.readVault();
    if (vault.vaultId !== request.vaultId) throw new Error("服务端 Vault ID 已变化。");
    if (vault.current?.manifest.receipts[request.deviceId] === request.operationId) {
      return { committed: true, current: vault.current };
    }
    const latestEtag = vault.current?.etag ?? null;
    if (latestEtag !== etag) return { committed: false, current: vault.current ?? undefined };
    if (attempt === 1) throw lastError;
  }
}

function advanceBaseline(state: SyncState, uploads: readonly FileEntry[], removals: readonly string[]): SyncState {
  const files = fileMap(state.files);
  for (const path of removals) files.delete(path);
  for (const entry of uploads) files.set(entry.path, entry);
  return { ...state, files: [...files.values()], pending: null };
}

export async function setupUpload(
  connection: Connection,
  store: StateStore,
  files: VaultFiles,
  remote: SyncRemote,
  signal: AbortSignal,
): Promise<SyncOutcome> {
  await files.flushOpenEditors();
  const saved = await store.readSyncState(connection);
  const { vaultId, current } = await remote.readVault();
  const pendingFirst = saved?.pending?.etag === null ? saved.pending : null;
  if (pendingFirst && saved?.vaultId !== vaultId) throw new Error("服务端 Vault ID 已变化。");
  if (!pendingFirst && current) {
    throw new Error("云端已有笔记副本，请改选「从云端下载」。");
  }

  let pending: PendingPublish;
  if (pendingFirst) {
    pending = pendingFirst;
  } else {
    const paths = await files.listPaths();
    const conflict = findPathConflict(paths);
    if (conflict) {
      throw new Error(`本地存在大小写或目录冲突：${conflict[0]} 与 ${conflict[1]}，请先重命名后再上传。`);
    }
    const entries: FileEntry[] = [];
    for (const path of paths) {
      signal.throwIfAborted();
      const bytes = await files.readFile(path);
      if (bytes === null) throw new Error(`扫描期间文件消失：${path}`);
      entries.push(entryFor(path, bytes));
    }
    const request: PublishManifest = {
      schemaVersion: 1,
      vaultId,
      deviceId: connection.deviceId,
      operationId: randomUUID(),
      files: entries,
    };
    if (new TextEncoder().encode(JSON.stringify(request)).byteLength > MAX_MANIFEST_BYTES) {
      throw new Error("文件清单超过服务端 2 MiB 限制。");
    }
    const uploaded = new Set<string>();
    for (const entry of entries) {
      signal.throwIfAborted();
      if (uploaded.has(entry.hash)) continue;
      const bytes = await files.readFile(entry.path);
      if (bytes === null) throw new Error(`上传期间文件消失：${entry.path}`);
      await remote.uploadBlob(entry, bytes);
      uploaded.add(entry.hash);
    }
    pending = { kind: "publish", etag: null, request, uploads: entries, removals: [] };
    await store.writeSyncState({
      schemaVersion: 1,
      url: connection.url,
      vaultId,
      deviceId: connection.deviceId,
      files: [],
      pending,
    });
  }

  let committed = current?.manifest.receipts[connection.deviceId] === pending.request.operationId;
  if (!committed && !current) {
    committed = (await publishWithRetry(remote, pending, signal)).committed;
  }
  if (!committed) {
    await store.writeSyncState({
      schemaVersion: 1,
      url: connection.url,
      vaultId,
      deviceId: connection.deviceId,
      files: [],
      pending: null,
    });
    throw new Error("另一台设备已创建云端副本，请改选「从云端下载」。");
  }

  const linked: Connection = { ...connection, vaultId };
  await store.writeConnection(linked);
  await store.writeSyncState({
    schemaVersion: 1,
    url: connection.url,
    vaultId,
    deviceId: connection.deviceId,
    files: pending.request.files,
    pending: null,
  });
  await writePendingConflicts(store, linked, []);
  return {
    connection: linked,
    message: `已创建云端副本，共上传 ${pending.request.files.length} 个文件。`,
    conflicts: [],
  };
}

export async function setupDownload(
  connection: Connection,
  store: StateStore,
  files: VaultFiles,
  remote: SyncRemote,
  signal: AbortSignal,
): Promise<SyncOutcome> {
  await files.flushOpenEditors();
  const { vaultId, current } = await remote.readVault();
  if (!current) throw new Error("云端还没有笔记副本，请先在来源 Mac 上点击「上传本机笔记」。");

  const snapshot = current.manifest.files.filter(({ path }) => files.includesPath(path));
  const localPaths = await files.listPaths();
  const occupied = new Set<string>([
    ...snapshot.map(({ path }) => foldPath(path)),
    ...localPaths.map((path) => foldPath(path)),
  ]);
  const backup = async (path: string, bytes: Uint8Array) => {
    await store.saveRecovery(path, bytes);
  };

  let downloaded = 0;
  let conflicts = 0;
  for (const entry of snapshot) {
    signal.throwIfAborted();
    const existing = await files.readFile(entry.path);
    if (existing && sameContent(entryFor(entry.path, existing), entry)) continue;
    const remoteBytes = await remote.downloadBlob(entry);
    signal.throwIfAborted();
    if (existing) {
      if (!isConfigPath(entry.path)) {
        const copyPath = conflictCopyPath(entry.path, occupied);
        await files.writeFile(copyPath, existing);
        conflicts++;
      }
      await files.replaceFile(entry.path, remoteBytes, backup);
    } else {
      await files.writeFile(entry.path, remoteBytes);
    }
    downloaded++;
  }

  const linked: Connection = { ...connection, vaultId };
  await store.writeConnection(linked);
  await store.writeSyncState({
    schemaVersion: 1,
    url: connection.url,
    vaultId,
    deviceId: connection.deviceId,
    files: snapshot,
    pending: null,
  });
  await writePendingConflicts(store, linked, []);
  const conflictNote = conflicts ? `，${conflicts} 个同名冲突已另存本地副本` : "";
  return {
    connection: linked,
    message: `已关联云端，下载 ${downloaded} 个文件${conflictNote}。`,
    conflicts: [],
  };
}

export async function syncVault(
  connection: Connection,
  store: StateStore,
  files: VaultFiles,
  remote: SyncRemote,
  signal: AbortSignal,
): Promise<SyncOutcome> {
  if (!connection.vaultId) throw new Error("当前仓库尚未关联云端。");
  await files.flushOpenEditors();

  let current = await refreshManifest(remote, connection.vaultId);
  let state: SyncState = (await store.readSyncState(connection)) ?? {
    schemaVersion: 1,
    url: connection.url,
    vaultId: connection.vaultId,
    deviceId: connection.deviceId,
    files: [],
    pending: null,
  };

  // Reconcile any previously unconfirmed publication first.
  if (state.pending) {
    const pending = state.pending;
    let committed = current.manifest.receipts[state.deviceId] === pending.request.operationId;
    if (!committed && current.etag === pending.etag) {
      const result = await publishWithRetry(remote, pending, signal);
      committed = result.committed;
      current = result.current ?? await refreshManifest(remote, state.vaultId);
    }
    state = committed
      ? advanceBaseline(state, pending.uploads, pending.removals)
      : { ...state, pending: null };
    await store.writeSyncState(state);
  }

  const backup = async (path: string, bytes: Uint8Array) => {
    await store.saveRecovery(path, bytes);
  };
  const totals = { uploaded: 0, downloaded: 0, removedServer: 0, removedLocal: 0, merged: 0 };

  for (let attempt = 0; attempt < 3; attempt++) {
    signal.throwIfAborted();
    const base = fileMap(state.files.filter(({ path }) => files.includesPath(path)));
    const server = fileMap(current.manifest.files.filter(({ path }) => files.includesPath(path)));
    const disk = new Map<string, FileEntry>();
    for (const path of await files.listPaths()) {
      signal.throwIfAborted();
      const bytes = await files.readFile(path);
      if (bytes !== null) disk.set(path, entryFor(path, bytes));
    }

    let uploads: FileEntry[] = [];
    let diskReadyUploads: FileEntry[] = [];
    const memoryBlobs = new Map<string, Uint8Array>();
    const localPayloads = new Map<string, Uint8Array>();
    let serverRemovals: string[] = [];
    let localRemovals: FileEntry[] = [];
    let replacements: FileEntry[] = [];
    let downloads: FileEntry[] = [];
    let detectedConflicts: ConflictItem[] = [];
    const blobsToCache = new Map<string, Uint8Array>();
    const remoteEntriesToCache = new Map<string, FileEntry>();
    const deferredPaths = new Set<string>();
    let mergedCount = 0;
    const nowIso = new Date().toISOString();

    for (const path of new Set([...base.keys(), ...disk.keys(), ...server.keys()])) {
      signal.throwIfAborted();
      const previous = base.get(path);
      const ours = disk.get(path);
      const theirs = server.get(path);

      if (!ours || !theirs) {
        if (ours) {
          if (!previous) {
            uploads.push(ours);
            diskReadyUploads.push(ours);
          } else if (sameContent(ours, previous)) {
            localRemovals.push(ours);
          } else if (isConfigPath(path)) {
            // Keep .obsidian config edits silently without interrupting the user.
            uploads.push(ours);
            diskReadyUploads.push(ours);
          } else {
            const localBytes = await files.readFile(path);
            if (!localBytes || !sameContent(ours, entryFor(path, localBytes))) {
              throw new Error(`同步期间文件被修改，请重试：${path}`);
            }
            const mtime = await files.statMtime(path);
            detectedConflicts.push({
              id: randomUUID(),
              kind: "modify-delete",
              path,
              direction: "local-edited-remote-deleted",
              modifiedEntry: ours,
              baseEntry: previous,
              isText: canMergeText(localBytes),
              mediaType: detectMediaType(path),
              localMtimeMs: mtime,
              detectedAt: nowIso,
            });
            remoteEntriesToCache.set(previous.hash, previous);
            deferredPaths.add(path);
          }
        } else if (theirs) {
          if (!previous) {
            downloads.push(theirs);
          } else if (sameContent(theirs, previous)) {
            serverRemovals.push(path);
          } else if (isConfigPath(path)) {
            downloads.push(theirs);
          } else {
            const remoteBytes = await remote.downloadBlob(theirs);
            signal.throwIfAborted();
            blobsToCache.set(theirs.hash, remoteBytes);
            remoteEntriesToCache.set(previous.hash, previous);
            detectedConflicts.push({
              id: randomUUID(),
              kind: "modify-delete",
              path,
              direction: "remote-edited-local-deleted",
              modifiedEntry: theirs,
              baseEntry: previous,
              isText: canMergeText(remoteBytes),
              mediaType: detectMediaType(path),
              localMtimeMs: null,
              detectedAt: nowIso,
            });
            deferredPaths.add(path);
          }
        }
        continue;
      }

      if (sameContent(ours, theirs)) continue;

      if (isConfigPath(path)) {
        if (previous && sameContent(theirs, previous)) {
          uploads.push(ours);
          diskReadyUploads.push(ours);
        } else {
          replacements.push(theirs);
        }
        continue;
      }

      if (previous && sameContent(theirs, previous)) {
        uploads.push(ours);
        diskReadyUploads.push(ours);
      } else if (previous && sameContent(ours, previous)) {
        replacements.push(theirs);
      } else {
        const localBytes = await files.readFile(path);
        if (!localBytes || !sameContent(ours, entryFor(path, localBytes))) {
          throw new Error(`同步期间文件被修改，请重试：${path}`);
        }
        const [remoteBytes, baseBytes] = await Promise.all([
          remote.downloadBlob(theirs),
          previous ? remote.downloadBlob(previous) : Promise.resolve(null),
        ]);
        signal.throwIfAborted();

        if (previous && baseBytes && path.toLowerCase().endsWith(".md")) {
          const merged = await mergeMarkdown(baseBytes, localBytes, remoteBytes, signal);
          if (merged) {
            const target = entryFor(path, merged);
            if (!sameContent(target, theirs)) {
              uploads.push(target);
              memoryBlobs.set(path, merged);
              if (sameContent(target, ours)) diskReadyUploads.push(target);
            }
            if (!sameContent(target, ours)) {
              replacements.push(target);
              localPayloads.set(path, merged);
            }
            mergedCount++;
            continue;
          }
        }

        blobsToCache.set(theirs.hash, remoteBytes);
        const bothText = canMergeText(localBytes) && canMergeText(remoteBytes);
        if (bothText) {
          if (previous && baseBytes) blobsToCache.set(previous.hash, baseBytes);
          detectedConflicts.push({
            id: randomUUID(),
            kind: "text",
            path,
            localEntry: ours,
            remoteEntry: theirs,
            baseEntry: previous ?? null,
            detectedAt: nowIso,
          });
        } else {
          const mtime = await files.statMtime(path);
          detectedConflicts.push({
            id: randomUUID(),
            kind: "binary",
            path,
            mediaType: detectMediaType(path),
            localEntry: ours,
            remoteEntry: theirs,
            localMtimeMs: mtime,
            detectedAt: nowIso,
          });
        }
        deferredPaths.add(path);
      }
    }

    // Isolate cross-device case & file-vs-dir path conflicts so all unrelated files still sync cleanly.
    const serverRemovalSet = new Set(serverRemovals);
    const serverKeptEntries = [...server.values()].filter((e) => !serverRemovalSet.has(e.path));
    const localCandidateEntries = [...uploads];
    for (const conflict of detectedConflicts) {
      if (conflict.kind === "modify-delete" && conflict.direction === "local-edited-remote-deleted") {
        localCandidateEntries.push(conflict.modifiedEntry);
      }
    }
    const pathConflicts = findPathConflictGroups(localCandidateEntries, serverKeptEntries, disk);
    if (pathConflicts.length > 0) {
      const conflictRoots = pathConflicts.flatMap(conflictFoldedRoots);
      const isConflictedPath = (path: string) => conflictRoots.some((root) => pathUnderFoldedRoot(path, root));

      uploads = uploads.filter((e) => !isConflictedPath(e.path));
      diskReadyUploads = diskReadyUploads.filter((e) => !isConflictedPath(e.path));
      serverRemovals = serverRemovals.filter((p) => !isConflictedPath(p));
      localRemovals = localRemovals.filter((e) => !isConflictedPath(e.path));
      replacements = replacements.filter((e) => !isConflictedPath(e.path));
      downloads = downloads.filter((e) => !isConflictedPath(e.path));
      detectedConflicts = detectedConflicts.filter((item) => {
        if (item.kind === "text" || item.kind === "binary" || item.kind === "modify-delete") {
          return !isConflictedPath(item.path);
        }
        return true;
      });

      for (const p of new Set([...base.keys(), ...disk.keys(), ...server.keys()])) {
        if (isConflictedPath(p)) deferredPaths.add(p);
      }
      for (const item of pathConflicts) {
        for (const rem of item.remoteEntries) remoteEntriesToCache.set(rem.hash, rem);
      }
      detectedConflicts.push(...pathConflicts);
    }

    const nextMap = fileMap(current.manifest.files);
    for (const path of serverRemovals) nextMap.delete(path);
    for (const entry of uploads) nextMap.set(entry.path, entry);
    const nextFiles = [...nextMap.values()];
    const pathConflict = findPathConflict(nextFiles.map(({ path }) => path));
    if (pathConflict) {
      throw new Error(`路径大小写或目录冲突：${pathConflict[0]} 与 ${pathConflict[1]}，请先重命名其中一个。`);
    }

    let superseded = false;
    let latestAfterPublish: Current | undefined;
    if (uploads.length || serverRemovals.length) {
      const uploadedHashes = new Set<string>();
      for (const entry of uploads) {
        signal.throwIfAborted();
        if (uploadedHashes.has(entry.hash)) continue;
        const bytes = memoryBlobs.get(entry.path) ?? await files.readFile(entry.path);
        if (!bytes) throw new Error(`上传期间文件消失：${entry.path}`);
        await remote.uploadBlob(entry, bytes);
        uploadedHashes.add(entry.hash);
      }
      const pending: PendingPublish = {
        kind: "publish",
        etag: current.etag,
        uploads: diskReadyUploads,
        removals: serverRemovals,
        request: {
          schemaVersion: 1,
          vaultId: state.vaultId,
          deviceId: state.deviceId,
          operationId: randomUUID(),
          files: nextFiles,
        },
      };
      signal.throwIfAborted();
      await store.writeSyncState({ ...state, pending });
      const result = await publishWithRetry(remote, pending, signal);
      if (!result.committed) {
        await store.writeSyncState({ ...state, pending: null });
        current = result.current ?? await refreshManifest(remote, state.vaultId);
        continue;
      }
      latestAfterPublish = result.current;
      superseded = !!result.current && result.current.manifest.revision !== pending.request.operationId;
      state = advanceBaseline(state, diskReadyUploads, serverRemovals);
      await store.writeSyncState(state);
      totals.uploaded += uploads.length;
      totals.removedServer += serverRemovals.length;
    } else if (localRemovals.length) {
      // Confirm remotely-deleted files haven't been recreated right before deleting locally.
      const latest = await refreshManifest(remote, state.vaultId);
      const latestPaths = new Set(latest.manifest.files.map(({ path }) => path));
      if (localRemovals.some(({ path }) => latestPaths.has(path))) {
        current = latest;
        continue;
      }
    }

    // Apply local mutations: removals FIRST so case-only renames and file<->folder swaps never collide.
    if (!superseded) {
      for (const entry of localRemovals) {
        signal.throwIfAborted();
        await files.removeFile(entry.path, backup);
        totals.removedLocal++;
      }
    }
    for (const entry of replacements) {
      signal.throwIfAborted();
      const bytes = localPayloads.get(entry.path) ?? await remote.downloadBlob(entry);
      await files.replaceFile(entry.path, bytes, backup);
      totals.downloaded++;
    }
    if (!superseded) {
      for (const entry of downloads) {
        signal.throwIfAborted();
        const bytes = await remote.downloadBlob(entry);
        await files.writeFile(entry.path, bytes);
        totals.downloaded++;
      }
    }

    totals.merged += mergedCount;

    if (superseded && latestAfterPublish) {
      state = advanceBaseline(state, replacements, []);
      await store.writeSyncState(state);
      current = latestAfterPublish;
      continue;
    }

    // Cache blobs needed for offline inspection in the conflict resolution modal.
    if (detectedConflicts.length > 0) {
      for (const [hash, bytes] of blobsToCache) {
        signal.throwIfAborted();
        await store.saveConflictBlob(hash, bytes);
      }
      for (const [hash, entry] of remoteEntriesToCache) {
        if (blobsToCache.has(hash)) continue;
        signal.throwIfAborted();
        const existingBlob = await store.readConflictBlob(hash);
        if (existingBlob && existingBlob.byteLength === entry.size && sha256(existingBlob) === hash) continue;
        const bytes = await remote.downloadBlob(entry);
        await store.saveConflictBlob(hash, bytes);
      }
    }
    await writePendingConflicts(store, connection, detectedConflicts);

    // Build next baseline: advance every resolved path, while keeping deferred conflict paths at their prior baseline.
    const nextBaseline = fileMap(nextFiles.filter(({ path }) => files.includesPath(path)));
    for (const path of deferredPaths) {
      const prev = base.get(path);
      if (prev) nextBaseline.set(path, prev);
      else nextBaseline.delete(path);
    }

    await store.writeSyncState({
      ...state,
      files: [...nextBaseline.values()],
      pending: null,
    });
    await store.pruneRecovery();

    const parts: string[] = [];
    if (totals.uploaded) parts.push(`上传 ${totals.uploaded}`);
    if (totals.downloaded) parts.push(`下载 ${totals.downloaded}`);
    if (totals.removedServer) parts.push(`云端删除 ${totals.removedServer}`);
    if (totals.removedLocal) parts.push(`本地移入恢复区 ${totals.removedLocal}`);
    if (totals.merged) parts.push(`自动合并 ${totals.merged}`);
    if (detectedConflicts.length) parts.push(`待解决冲突 ${detectedConflicts.length}`);
    const message = parts.length ? `同步完成（${parts.join("，")}）。` : "已是最新，无需同步。";
    return { connection, message, conflicts: detectedConflicts };
  }

  throw new Error("同步期间文件持续变化，请稍后重试。");
}
