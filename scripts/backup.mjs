import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { EnvHttpProxyAgent, fetch } from "undici";
import { isAccessToken, isManifest, isUuid, isValidBackupId } from "../shared/protocol.ts";

function check(condition, message) {
  if (!condition) throw new Error(message);
}

export function backupClient(connection) {
  const { url, token, vaultId } = connection;
  const origin = new URL(url);
  const local = origin.protocol === "http:" && ["127.0.0.1", "[::1]", "localhost"].includes(origin.hostname);
  check((origin.protocol === "https:" || local) && origin.origin === url, "Use a plain HTTPS Worker origin or loopback HTTP.");
  check(isAccessToken(token) && typeof vaultId === "string" && vaultId, "Use the connection file from a linked Mac vault.");

  const dispatcher = new EnvHttpProxyAgent();
  async function request(path, method = "GET") {
    const response = await fetch(origin.origin + path, {
      method,
      headers: {
        Authorization: "Bearer " + token,
        ...(method === "POST" ? { "X-Backup-Vault-Id": encodeURIComponent(vaultId) } : {}),
      },
      dispatcher,
      redirect: "error",
      signal: AbortSignal.timeout(120_000),
    });
    check(response.ok, `Backup service returned HTTP ${response.status}.`);
    return response;
  }

  return {
    async manual() {
      const reply = await (await request("/v1/backups/manual", "POST")).json();
      check(reply.vaultId === vaultId && reply.result === "saved" && reply.backup?.kind === "manual",
        "Manual backup was not saved.");
      return reply.backup;
    },
    async list() {
      const backups = [];
      let cursor = null;
      do {
        const path = "/v1/backups" + (cursor ? "?" + new URLSearchParams({ cursor }) : "");
        const page = await (await request(path)).json();
        check(page.vaultId === vaultId && Array.isArray(page.backups), "Unexpected backup listing.");
        backups.push(...page.backups);
        cursor = page.cursor;
      } while (cursor);
      return { backups };
    },
    async snapshot(id) {
      check(isValidBackupId(id), "Use a backup date or an ID from the backup list.");
      const [date, suffix] = id.split("~");
      const snapshot = await (await request("/v1/backups/" + encodeURIComponent(id))).json();
      check(snapshot?.date === date && isManifest(snapshot.manifest) && snapshot.manifest.vaultId === vaultId &&
        (suffix === undefined || snapshot.id === id) && (!isUuid(suffix) || snapshot.manifest.revision === suffix),
      "Snapshot date, vault identity, or manifest contents failed validation.");
      return snapshot;
    },
    async blob(entry) {
      const response = await request("/v1/blobs/" + entry.hash);
      const chunks = [];
      let size = 0;
      for await (const chunk of response.body) {
        size += chunk.length;
        check(size <= entry.size, "A backup blob exceeds its recorded size.");
        chunks.push(chunk);
      }
      check(size === entry.size, "Backup blob is incomplete.");
      return Buffer.concat(chunks, size);
    },
  };
}

export async function restoreBackup(client, id, directory) {
  const { date, manifest } = await client.snapshot(id);
  const absolute = resolve(directory);
  const parent = await realpath(dirname(absolute));
  const destination = join(parent, basename(absolute));
  check(absolute !== dirname(absolute), "Select a new or empty restoration directory.");
  const existing = await lstat(destination).catch((error) => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  check(!existing || (existing.isDirectory() && (await readdir(destination)).length === 0),
    "Select a new or empty restoration directory.");

  const staging = await mkdtemp(join(parent, ".personal-sync-restore-"));
  let next = 0;
  let stopped = false;
  try {
    async function download() {
      try {
        while (!stopped && next < manifest.files.length) {
          const entry = manifest.files[next++];
          const target = join(staging, entry.path);
          const bytes = await client.blob(entry);
          await mkdir(dirname(target), { recursive: true, mode: 0o700 });
          await writeFile(target, bytes, { flag: "wx", mode: 0o600 });
          const saved = await readFile(target);
          check(saved.length === entry.size && createHash("sha256").update(saved).digest("hex") === entry.hash,
            "Restored bytes failed size or SHA-256 verification.");
        }
      } catch (error) {
        stopped = true;
        throw error;
      }
    }
    const downloads = await Promise.allSettled(Array.from({ length: Math.min(4, manifest.files.length) }, download));
    const failed = downloads.find((result) => result.status === "rejected");
    if (failed) throw failed.reason;
    const entries = await readdir(staging, { recursive: true, withFileTypes: true });
    check(entries.every((entry) => entry.isDirectory() || entry.isFile()) &&
      entries.filter((entry) => entry.isFile()).length === manifest.files.length,
    "Restored file count differs from the snapshot.");
    await rename(staging, destination);
    return {
      id,
      date,
      revision: manifest.revision,
      files: manifest.files.length,
      bytes: manifest.files.reduce((sum, file) => sum + file.size, 0),
    };
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const [action, connectionFile, id, directory] = process.argv.slice(2);
    check(connectionFile && (["manual", "list"].includes(action) ? !id : action === "restore" && id && directory),
      "Usage: node scripts/backup.mjs manual|list CONNECTION.json OR restore CONNECTION.json BACKUP_ID EMPTY_DIRECTORY");
    const client = backupClient(JSON.parse(await readFile(connectionFile, "utf8")));
    const result = action === "restore" ? await restoreBackup(client, id, directory) : await client[action]();
    console.log(JSON.stringify(result, null, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
