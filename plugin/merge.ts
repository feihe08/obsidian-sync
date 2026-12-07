import { Buffer, isUtf8 } from "node:buffer";
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_BLOB_BYTES } from "../shared/protocol";

const MAX_MERGE_LINES = 250_000;

function canMerge(bytes: Uint8Array): boolean {
  if (bytes.byteLength > MAX_BLOB_BYTES || !isUtf8(bytes) || bytes.includes(0)) return false;
  let lines = 1;
  for (let lf = bytes.indexOf(10); lf >= 0 && lf + 1 < bytes.length; lf = bytes.indexOf(10, lf + 1)) {
    if (++lines > MAX_MERGE_LINES) return false;
  }
  return true;
}

export async function mergeMarkdown(
  base: Uint8Array,
  local: Uint8Array,
  remote: Uint8Array,
  signal?: AbortSignal,
): Promise<Uint8Array | null> {
  if (!canMerge(base) || !canMerge(local) || !canMerge(remote)) return null;
  signal?.throwIfAborted();

  const dir = await mkdtemp(join(tmpdir(), "personal-sync-merge-"));
  try {
    await Promise.all([
      writeFile(join(dir, "local"), local, { mode: 0o600 }),
      writeFile(join(dir, "base"), base, { mode: 0o600 }),
      writeFile(join(dir, "remote"), remote, { mode: 0o600 }),
    ]);

    const gitError = "无法调用 macOS 系统 Git 合并，请在终端运行 /usr/bin/git --version 确认已安装 Command Line Tools。";
    const child = spawn("/usr/bin/git", ["merge-file", "-p", "local", "base", "remote"], {
      cwd: dir,
      env: {
        PATH: "/usr/bin:/bin",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CEILING_DIRECTORIES: tmpdir(),
      },
      stdio: ["ignore", "pipe", "ignore"],
      signal,
    });

    const chunks: Buffer[] = [];
    let total = 0;
    let overflow = false;
    child.stdout.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_BLOB_BYTES) {
        overflow = true;
        child.kill();
        return;
      }
      chunks.push(chunk);
    });

    const code = await new Promise<number | null>((resolve, reject) => {
      child.once("error", () => {
        if (signal?.aborted) reject(new Error("已取消同步。"));
        else reject(new Error(gitError));
      });
      child.once("close", (exitCode) => resolve(exitCode));
    });

    if (signal?.aborted) throw new Error("已取消同步。");
    if (overflow) return null;
    // Exit 1..127 with stdout output means overlapping conflict markers.
    if (total > 0 && typeof code === "number" && code >= 1 && code <= 127) return null;
    if (code !== 0) throw new Error(gitError);
    return Buffer.concat(chunks, total);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
