import { createHash, randomUUID } from "node:crypto";
import { lstat, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const vault = fileURLToPath(new URL("../.test-vault", import.meta.url));
const vaultId = process.env.PERSONAL_SYNC_VAULT_ID ?? "personal-sync-test";
const manifestPath = "/v1/manifest";

function expect(condition, message) {
  if (!condition) throw new Error(message);
}

function syncOrigin(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error("Set PERSONAL_SYNC_URL to the Worker origin.");
  }
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  expect(url.protocol === "https:" || (url.protocol === "http:" && loopback), "Use HTTPS or loopback HTTP.");
  expect(!url.username && !url.password && !url.search && !url.hash && url.pathname === "/", "Use a plain Worker origin.");
  return url.origin;
}

async function readJson(response) {
  try {
    return await response.json();
  } catch {
    throw new Error("Expected a JSON manifest response.");
  }
}

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

async function run() {
  const origin = syncOrigin(process.env.PERSONAL_SYNC_URL);
  const token = process.env.PERSONAL_SYNC_TOKEN;
  expect(token, "Set PERSONAL_SYNC_TOKEN.");
  expect((await lstat(vault)).isDirectory(), "The project test Vault must be a real directory.");

  async function request(path, { headers, ...options } = {}) {
    try {
      return await fetch(new URL(path, origin), {
        ...options,
        headers: { ...headers, Authorization: `Bearer ${token}` },
        redirect: "error",
        signal: AbortSignal.timeout(20_000),
      });
    } catch {
      throw new Error(`Worker request failed (${options.method ?? "GET"} ${path}).`);
    }
  }

  async function readManifest() {
    const response = await request(manifestPath);
    expect([200, 404].includes(response.status), `Manifest read returned HTTP ${response.status}.`);
    const manifest = await readJson(response);
    if (response.status === 404) {
      expect(manifest?.error === "manifest_not_initialized", "The Worker did not report an uninitialized manifest.");
      return null;
    }
    expect(manifest?.schemaVersion === 1 && manifest.vaultId === vaultId && Array.isArray(manifest.files),
      "The Worker manifest does not match the test Vault.");
    const etag = response.headers.get("ETag");
    expect(etag && /^"[^"]+"$/.test(etag), "The manifest response must carry a strong ETag.");
    return { manifest, etag };
  }

  function publish(operation, condition) {
    return request(manifestPath, {
      method: "PUT",
      headers: { "Content-Type": "application/json", ...condition },
      body: JSON.stringify(operation),
    });
  }

  async function expectPublished(response, operation, step) {
    expect(response.status === 200, `${step} returned HTTP ${response.status}.`);
    const receipt = await readJson(response);
    expect(receipt?.operationId === operation.operationId, `${step} returned the wrong operation ID.`);
  }

  const previous = await readManifest();
  const runId = randomUUID();
  const path = `sync-smoke-${runId}.md`;
  await writeFile(join(vault, path), `# Personal Sync smoke test\n\nMarkdown round trip: ${runId} · 笔记同步\n`, { flag: "wx" });
  const source = await readFile(join(vault, path));
  const entry = { path, hash: sha256(source), size: source.byteLength };
  const blobPath = `/v1/blobs/${entry.hash}`;
  const upload = await request(blobPath, { method: "PUT", body: source });
  expect([200, 204].includes(upload.status), `File upload returned HTTP ${upload.status}.`);

  const files = [...(previous?.manifest.files ?? []), entry];
  const operation = () => ({
    schemaVersion: 1,
    vaultId,
    deviceId: randomUUID(),
    operationId: randomUUID(),
    files,
  });
  const first = operation();
  const firstCondition = previous ? { "If-Match": previous.etag } : { "If-None-Match": "*" };
  const unconditional = await publish(operation());
  expect(unconditional.status === 428, `Publication without a condition returned HTTP ${unconditional.status}.`);
  await expectPublished(await publish(first, firstCondition), first, "First publication");

  const current = await readManifest();
  expect(current?.manifest.revision === first.operationId, "The first publication did not become current.");
  const contenders = [operation(), operation()];
  const condition = { "If-Match": current.etag };
  const results = await Promise.all(contenders.map((candidate) => publish(candidate, condition)));
  const statuses = results.map(({ status }) => status).sort();
  expect(statuses[0] === 200 && statuses[1] === 412, `Concurrent publications returned HTTP ${statuses.join(" and ")}. Expected 200 and 412.`);
  const winnerIndex = results.findIndex(({ status }) => status === 200);
  const winner = contenders[winnerIndex];
  await expectPublished(results[winnerIndex], winner, "Concurrent winner");
  const stale = await publish(contenders[1 - winnerIndex], condition);
  expect(stale.status === 412, `Stale publication returned HTTP ${stale.status}.`);
  await expectPublished(await publish(first, firstCondition), first, "Replay of the first publication");

  const latest = await readManifest();
  expect(latest?.manifest.revision === winner.operationId && latest.etag !== current.etag,
    "The replay must leave the concurrent winner current.");
  expect(latest.manifest.receipts?.[first.deviceId] === first.operationId &&
    latest.manifest.receipts?.[winner.deviceId] === winner.operationId, "A successful publication receipt is missing.");
  const entries = new Map(latest.manifest.files.map((file) => [file.path, file]));
  expect(entries.size === files.length && files.every((file) => {
    const published = entries.get(file.path);
    return published?.hash === file.hash && published.size === file.size;
  }), "The current manifest differs from the published entries.");

  const published = entries.get(path);
  const download = await request(blobPath);
  expect(download.status === 200, `File download returned HTTP ${download.status}.`);
  const restored = Buffer.from(await download.arrayBuffer());
  expect(restored.length === published.size && sha256(restored) === published.hash, "Downloaded file integrity check failed.");
  const restoredPath = `sync-smoke-${runId}-pulled.md`;
  await writeFile(join(vault, restoredPath), restored, { flag: "wx" });

  console.log(`Upload and byte-verified pull passed: ${path}, ${restoredPath}.`);
  console.log("Conditional publication passed: missing condition 428, concurrent 200/412, stale 412, replay 200.");
}

try {
  await run();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
