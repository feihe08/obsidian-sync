import { Buffer, isUtf8 } from "node:buffer";
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { diffLines, diffWordsWithSpace } from "diff";
import { MAX_BLOB_BYTES } from "../shared/protocol";

const MAX_MERGE_LINES = 250_000;
export const MAX_TEXT_CONFLICT_BYTES = 2 * 1024 * 1024;
export const MAX_TEXT_CONFLICT_LINES = 50_000;
const MAX_INLINE_DIFF_CHARS = 20_000;

const utf8Decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
const utf8Encoder = new TextEncoder();

export type TextSegment =
  | { kind: "common"; text: string }
  | {
      kind: "conflict";
      id: number;
      local: string;
      remote: string;
      base: string | null;
    };

export interface TextMergePlan {
  segments: TextSegment[];
  conflictCount: number;
  hasBase: boolean;
  eol: "\n" | "\r\n";
}

export type HunkChoice =
  | { mode: "local" }
  | { mode: "remote" }
  | { mode: "both-local-first" }
  | { mode: "both-remote-first" }
  | { mode: "custom"; text: string };

export interface DiffSpan {
  text: string;
  changed: boolean;
}

export function canMergeText(
  bytes: Uint8Array,
  maxBytes = MAX_TEXT_CONFLICT_BYTES,
  maxLines = MAX_TEXT_CONFLICT_LINES,
): boolean {
  if (bytes.byteLength > maxBytes || !isUtf8(bytes) || bytes.includes(0)) return false;
  let lines = 1;
  for (let lf = bytes.indexOf(10); lf >= 0 && lf + 1 < bytes.length; lf = bytes.indexOf(10, lf + 1)) {
    if (++lines > maxLines) return false;
  }
  return true;
}

function chooseSafeMarkerSize(texts: readonly string[]): number {
  let maxRun = 6;
  const pattern = /^([<|=>]+)/gm;
  for (const text of texts) {
    for (const match of text.matchAll(pattern)) {
      if (match[1].length > maxRun) maxRun = match[1].length;
    }
  }
  return maxRun + 1;
}

async function runGitMergeFile(
  local: Uint8Array,
  base: Uint8Array,
  remote: Uint8Array,
  options: { diff3?: boolean; markerSize?: number; labels?: [string, string, string] },
  signal?: AbortSignal,
): Promise<{ code: number; stdout: Buffer } | null> {
  signal?.throwIfAborted();
  const dir = await mkdtemp(join(tmpdir(), "personal-sync-merge-"));
  try {
    await Promise.all([
      writeFile(join(dir, "local"), local, { mode: 0o600 }),
      writeFile(join(dir, "base"), base, { mode: 0o600 }),
      writeFile(join(dir, "remote"), remote, { mode: 0o600 }),
    ]);

    const args = ["merge-file", "-p"];
    if (options.diff3) args.push("--diff3");
    if (options.markerSize) args.push(`--marker-size=${options.markerSize}`);
    if (options.labels) {
      args.push("-L", options.labels[0], "-L", options.labels[1], "-L", options.labels[2]);
    }
    args.push("local", "base", "remote");

    const gitError = "无法调用 macOS 系统 Git 合并，请在终端运行 /usr/bin/git --version 确认已安装 Command Line Tools。";
    const child = spawn("/usr/bin/git", args, {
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
    if (typeof code !== "number" || code < 0 || code > 127) throw new Error(gitError);
    return { code, stdout: Buffer.concat(chunks, total) };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export async function mergeMarkdown(
  base: Uint8Array,
  local: Uint8Array,
  remote: Uint8Array,
  signal?: AbortSignal,
): Promise<Uint8Array | null> {
  if (!canMergeText(base, MAX_BLOB_BYTES, MAX_MERGE_LINES) ||
      !canMergeText(local, MAX_BLOB_BYTES, MAX_MERGE_LINES) ||
      !canMergeText(remote, MAX_BLOB_BYTES, MAX_MERGE_LINES)) {
    return null;
  }
  const result = await runGitMergeFile(local, base, remote, {}, signal);
  if (!result) return null;
  // Exit 1..127 with stdout output means overlapping conflict markers.
  if (result.code >= 1 && result.stdout.byteLength > 0) return null;
  if (result.code !== 0) {
    throw new Error("无法调用 macOS 系统 Git 合并，请在终端运行 /usr/bin/git --version 确认已安装 Command Line Tools。");
  }
  return result.stdout;
}

function splitLinesKeepingEol(text: string): string[] {
  if (!text) return [];
  return text.match(/[^\n]*\n|[^\n]+/g) ?? [];
}

function parseDiff3Output(output: string, markerSize: number): TextSegment[] | null {
  const openLine = "<".repeat(markerSize) + " LOCAL";
  const baseLine = "|".repeat(markerSize) + " BASE";
  const sepLine = "=".repeat(markerSize);
  const closeLine = ">".repeat(markerSize) + " REMOTE";

  const isMarker = (line: string, target: string) => line === target || line === target + "\n";

  const segments: TextSegment[] = [];
  let state: "common" | "local" | "base" | "remote" = "common";
  let commonBuf = "";
  let localBuf = "";
  let baseBuf: string | null = null;
  let remoteBuf = "";
  let nextId = 1;

  for (const line of splitLinesKeepingEol(output)) {
    if (state === "common") {
      if (isMarker(line, openLine)) {
        if (commonBuf) {
          segments.push({ kind: "common", text: commonBuf });
          commonBuf = "";
        }
        localBuf = "";
        baseBuf = null;
        remoteBuf = "";
        state = "local";
      } else {
        commonBuf += line;
      }
    } else if (state === "local") {
      if (isMarker(line, baseLine)) {
        baseBuf = "";
        state = "base";
      } else if (isMarker(line, sepLine)) {
        state = "remote";
      } else {
        localBuf += line;
      }
    } else if (state === "base") {
      if (isMarker(line, sepLine)) {
        state = "remote";
      } else {
        baseBuf = (baseBuf ?? "") + line;
      }
    } else {
      if (isMarker(line, closeLine)) {
        segments.push({
          kind: "conflict",
          id: nextId++,
          local: localBuf,
          remote: remoteBuf,
          base: baseBuf,
        });
        state = "common";
      } else {
        remoteBuf += line;
      }
    }
  }

  if (state !== "common") return null;
  if (commonBuf) segments.push({ kind: "common", text: commonBuf });
  return segments;
}

function buildTwoWayHunks(localText: string, remoteText: string): TextSegment[] {
  const parts = diffLines(localText, remoteText);
  const segments: TextSegment[] = [];
  let pendingLocal = "";
  let pendingRemote = "";
  let hasPending = false;
  let nextId = 1;

  const flushPending = () => {
    if (!hasPending) return;
    segments.push({
      kind: "conflict",
      id: nextId++,
      local: pendingLocal,
      remote: pendingRemote,
      base: null,
    });
    pendingLocal = "";
    pendingRemote = "";
    hasPending = false;
  };

  for (const part of parts) {
    if (part.removed) {
      pendingLocal += part.value;
      hasPending = true;
    } else if (part.added) {
      pendingRemote += part.value;
      hasPending = true;
    } else {
      flushPending();
      const prev = segments.at(-1);
      if (prev && prev.kind === "common") prev.text += part.value;
      else segments.push({ kind: "common", text: part.value });
    }
  }
  flushPending();
  return segments;
}

export async function buildTextConflictHunks(
  localBytes: Uint8Array,
  remoteBytes: Uint8Array,
  baseBytes: Uint8Array | null,
  signal?: AbortSignal,
): Promise<TextMergePlan> {
  const rawLocal = utf8Decoder.decode(localBytes);
  const rawRemote = utf8Decoder.decode(remoteBytes);
  const eol: "\n" | "\r\n" = rawLocal.includes("\r\n") ? "\r\n" : "\n";
  const localText = rawLocal.replace(/\r\n/g, "\n");
  const remoteText = rawRemote.replace(/\r\n/g, "\n");

  if (baseBytes !== null && canMergeText(baseBytes)) {
    const baseText = utf8Decoder.decode(baseBytes).replace(/\r\n/g, "\n");
    const markerSize = chooseSafeMarkerSize([localText, baseText, remoteText]);
    const result = await runGitMergeFile(
      utf8Encoder.encode(localText),
      utf8Encoder.encode(baseText),
      utf8Encoder.encode(remoteText),
      { diff3: true, markerSize, labels: ["LOCAL", "BASE", "REMOTE"] },
      signal,
    );
    if (result) {
      const mergedText = utf8Decoder.decode(result.stdout);
      if (result.code === 0) {
        return {
          segments: mergedText ? [{ kind: "common", text: mergedText }] : [],
          conflictCount: 0,
          hasBase: true,
          eol,
        };
      }
      const parsed = parseDiff3Output(mergedText, markerSize);
      if (parsed) {
        const conflictCount = parsed.filter((seg) => seg.kind === "conflict").length;
        return { segments: parsed, conflictCount, hasBase: true, eol };
      }
    }
    return {
      segments: [{ kind: "conflict", id: 1, local: localText, remote: remoteText, base: baseText }],
      conflictCount: 1,
      hasBase: true,
      eol,
    };
  }

  const segments = buildTwoWayHunks(localText, remoteText);
  const conflictCount = segments.filter((seg) => seg.kind === "conflict").length;
  return { segments, conflictCount, hasBase: false, eol };
}

function joinBlocks(first: string, second: string): string {
  if (!first) return second;
  if (!second) return first;
  return first.endsWith("\n") ? first + second : first + "\n" + second;
}

export function resolveHunkText(
  segment: Extract<TextSegment, { kind: "conflict" }>,
  choice: HunkChoice,
): string {
  switch (choice.mode) {
    case "local":
      return segment.local;
    case "remote":
      return segment.remote;
    case "both-local-first":
      return joinBlocks(segment.local, segment.remote);
    case "both-remote-first":
      return joinBlocks(segment.remote, segment.local);
    case "custom":
      return choice.text;
  }
}

export function assembleMergedText(
  plan: TextMergePlan,
  choices: ReadonlyMap<number, HunkChoice>,
): Uint8Array {
  let out = "";
  for (let i = 0; i < plan.segments.length; i++) {
    const seg = plan.segments[i];
    if (seg.kind === "common") {
      out += seg.text;
      continue;
    }
    const choice = choices.get(seg.id);
    if (!choice) throw new Error(`冲突块 #${seg.id} 尚未选择解决方式。`);
    let piece = resolveHunkText(seg, choice);
    const hasNext = i + 1 < plan.segments.length;
    if (hasNext && piece.length > 0 && !piece.endsWith("\n")) {
      piece += "\n";
    }
    out += piece;
  }
  const normalized = plan.eol === "\r\n" ? out.replace(/\n/g, "\r\n") : out;
  return utf8Encoder.encode(normalized);
}

export function computeInlineDiff(
  localText: string,
  remoteText: string,
): { localSpans: DiffSpan[]; remoteSpans: DiffSpan[] } {
  if (localText.length + remoteText.length > MAX_INLINE_DIFF_CHARS) {
    return {
      localSpans: localText ? [{ text: localText, changed: true }] : [],
      remoteSpans: remoteText ? [{ text: remoteText, changed: true }] : [],
    };
  }
  const parts = diffWordsWithSpace(localText, remoteText);
  const localSpans: DiffSpan[] = [];
  const remoteSpans: DiffSpan[] = [];
  for (const part of parts) {
    if (part.removed) {
      localSpans.push({ text: part.value, changed: true });
    } else if (part.added) {
      remoteSpans.push({ text: part.value, changed: true });
    } else {
      localSpans.push({ text: part.value, changed: false });
      remoteSpans.push({ text: part.value, changed: false });
    }
  }
  return { localSpans, remoteSpans };
}
