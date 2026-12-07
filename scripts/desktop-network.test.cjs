const assert = require("node:assert/strict");
const { createHash, randomUUID } = require("node:crypto");
const { EventEmitter } = require("node:events");
const { test } = require("node:test");
const { buildSync } = require("esbuild");

const bundled = buildSync({ entryPoints: ["plugin/remote.ts"], bundle: true, write: false, platform: "node", format: "cjs" });
const out = { exports: {} };
new Function("module", "exports", "require", bundled.outputFiles[0].text)(out, out.exports, require);
const { SyncRemote } = out.exports;

function desktop(t, respond) {
  const requests = [];
  const controller = new AbortController();
  const net = {
    request(options) {
      const req = new EventEmitter();
      req.headers = {};
      req.setHeader = (name, value) => { req.headers[name] = value; };
      req.abort = () => { req.aborted = true; };
      req.end = (body) => {
        requests.push({ ...options, req, body });
        if (!respond) return;
        const { status, headers = {}, chunks = [] } = respond(requests.at(-1), requests.length);
        const rawHeaders = Object.entries(headers).flatMap(([name, values]) => values.flatMap((value) => [name, value]));
        const incoming = Object.assign(new EventEmitter(), { statusCode: status, rawHeaders });
        const listen = incoming.on.bind(incoming);
        incoming.on = (name, fn) => {
          listen(name, fn);
          if (name === "data") {
            for (const chunk of chunks) incoming.emit("data", chunk);
            incoming.emit("end");
          }
          return incoming;
        };
        req.emit("response", incoming);
      };
      return req;
    },
  };
  global.window = { electron: { remote: { net } } };
  t.after(() => { delete global.window; });
  return { client: new SyncRemote("https://sync.invalid", "synthetic", controller.signal), requests, controller };
}

const bytes = Uint8Array.of(9, 0, 128);
const entry = { path: "test.bin", size: bytes.length, hash: createHash("sha256").update(bytes).digest("hex") };

test("desktop transport authenticates GET/PUT, forbids redirects, and preserves binary bytes", async (t) => {
  let response = { status: 200, chunks: [bytes] };
  const { client, requests } = desktop(t, () => response);
  assert.deepEqual(new Uint8Array(await client.downloadBlob(entry)), bytes);
  response = { status: 204 };
  await client.uploadBlob(entry, bytes);
  assert.deepEqual(requests.map((r) => r.method), ["GET", "PUT"]);
  assert.deepEqual(requests[1].body, Buffer.from(bytes));
  for (const r of requests) {
    assert.equal(r.credentials, "omit");
    assert.equal(r.redirect, "error");
    assert.equal(r.req.headers.Authorization, "Bearer synthetic");
  }
});

test("desktop transport enforces response size limits and cancels in-flight requests", async (t) => {
  let response = { status: 200, headers: { "content-length": ["8"] } };
  const { client, requests } = desktop(t, () => response);
  await assert.rejects(client.downloadBlob(entry), /限制/);
  assert.equal(requests[0].req.aborted, true);
  response = { status: 200, chunks: [bytes, bytes] };
  await assert.rejects(client.downloadBlob(entry), /限制/);
  assert.equal(requests[1].req.aborted, true);
  const pending = desktop(t);
  const result = pending.client.readManifest();
  pending.controller.abort();
  await assert.rejects(result, /取消/);
  assert.equal(pending.requests[0].req.aborted, true);
});

test("desktop transport accepts one strong ETag and rejects duplicate headers", async (t) => {
  const manifest = { schemaVersion: 1, vaultId: "test", revision: randomUUID(), updatedAt: new Date().toISOString(), files: [], receipts: {} };
  const headers = { ETag: ['"first"'] };
  const { client } = desktop(t, () => ({ status: 200, headers, chunks: [Buffer.from(JSON.stringify(manifest))] }));
  assert.equal((await client.readManifest()).etag, '"first"');
  headers.ETag.push('"second"');
  await assert.rejects(client.readManifest(), /ETag/);
});

test("desktop backup client lists paginated backups and triggers manual backup", async (t) => {
  const rev = randomUUID();
  const daily = { id: "2026-12-02", date: "2026-12-02", kind: "daily", capturedAt: null, revision: null, fileCount: null };
  const manual = { id: `2026-12-03~${rev}`, date: "2026-12-03", kind: "manual", capturedAt: "2026-12-03T10:14:05.000Z", revision: rev, fileCount: 2 };
  const { client, requests } = desktop(t, (req) => {
    if (req.method === "POST") {
      return { status: 200, chunks: [Buffer.from(JSON.stringify({ vaultId: "test", result: "saved", backup: manual }))] };
    }
    if (!req.url.includes("cursor=")) {
      return { status: 200, chunks: [Buffer.from(JSON.stringify({ vaultId: "test", backups: [daily], cursor: "p2" }))] };
    }
    return { status: 200, chunks: [Buffer.from(JSON.stringify({ vaultId: "test", backups: [manual], cursor: null }))] };
  });
  const list = await client.listBackups("test");
  assert.deepEqual(list.map((b) => b.id), [manual.id, daily.id]);
  const created = await client.createManualBackup("test");
  assert.equal(created.id, manual.id);
  assert.equal(requests[2].req.headers["X-Backup-Vault-Id"], "test");
});
