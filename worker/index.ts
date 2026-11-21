import { isHash, isPublishManifest, MAX_BLOB_BYTES } from "../shared/protocol";
import type { FileEntry, Manifest } from "../shared/protocol";

interface Env {
  SYNC_BUCKET: R2Bucket;
  VAULT_ID: string;
  SYNC_TOKEN: string;
}

const MANIFEST_KEY = "current.json";
const BLOB_PREFIX = "blobs/";
const MAX_MANIFEST_BYTES = 2 * 1024 * 1024;
const utf8Decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });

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
  let bytes = new Uint8Array(0);
  if (!body) return bytes;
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

  // R2's bounded pages keep a large initial import within the per-request quota.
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
  const update = createTag === null && updateTag !== null && /^"[\x21\x23-\x7E\x80-\xFF]*"$/.test(updateTag);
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

  // A successful prior upload already checked the bytes against the key's digest.
  const object = stored ?? await bucket.head(key);
  if (object?.size !== size) return error(409, "blob_size_mismatch");
  const verified = object.checksums.sha256;
  if (verified && !new Uint8Array(verified).every((byte, index) => byte === checksum[index])) {
    return error(409, "blob_checksum_mismatch");
  }
  return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
}

async function serve(request: Request, env: Env): Promise<Response> {
  if (!env.SYNC_TOKEN || !env.VAULT_ID) return error(500, "server_unconfigured");
  if (request.headers.get("Authorization") !== `Bearer ${env.SYNC_TOKEN}`) {
    return json({ error: "unauthorized" }, 401, { "WWW-Authenticate": "Bearer" });
  }

  const path = new URL(request.url).pathname;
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
    if (!stored) return error(404, "manifest_not_initialized");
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

export default {
  async fetch(request, env) {
    try {
      return await serve(request, env);
    } catch (failure) {
      if (failure instanceof RequestError) return error(failure.status, failure.code);
      return error(500, "internal_error");
    }
  },
} satisfies ExportedHandler<Env>;
