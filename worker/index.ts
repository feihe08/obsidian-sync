import {
  type BackupEntry,
  type FileEntry,
  type Manifest,
  isHash,
  isManifest,
  isPublishManifest,
  isStrongEtag,
  isUuid,
  isValidBackupId,
  isValidDate,
  MAX_BLOB_BYTES,
  MAX_MANIFEST_BYTES,
} from "../shared/protocol";

interface Env {
  SYNC_BUCKET: R2Bucket;
  VAULT_ID: string;
  SYNC_TOKEN: string;
}

const MANIFEST_KEY = "current.json";
const BLOB_PREFIX = "blobs/";
const BACKUP_PREFIX = "backups/";
const utf8Decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });

type Snapshot = { id?: string; date: string; capturedAt: string; manifest: Manifest };

class RequestError extends Error {
  constructor(readonly status: number, readonly code: string) {
    super(code);
  }
}

function json(data: unknown, status = 200, headers?: HeadersInit): Response {
  const responseHeaders = new Headers(headers);
  responseHeaders.set("Cache-Control", "no-store");
  return Response.json(data, { status, headers: responseHeaders });
}

function error(status: number, code: string): Response {
  return json({ error: code }, status);
}

function contentLength(request: Request, limit: number): number | null {
  const header = request.headers.get("Content-Length");
  if (header === null) return null;
  if (!/^\d+$/.test(header)) throw new RequestError(400, "invalid_content_length");
  const length = Number(header);
  if (length > limit) throw new RequestError(413, "body_too_large");
  return length;
}

async function readBody(body: ReadableStream<Uint8Array> | null, limit: number): Promise<Uint8Array> {
  if (!body) return new Uint8Array(0);
  let bytes = new Uint8Array(0);
  let size = 0;
  const reader = body.getReader();
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) return bytes.subarray(0, size);
      const end = size + value.byteLength;
      if (end > limit) {
        await reader.cancel();
        throw new RequestError(413, "body_too_large");
      }
      if (end > bytes.length) {
        const grown = new Uint8Array(Math.min(limit, Math.max(4096, end, bytes.length * 2)));
        grown.set(bytes.subarray(0, size));
        bytes = grown;
      }
      bytes.set(value, size);
      size = end;
    }
  } finally {
    reader.releaseLock();
  }
}

async function verifyReferences(bucket: R2Bucket, files: FileEntry[], current: Manifest | null): Promise<boolean> {
  const known = new Map(current?.files.map(({ hash, size }) => [hash, size] as const));
  const pending = new Map<string, number>();
  for (const { hash, size } of files) {
    const knownSize = known.get(hash);
    if (knownSize === undefined) pending.set(BLOB_PREFIX + hash, size);
    else if (knownSize !== size) return false;
  }

  if (pending.size <= 24) {
    const entries = [...pending];
    for (let offset = 0; offset < entries.length; offset += 6) {
      const matches = await Promise.all(entries.slice(offset, offset + 6).map(async ([key, size]) =>
        (await bucket.head(key))?.size === size,
      ));
      if (matches.includes(false)) return false;
    }
    return true;
  }

  let cursor: string | undefined;
  for (let page = 0; page < 100; page++) {
    const listed = await bucket.list({ prefix: BLOB_PREFIX, cursor, limit: 1000 });
    for (const { key, size } of listed.objects) {
      const expected = pending.get(key);
      if (expected === undefined) continue;
      if (size !== expected) return false;
      pending.delete(key);
    }
    if (pending.size === 0) return true;
    if (!listed.truncated) return false;
    cursor = listed.cursor;
  }
  throw new RequestError(503, "reference_check_limit");
}

async function publishManifest(request: Request, env: Env): Promise<Response> {
  const updateTag = request.headers.get("If-Match");
  const createTag = request.headers.get("If-None-Match");
  if (updateTag === null && createTag === null) return error(428, "precondition_required");
  const create = updateTag === null && createTag === "*";
  const update = createTag === null && isStrongEtag(updateTag);
  if (!(create || update)) return error(400, "invalid_precondition");

  contentLength(request, MAX_MANIFEST_BYTES);
  const bytes = await readBody(request.body, MAX_MANIFEST_BYTES);
  let input: unknown;
  try {
    input = JSON.parse(utf8Decoder.decode(bytes));
  } catch {
    return error(400, "invalid_manifest");
  }
  if (!isPublishManifest(input)) return error(400, "invalid_manifest");
  if (input.vaultId !== env.VAULT_ID) return error(409, "vault_mismatch");

  const { deviceId, operationId } = input;
  const bucket = env.SYNC_BUCKET;
  const stored = await bucket.get(MANIFEST_KEY);
  const current = stored && await stored.json<Manifest>();
  if (current && (current.vaultId !== env.VAULT_ID || current.schemaVersion !== 1)) {
    return error(409, "vault_mismatch");
  }
  if (current?.receipts[deviceId] === operationId) return json({ operationId });
  if (create ? stored !== null : stored?.httpEtag !== updateTag) return error(412, "precondition_failed");
  if (!await verifyReferences(bucket, input.files, current)) return error(422, "invalid_blob_reference");

  const files = input.files.map(({ path, hash, size }) => ({ path, hash, size }));
  files.sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0);
  const next: Manifest = {
    schemaVersion: 1,
    vaultId: input.vaultId,
    revision: operationId,
    updatedAt: new Date().toISOString(),
    files,
    receipts: { ...current?.receipts, [deviceId]: operationId },
  };
  const onlyIf = new Headers(create ? { "If-None-Match": "*" } : { "If-Match": updateTag! });
  const result = await bucket.put(MANIFEST_KEY, JSON.stringify(next), { onlyIf });
  return result ? json({ operationId }) : error(412, "precondition_failed");
}

function requestedChecksum(hash: string): Uint8Array<ArrayBuffer> {
  const checksum = new Uint8Array(32);
  for (let offset = 0; offset < checksum.length; offset++) {
    checksum[offset] = Number.parseInt(hash.slice(offset * 2, offset * 2 + 2), 16);
  }
  return checksum;
}

async function uploadBlob(request: Request, bucket: R2Bucket, hash: string): Promise<Response> {
  const length = contentLength(request, MAX_BLOB_BYTES);
  let body: ReadableStream<Uint8Array> | Uint8Array;
  let size: number;
  if (request.body && length !== null) {
    body = request.body;
    size = length;
  } else {
    body = await readBody(request.body, MAX_BLOB_BYTES);
    size = body.byteLength;
    if (length !== null && size !== length) return error(400, "invalid_content_length");
  }

  const key = BLOB_PREFIX + hash;
  const checksum = requestedChecksum(hash);
  let stored: R2Object | null;
  try {
    stored = await bucket.put(key, body, {
      onlyIf: new Headers({ "If-None-Match": "*" }),
      sha256: checksum.buffer,
    });
  } catch (failure) {
    if (failure instanceof Error && failure.message.endsWith("(10037)")) {
      return error(400, "checksum_mismatch");
    }
    throw failure;
  }

  const object = stored ?? await bucket.head(key);
  if (object?.size !== size) return error(409, "blob_size_mismatch");
  const verified = object.checksums.sha256;
  if (verified && !new Uint8Array(verified).every((byte, index) => byte === checksum[index])) {
    return error(409, "blob_checksum_mismatch");
  }
  return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
}

// Singapore is UTC+08 year round.
function singaporeDate(time: number): string {
  return new Date(time + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

function backupKey(id: string): string {
  return BACKUP_PREFIX + id + ".json";
}

async function getBackup(bucket: R2Bucket, id: string): Promise<R2ObjectBody | null> {
  const object = await bucket.get(backupKey(id));
  // Keep date-only restore working for legacy snapshots as well as scheduled snapshots.
  if (!object && isValidDate(id)) return bucket.get(backupKey(id + "~scheduled"));
  return object;
}

function backupEntry(object: R2Object): BackupEntry | null {
  if (!object.key.endsWith(".json")) return null;
  const id = object.key.slice(BACKUP_PREFIX.length, -5);
  if (!isValidBackupId(id)) return null;
  const [date, suffix] = id.split("~");
  const meta = object.customMetadata;
  return {
    id,
    date,
    kind: isUuid(suffix) ? "manual" : "daily",
    capturedAt: meta?.captured_at ?? null,
    revision: meta?.revision ?? null,
    fileCount: meta?.file_count !== undefined ? Number(meta.file_count) : null,
  };
}

async function storeSnapshot(bucket: R2Bucket, id: string, snapshot: Snapshot): Promise<Snapshot> {
  const { capturedAt, manifest } = snapshot;
  const key = backupKey(id);
  const result = await bucket.put(key, JSON.stringify({ ...snapshot, id }), {
    onlyIf: new Headers({ "If-None-Match": "*" }),
    customMetadata: { captured_at: capturedAt, revision: manifest.revision, file_count: String(manifest.files.length) },
  });
  if (result) return snapshot;
  const winner = await bucket.get(key);
  if (!winner) throw new RequestError(503, "backup_snapshot_missing");
  const existing = await winner.json<Snapshot>();
  if (existing?.date !== snapshot.date || !Number.isFinite(Date.parse(existing.capturedAt)) ||
      !isManifest(existing.manifest) || existing.manifest.vaultId !== manifest.vaultId) {
    throw new RequestError(409, "invalid_backup_snapshot");
  }
  return existing;
}

async function saveBackup(env: Env, id: string, date: string): Promise<{ snapshot: Snapshot; entry: BackupEntry } | null> {
  const object = await env.SYNC_BUCKET.get(MANIFEST_KEY);
  if (!object) return null;
  const manifest = await object.json();
  if (!isManifest(manifest) || manifest.vaultId !== env.VAULT_ID) {
    throw new RequestError(409, "invalid_backup_source");
  }
  const capturedAt = new Date().toISOString();
  const actualId = id || `${date}~${manifest.revision}`;
  const snapshot = await storeSnapshot(env.SYNC_BUCKET, actualId, { date, capturedAt, manifest });
  return {
    snapshot,
    entry: {
      id: actualId,
      date,
      kind: id ? "daily" : "manual",
      capturedAt: snapshot.capturedAt,
      revision: snapshot.manifest.revision,
      fileCount: snapshot.manifest.files.length,
    },
  };
}

async function backups(request: Request, env: Env, url: URL): Promise<Response> {
  if (url.pathname === "/v1/backups/manual") {
    if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405, { Allow: "POST" });
    const expected = request.headers.get("X-Backup-Vault-Id");
    if (expected !== encodeURIComponent(env.VAULT_ID)) return error(409, "vault_mismatch");
    const saved = await saveBackup(env, "", singaporeDate(Date.now()));
    if (!saved) return error(409, "manifest_not_initialized");
    return json({ vaultId: env.VAULT_ID, result: "saved", backup: saved.entry });
  }
  if (url.pathname === "/v1/backups") {
    if (request.method !== "GET") return json({ error: "method_not_allowed" }, 405, { Allow: "GET" });
    const page = await env.SYNC_BUCKET.list({
      prefix: BACKUP_PREFIX,
      limit: 100,
      include: ["customMetadata"],
      cursor: url.searchParams.get("cursor") ?? undefined,
    });
    const list = page.objects.map(backupEntry).filter((entry): entry is BackupEntry => entry !== null);
    return json({ vaultId: env.VAULT_ID, backups: list, cursor: page.truncated ? page.cursor : null });
  }
  if (request.method !== "GET") return json({ error: "method_not_allowed" }, 405, { Allow: "GET" });
  const id = url.pathname.slice("/v1/backups/".length);
  if (!isValidBackupId(id)) return error(400, "invalid_backup_date");
  const object = await getBackup(env.SYNC_BUCKET, id);
  if (!object) return error(404, "backup_not_found");
  return new Response(object.body, { headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
}

async function serve(request: Request, env: Env): Promise<Response> {
  if (!env.SYNC_TOKEN || !env.VAULT_ID) return error(500, "server_unconfigured");
  if (request.headers.get("Authorization") !== `Bearer ${env.SYNC_TOKEN}`) {
    return json({ error: "unauthorized" }, 401, { "WWW-Authenticate": "Bearer" });
  }

  const url = new URL(request.url);
  const path = url.pathname;
  if (path === "/v1/backups" || path.startsWith("/v1/backups/")) return backups(request, env, url);
  const manifest = path === "/v1/manifest";
  const blob = path.startsWith("/v1/blobs/");
  if (!manifest && !blob) return error(404, "not_found");
  if (request.method !== "GET" && request.method !== "PUT") {
    return json({ error: "method_not_allowed" }, 405, { Allow: "GET, PUT" });
  }
  const bucket = env.SYNC_BUCKET;
  if (manifest) {
    if (request.method === "PUT") return publishManifest(request, env);
    const stored = await bucket.get(MANIFEST_KEY);
    if (!stored) return json({ error: "manifest_not_initialized", vaultId: env.VAULT_ID }, 404);
    return new Response(stored.body, {
      headers: {
        "Content-Type": "application/json",
        ETag: stored.httpEtag,
        // Edge compression can weaken the ETag used for conditional writes.
        "Cache-Control": "no-store, no-transform",
      },
    });
  }

  const hash = path.slice("/v1/blobs/".length);
  if (!isHash(hash)) return error(400, "invalid_hash");
  if (request.method === "PUT") return uploadBlob(request, bucket, hash);
  const stored = await bucket.get(BLOB_PREFIX + hash);
  if (!stored) return error(404, "blob_not_found");
  return new Response(stored.body, {
    headers: {
      "Content-Type": "application/octet-stream",
      "Content-Length": String(stored.size),
      "Cache-Control": "no-store",
    },
  });
}

// TODO(iphone): re-enable capacitor://localhost CORS preflight when iPhone sync is implemented.
export default {
  async scheduled(controller, env) {
    const date = singaporeDate(controller.scheduledTime);
    if (singaporeDate(Date.now()) !== date) return;
    await saveBackup(env, `${date}~scheduled`, date);
  },
  async fetch(request, env) {
    try {
      return await serve(request, env);
    } catch (failure) {
      return failure instanceof RequestError ? error(failure.status, failure.code) : error(500, "internal_error");
    }
  },
} satisfies ExportedHandler<Env>;
