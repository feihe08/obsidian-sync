export const MAX_BLOB_BYTES = 64 * 1024 * 1024;
export const MAX_MANIFEST_BYTES = 2 * 1024 * 1024;
export const CONFIG_DIR = ".obsidian";

export interface FileEntry {
  path: string;
  hash: string;
  size: number;
}

export interface Manifest {
  schemaVersion: 1;
  vaultId: string;
  revision: string;
  updatedAt: string;
  files: FileEntry[];
  receipts: Record<string, string>;
}

export interface PublishManifest {
  schemaVersion: 1;
  vaultId: string;
  deviceId: string;
  operationId: string;
  files: FileEntry[];
}

export interface BackupEntry {
  id: string;
  date: string;
  kind: "daily" | "manual";
  capturedAt: string | null;
  revision: string | null;
  fileCount: number | null;
}

const textEncoder = new TextEncoder();
const invalidNameCharacters = /[\u0000-\u001F\u007F\\:*?"<>|\uD800-\uDFFF]/u;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isHash(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

export function isUuid(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
}

export function isStrongEtag(value: unknown): value is string {
  return typeof value === "string" && /^"[\x21\x23-\x7E\x80-\xFF]*"$/.test(value);
}

export function isAccessToken(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9._~+/=-]{1,4096}$/.test(value);
}

export function isValidDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString().startsWith(value + "T");
}

export function isValidBackupId(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const [date, suffix, extra] = value.split("~");
  return isValidDate(date) && extra === undefined &&
    (suffix === undefined || suffix === "scheduled" || isUuid(suffix));
}

export function foldPath(value: string): string {
  return value.normalize("NFC").toLowerCase().toUpperCase().normalize("NFC");
}

export function sameContent(left: FileEntry, right: FileEntry): boolean {
  return left.hash === right.hash && left.size === right.size;
}

export function isConfigPath(path: string): boolean {
  return path.startsWith(CONFIG_DIR + "/");
}

export function isValidPath(path: string): boolean {
  if (path.length > 1024 || invalidNameCharacters.test(path) || textEncoder.encode(path).length > 1023) {
    return false;
  }
  const parts = path.split("/");
  if (parts[0] === CONFIG_DIR && parts.length < 2) return false;
  return parts.every((part, index) =>
    part.length > 0 &&
    (part === CONFIG_DIR ? index === 0 : !part.startsWith(".")) &&
    !/[. ]$/.test(part) &&
    textEncoder.encode(part).length <= 255,
  );
}

export function isFileEntry(value: unknown): value is FileEntry {
  return isRecord(value) && typeof value.path === "string" && isValidPath(value.path) &&
    isHash(value.hash) && typeof value.size === "number" && Number.isInteger(value.size) &&
    value.size >= 0 && value.size <= MAX_BLOB_BYTES;
}

export function findPathConflict(paths: readonly string[]): [string, string] | null {
  const occupied = new Map<string, { spelling: string; directory: boolean; source: string }>();
  for (const path of paths) {
    if (!isValidPath(path)) return [path, path];
    const parts = path.split("/");
    let spelling = "";
    let key = "";
    for (const [index, part] of parts.entries()) {
      const directory = index < parts.length - 1;
      spelling += `/${part}`;
      key += `/${foldPath(part)}`;
      const previous = occupied.get(key);
      if (previous && !(directory && previous.directory && spelling === previous.spelling)) {
        return [previous.source, path];
      }
      occupied.set(key, { spelling, directory, source: path });
    }
  }
  return null;
}

export function hasValidPaths(paths: readonly string[]): boolean {
  return findPathConflict(paths) === null;
}

export function hasValidFiles(value: unknown): value is FileEntry[] {
  if (!Array.isArray(value) || !value.every(isFileEntry) || !hasValidPaths(value.map((file) => file.path))) {
    return false;
  }
  const sizes = new Map<string, number>();
  for (const { hash, size } of value) {
    if (sizes.has(hash) && sizes.get(hash) !== size) return false;
    sizes.set(hash, size);
  }
  return true;
}

export function isManifest(value: unknown): value is Manifest {
  return isRecord(value) && value.schemaVersion === 1 && typeof value.vaultId === "string" &&
    value.vaultId.length > 0 && isUuid(value.revision) && typeof value.updatedAt === "string" &&
    Number.isFinite(Date.parse(value.updatedAt)) && isRecord(value.receipts) &&
    Object.entries(value.receipts).every(([deviceId, operationId]) => isUuid(deviceId) && isUuid(operationId)) &&
    hasValidFiles(value.files);
}

export function isPublishManifest(value: unknown): value is PublishManifest {
  return isRecord(value) && value.schemaVersion === 1 && typeof value.vaultId === "string" &&
    value.vaultId.length > 0 && isUuid(value.deviceId) && isUuid(value.operationId) &&
    hasValidFiles(value.files);
}
