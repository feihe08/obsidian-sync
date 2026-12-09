import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, mkdir, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { backupClient, restoreBackup } from "./backup.mjs";

test("legacy, manual and scheduled backups remain independent and restorable", async (t) => {
  const scratch = await mkdtemp(join(tmpdir(), "personal-sync-backup-"));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const vaultId = "backup-test";
  const token = randomUUID();
  const code = (await build({ entryPoints: ["worker/index.ts"], format: "esm", bundle: true, write: false })).outputFiles[0].text;
  const mf = new Miniflare({
    host: "127.0.0.1",
    port: 0,
    unsafeTriggerHandlers: true,
    telemetry: { enabled: false },
    workers: [{
      config: {
        name: vaultId,
        compatibilityDate: "2026-11-18",
        env: {
          VAULT_ID: { type: "text", value: vaultId },
          SYNC_TOKEN: { type: "text", value: token },
          SYNC_BUCKET: { type: "r2", name: vaultId },
        },
        manifest: { mainModule: "worker.mjs", modulesRoot: scratch, modules: { "worker.mjs": { type: "esm", contents: code } } },
      },
      dev: { rootPath: scratch },
    }],
  });
  t.after(() => mf.dispose());
  const origin = (await mf.ready).origin;
  const client = backupClient({ url: origin, vaultId, token });
  const request = (path, method = "GET", body, headers) => fetch(origin + path, {
    method,
    body,
    headers: { Authorization: "Bearer " + token, ...headers },
    redirect: "error",
  });
  const today = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
  const midnight = Date.parse(today + "T00:00:00+08:00");
  async function cron(time) {
    const params = new URLSearchParams({ format: "json", time: String(time), cron: "55 15 * * *" });
    const res = await fetch(origin + "/cdn-cgi/local/scheduled?" + params);
    assert.equal(res.status, 200);
    assert.equal((await res.json()).outcome, "ok");
  }

  assert.equal((await fetch(origin + "/v1/backups/manual", { method: "POST" })).status, 401);
  assert.equal((await request("/v1/backups", "POST")).status, 405);
  assert.equal((await request("/v1/backups/manual", "POST")).status, 409);
  const uninitialized = await request("/v1/backups/manual", "POST", undefined, { "X-Backup-Vault-Id": vaultId });
  assert.equal(uninitialized.status, 409);
  assert.equal((await uninitialized.json()).error, "manifest_not_initialized");

  // Uninitialized or crossed-day cron invocations should not create snapshots.
  await cron(midnight - 1);
  await cron(midnight);
  assert.deepEqual((await client.list()).backups, []);

  const fixtures = new Map([
    ["Notes/你好.md", Buffer.from("# Backup\r\n\r\nSome words")],
    ["Attachments/test.png", Buffer.from([0, 137, 80, 78, 71, 255, 0])],
    [".obsidian/app.json", Buffer.from('{"livePreview":true}\n')],
    ["empty.txt", Buffer.alloc(0)],
  ]);
  const files = [];
  for (const [path, bytes] of fixtures) {
    const hash = createHash("sha256").update(bytes).digest("hex");
    assert.equal((await request("/v1/blobs/" + hash, "PUT", bytes)).status, 204);
    files.push({ path, hash, size: bytes.length });
  }

  const deviceId = randomUUID();
  async function publish(entries, condition) {
    const operationId = randomUUID();
    const body = JSON.stringify({ schemaVersion: 1, vaultId, deviceId, operationId, files: entries });
    assert.equal((await request("/v1/manifest", "PUT", body, condition)).status, 200);
    return operationId;
  }

  const revision = await publish(files, { "If-None-Match": "*" });
  const [first, replay] = await Promise.all([client.manual(), client.manual()]);
  assert.deepEqual(first, replay);
  assert.equal(first.revision, revision);
  assert.equal(first.fileCount, 4);

  // Worker must still reject bare .obsidian, nested dotfiles inside .obsidian, and other hidden directories.
  const badHash = createHash("sha256").update("x").digest("hex");
  for (const invalidPath of [".obsidian", ".obsidian/.DS_Store", ".obsidian/.obsidian/app.json", ".git/HEAD", "sub/.obsidian/app.json"]) {
    const body = JSON.stringify({
      schemaVersion: 1,
      vaultId,
      deviceId,
      operationId: randomUUID(),
      files: [{ path: invalidPath, hash: badHash, size: 1 }],
    });
    const res = await request("/v1/manifest", "PUT", body, { "If-Match": (await request("/v1/manifest")).headers.get("etag") });
    assert.equal(res.status, 400, `expected 400 for invalid path ${invalidPath}`);
  }

  // Simulate an existing pre-0.2.0 date-only snapshot in R2 and confirm read/restore compatibility.
  const bucket = await mf.getR2Bucket("SYNC_BUCKET");
  const legacySnapshot = await client.snapshot(first.id);
  delete legacySnapshot.id;
  await bucket.put("backups/" + today + ".json", JSON.stringify(legacySnapshot));

  const etag = (await request("/v1/manifest")).headers.get("etag");
  const image = files.find((entry) => entry.path.endsWith(".png"));
  const updated = await publish([image], { "If-Match": etag });
  const second = await client.manual();
  assert.notEqual(second.id, first.id);
  assert.equal(second.revision, updated);

  const thirdRevision = await publish([], { "If-Match": (await request("/v1/manifest")).headers.get("etag") });
  await Promise.all([cron(Date.now()), cron(Date.now())]);

  const listing = await client.list();
  assert.equal(listing.backups.length, 4);
  const evening = listing.backups.find((e) => e.kind === "daily" && e.id === `${today}~scheduled`);
  assert.equal(evening.revision, thirdRevision);
  assert.equal(evening.fileCount, 0);
  assert.equal((await request("/v1/backups/2020-02-30")).status, 400);
  assert.equal((await request("/v1/backups/" + today, "PUT", "{}")).status, 405);

  const output = join(scratch, "restored");
  await mkdir(output);
  const result = await restoreBackup(client, today, output);
  assert.equal(result.files, fixtures.size);
  assert.equal(result.revision, revision);
  for (const [path, bytes] of fixtures) assert.deepEqual(await readFile(join(output, path)), bytes);

  const manualRestore = join(scratch, "manual");
  assert.equal((await restoreBackup(client, second.id, manualRestore)).files, 1);
  assert.deepEqual(await readFile(join(manualRestore, image.path)), fixtures.get(image.path));

  await assert.rejects(restoreBackup(client, today, output), /empty restoration directory/);
  const broken = join(scratch, "broken");
  await mkdir(broken);
  await bucket.put("blobs/" + image.hash, Buffer.alloc(image.size, 7));
  await assert.rejects(restoreBackup(client, today, broken), /SHA-256/);
  assert.deepEqual(await readdir(broken), []);

  // Verify pagination with >100 backups.
  for (let i = 0; i < 100; i++) {
    const date = new Date(Date.UTC(2001, 0, i + 1)).toISOString().slice(0, 10);
    await bucket.put("backups/" + date + ".json", "unavailable");
  }
  const page = await (await request("/v1/backups")).json();
  assert.ok(page.cursor);
  assert.equal((await client.list()).backups.length, 104);

  // Without a legacy date-only snapshot, date lookup falls back to ~scheduled.
  await bucket.delete("backups/" + today + ".json");
  assert.equal((await client.snapshot(today)).manifest.revision, thirdRevision);
});
