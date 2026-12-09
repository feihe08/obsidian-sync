// Run on macOS with: node --test scripts/sync.test.cjs
const assert = require("node:assert/strict");
const { createHash, randomUUID } = require("node:crypto");
const { existsSync, mkdtempSync, realpathSync } = require("node:fs");
const fs = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { dirname, join, resolve } = require("node:path");
const { after, test } = require("node:test");
const { buildSync } = require("esbuild");

class FileSystemAdapter {
  constructor(root) { this.root = root; }
  getBasePath() { return this.root; }
}
class TFile {
  constructor(path) { this.path = path; }
}
class MarkdownView {
  constructor(path, text, savedText, onSave) {
    this.file = new TFile(path);
    this.data = savedText;
    this.editor = { getValue: () => text };
    this._onSave = onSave;
  }
  getMode() { return "source"; }
  async save() {
    const value = this.editor.getValue();
    await this._onSave(this.file.path, value);
    this.data = value;
  }
}
class Plugin {
  constructor(app) { this.app = app; this.manifest = { id: "personal-sync" }; }
  addCommand(command) { if (command.id === "sync-now") this.command = command.callback; }
  addSettingTab() {}
  registerDomEvent(target, name, action) { target.addEventListener(name, action); }
}

let onNotice = () => {};
const obsidian = {
  FileSystemAdapter,
  TFile,
  MarkdownView,
  Plugin,
  Modal: class {
    constructor(app) { this.app = app; }
    open() {
      onNotice(this.constructor?.name === "ConflictResolutionModal" ? "conflict modal opened" : "setup modal opened");
    }
    close() {}
  },
  PluginSettingTab: class {},
  Platform: { isMacOS: true },
  Notice: class { constructor(message) { onNotice(message); } },
  Scope: class { register() {} },
};

const bundled = buildSync({
  stdin: {
    contents: [
      'export { default as PersonalSync } from "./plugin/main";',
      'export { SyncRemote } from "./plugin/remote";',
      'export { StateStore } from "./plugin/state";',
      'export { buildTextConflictHunks, assembleMergedText } from "./plugin/merge";',
      'export { VaultFiles } from "./plugin/vault-files";',
    ].join("\n"),
    resolveDir: resolve(__dirname, ".."),
  },
  platform: "node",
  format: "cjs",
  bundle: true,
  external: ["obsidian"],
  write: false,
}).outputFiles[0].text;

const moduleOut = { exports: {} };
const deviceHome = realpathSync(mkdtempSync(join(tmpdir(), "personal-sync-home-")));
after(() => fs.rm(deviceHome, { recursive: true, force: true }));
new Function("module", "exports", "require", bundled)(
  moduleOut,
  moduleOut.exports,
  (name) => {
    if (name === "obsidian") return obsidian;
    if (name === "node:os") return { ...require(name), homedir: () => deviceHome };
    return require(name);
  },
);
const { PersonalSync, SyncRemote, StateStore, buildTextConflictHunks, assembleMergedText, VaultFiles } = moduleOut.exports;

const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const entry = (path, bytes) => ({ path, size: Buffer.byteLength(bytes), hash: hash(bytes) });
const run = (name, fn) => test(name, { skip: process.platform !== "darwin", timeout: 15000 }, fn);

function foregroundFixture() {
  const doc = new EventTarget();
  doc.visibilityState = "visible";
  doc.defaultView = new EventTarget();
  doc.defaultView.closed = true;
  let ready;
  return {
    doc,
    rootSplit: { doc },
    onLayoutReady(callback) { ready = callback; },
    openLayout() { ready(); },
    focus() { doc.defaultView.dispatchEvent(new Event("focus")); },
    visibility(state) {
      doc.visibilityState = state;
      doc.dispatchEvent(new Event("visibilitychange"));
    },
  };
}

function testServer(initialized = true) {
  const blobs = new Map();
  const empty = {
    schemaVersion: 1,
    vaultId: "test",
    revision: randomUUID(),
    updatedAt: new Date().toISOString(),
    files: [],
    receipts: {},
  };
  let manifest = initialized ? empty : null;
  const snapshot = () => manifest && ({ manifest: structuredClone(manifest), etag: `"${manifest.revision}"` });

  function changeServer(path, bytes) {
    const files = (manifest ?? empty).files.filter((file) => file.path !== path);
    if (bytes !== null) {
      const file = entry(path, bytes);
      blobs.set(file.hash, Buffer.from(bytes));
      files.push(file);
    }
    manifest = { ...(manifest ?? empty), files, revision: randomUUID() };
  }

  const remote = {
    readManifest: async () => snapshot(),
    readVault: async () => ({ vaultId: "test", current: snapshot() }),
    async uploadBlob(file, bytes) {
      assert.deepEqual(entry(file.path, Buffer.from(bytes)), file);
      blobs.set(file.hash, Buffer.from(bytes));
    },
    async downloadBlob(file) {
      const bytes = blobs.get(file.hash);
      assert.ok(bytes, `missing server blob for ${file.path}`);
      assert.deepEqual(entry(file.path, bytes), file);
      return new Uint8Array(bytes);
    },
    async publishManifest(request, etag) {
      if (manifest?.receipts[request.deviceId] === request.operationId) return true;
      assert.equal(request.vaultId, "test");
      if ((snapshot()?.etag ?? null) !== etag) return false;
      for (const file of request.files) assert.deepEqual(entry(file.path, blobs.get(file.hash)), file);
      manifest = {
        ...(manifest ?? empty),
        files: structuredClone(request.files),
        revision: request.operationId,
        receipts: { ...manifest?.receipts, [request.deviceId]: request.operationId },
      };
      return true;
    },
  };

  return { remote, snapshot, changeServer, blobs };
}

async function createMac(t, { linked = true, server = testServer(), configured = true } = {}) {
  const root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "personal-sync-vault-")));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const configDir = ".obsidian";
  const installed = join(root, configDir, "plugins", "personal-sync");
  await fs.mkdir(installed, { recursive: true });
  const deviceId = randomUUID();
  const stateDir = join(deviceHome, "Library", "Application Support", "Obsidian Personal Sync", hash(installed));
  const localStorage = new Map();
  const leaves = [];
  const notices = [];
  const fg = foregroundFixture();

  const writeDisk = async (rel, content) => {
    const full = join(root, rel);
    await fs.mkdir(dirname(full), { recursive: true });
    await fs.writeFile(full, content);
  };
  const readDisk = async (rel) => fs.readFile(join(root, rel));
  const readText = async (rel) => fs.readFile(join(root, rel), "utf8");

  let processCalls = 0;
  const resolvedLinks = {};
  const renameCalls = [];
  const app = {
    vault: {
      adapter: new FileSystemAdapter(root),
      configDir,
      getFileByPath(path) {
        return existsSync(join(root, path)) ? new TFile(path) : null;
      },
      getAbstractFileByPath(path) {
        return existsSync(join(root, path)) ? new TFile(path) : null;
      },
      async process(file, cb) {
        processCalls++;
        const current = await fs.readFile(join(root, file.path), "utf8");
        const next = cb(current);
        await fs.writeFile(join(root, file.path), next, "utf8");
        return next;
      },
    },
    metadataCache: { resolvedLinks },
    fileManager: {
      async renameFile(file, newPath) {
        renameCalls.push({ from: file.path, to: newPath });
        await fs.mkdir(dirname(join(root, newPath)), { recursive: true });
        await fs.rename(join(root, file.path), join(root, newPath));
        // Simulate Obsidian updating wikilinks in notes listed in resolvedLinks.
        for (const [source, targets] of Object.entries(resolvedLinks)) {
          if (targets[file.path] && existsSync(join(root, source))) {
            const oldStem = file.path.replace(/\.md$/i, "");
            const newStem = newPath.replace(/\.md$/i, "");
            const text = await fs.readFile(join(root, source), "utf8");
            await fs.writeFile(join(root, source), text.replaceAll(`[[${oldStem}]]`, `[[${newStem}]]`), "utf8");
          }
        }
      },
    },
    workspace: {
      ...fg,
      getLeavesOfType: () => leaves,
      on() {},
      offref() {},
      iterateAllLeaves() {},
    },
    keymap: { pushScope() {}, popScope() {} },
    loadLocalStorage: (k) => structuredClone(localStorage.get(k) ?? null),
    saveLocalStorage: (k, v) => localStorage.set(k, structuredClone(v)),
  };

  if (configured) {
    await fs.mkdir(stateDir, { recursive: true });
    await fs.writeFile(join(stateDir, "connection.json"), JSON.stringify({
      url: "https://sync.invalid",
      token: "synthetic",
      deviceId,
      vaultId: linked ? "test" : null,
    }));
  }

  // Patch SyncRemote prototype methods dynamically so tests can swap server.remote methods.
  const attachServer = () => {
    onNotice = (message) => notices.push(message);
    for (const key of ["readManifest", "readVault", "uploadBlob", "downloadBlob", "publishManifest"]) {
      SyncRemote.prototype[key] = function (...args) {
        return server.remote[key].apply(this, args);
      };
    }
  };

  const plugin = new PersonalSync(app);
  attachServer();
  await plugin.onload();

  return {
    root,
    stateDir,
    deviceId,
    plugin,
    app,
    fg,
    leaves,
    notices,
    localStorage,
    writeDisk,
    readDisk,
    readText,
    getProcessCalls: () => processCalls,
    resolvedLinks,
    renameCalls,
    async syncNow() { attachServer(); await plugin.syncNow(); },
    async startSetup(mode) { attachServer(); await plugin.startSetup(mode); },
    async resolveConflicts(map) { attachServer(); return plugin.resolveConflicts(map); },
    async readState() { return JSON.parse(await fs.readFile(join(stateDir, "sync-state.json"), "utf8")); },
  };
}

run("first upload creates cloud manifest and first download joins while preserving local extras and conflict copies", async (t) => {
  const server = testServer(false);
  const macA = await createMac(t, { linked: false, server });
  await macA.writeDisk("Notes/Hello.md", "# Hello\n");
  await macA.writeDisk("Assets/pic.bin", Buffer.from([1, 2, 3, 4]));
  await macA.writeDisk(".git/HEAD", "ref: refs/heads/main\n");

  await macA.syncNow();
  assert.equal(macA.notices.at(-1), "setup modal opened");
  assert.equal(server.snapshot(), null);

  await macA.startSetup("upload");
  assert.equal(macA.plugin.connection.vaultId, "test");
  assert.deepEqual(server.snapshot().manifest.files.map((f) => f.path).sort(), ["Assets/pic.bin", "Notes/Hello.md"]);

  const macB = await createMac(t, { linked: false, server });
  await macB.writeDisk("Notes/Hello.md", "# Local divergent\n");
  await macB.writeDisk("LocalOnly.md", "keep me\n");
  await macB.startSetup("download");

  assert.equal(await macB.readText("Notes/Hello.md"), "# Hello\n");
  assert.equal(await macB.readText("LocalOnly.md"), "keep me\n");
  assert.deepEqual(await macB.readDisk("Assets/pic.bin"), Buffer.from([1, 2, 3, 4]));
  const notesEntries = await fs.readdir(join(macB.root, "Notes"));
  const conflictFile = notesEntries.find((name) => name.startsWith("Hello (conflict "));
  assert.ok(conflictFile, "expected conflict copy during first download");
  assert.equal(await macB.readText(`Notes/${conflictFile}`), "# Local divergent\n");
});

run("bidirectional sync handles create, edit, delete, open editor flush, and vault.process update", async (t) => {
  const server = testServer(false);
  const macA = await createMac(t, { linked: false, server });
  await macA.writeDisk("a.md", "v1\n");
  await macA.writeDisk("remove-me.md", "bye\n");
  await macA.startSetup("upload");

  const macB = await createMac(t, { linked: false, server });
  await macB.startSetup("download");

  // Unsaved edit in open MarkdownView on Mac A should flush automatically before upload.
  const view = new MarkdownView("a.md", "v2-unsaved\n", "v1\n", async (path, text) => {
    await macA.writeDisk(path, text);
  });
  macA.leaves.push({ view });
  await fs.unlink(join(macA.root, "remove-me.md"));
  await macA.writeDisk("new.bin", Buffer.from([9, 8, 7]));
  await macA.syncNow();

  await macB.syncNow();
  assert.equal(await macB.readText("a.md"), "v2-unsaved\n");
  assert.ok(macB.getProcessCalls() >= 1, "expected vault.process to update UTF-8 Markdown");
  assert.equal(existsSync(join(macB.root, "remove-me.md")), false);
  assert.deepEqual(await macB.readDisk("new.bin"), Buffer.from([9, 8, 7]));
  assert.ok(existsSync(join(macB.stateDir, "recovery")), "expected removed/replaced originals in recovery");
});

run("non-overlapping Markdown edits auto-merge across concurrent ETag contention", async (t) => {
  const server = testServer(false);
  const base = "line1\n\nmiddle\n\nline3\n";
  const macA = await createMac(t, { linked: false, server });
  await macA.writeDisk("doc.md", base);
  await macA.startSetup("upload");

  const macB = await createMac(t, { linked: false, server });
  await macB.startSetup("download");

  await macA.writeDisk("doc.md", base.replace("line1", "LINE1"));
  await macB.writeDisk("doc.md", base.replace("line3", "LINE3"));

  // Simulate Mac A winning the ETag right before Mac B publishes.
  const origPublish = server.remote.publishManifest;
  let injected = false;
  server.remote.publishManifest = async (request, etag) => {
    if (!injected) {
      injected = true;
      server.changeServer("doc.md", base.replace("line1", "LINE1"));
    }
    return origPublish(request, etag);
  };

  await macB.syncNow();
  const expected = "LINE1\n\nmiddle\n\nLINE3\n";
  assert.equal(await macB.readText("doc.md"), expected);

  server.remote.publishManifest = origPublish;
  await macA.syncNow();
  assert.equal(await macA.readText("doc.md"), expected);
});

run("overlapping Markdown and binary conflicts queue for interactive resolution without mutating disk or blocking safe files", async (t) => {
  const server = testServer(false);
  const macA = await createMac(t, { linked: false, server });
  await macA.writeDisk("note.md", "header\n\nhello\n\nfooter\n");
  await macA.writeDisk("img.png", Buffer.from([0, 1, 1, 1]));
  await macA.writeDisk("other.md", "unchanged\n");
  await macA.startSetup("upload");

  const macB = await createMac(t, { linked: false, server });
  await macB.startSetup("download");

  // Both Macs edit the same line in note.md and both replace img.png; Mac A also edits other.md.
  await macA.writeDisk("note.md", "header\n\nfrom Mac A\n\nfooter\n");
  await macA.writeDisk("img.png", Buffer.from([0, 2, 2, 2]));
  await macA.writeDisk("other.md", "updated cleanly\n");
  await macA.syncNow();

  await macB.writeDisk("note.md", "header\n\nfrom Mac B\n\nfooter\n");
  await macB.writeDisk("img.png", Buffer.from([0, 3, 3, 3]));
  await macB.syncNow();

  // Unrelated file synced cleanly; conflicted files are untouched on disk and queued in pendingConflicts.
  assert.equal(await macB.readText("other.md"), "updated cleanly\n");
  assert.equal(await macB.readText("note.md"), "header\n\nfrom Mac B\n\nfooter\n");
  assert.deepEqual(await macB.readDisk("img.png"), Buffer.from([0, 3, 3, 3]));
  assert.equal(macB.plugin.pendingConflicts.length, 2);
  assert.equal(macB.notices.at(-1), "conflict modal opened");

  const textItem = macB.plugin.pendingConflicts.find((c) => c.kind === "text");
  const binItem = macB.plugin.pendingConflicts.find((c) => c.kind === "binary");
  assert.ok(textItem && binItem, "expected text and binary conflict items");
  assert.equal(binItem.mediaType, "image");

  // Resolve text conflict via hunk merge (both-local-first) and binary via keep-both.
  const storeB = new StateStore(macB.app.vault, "personal-sync");
  const plan = await buildTextConflictHunks(
    await macB.readDisk("note.md"),
    await storeB.readConflictBlob(textItem.remoteEntry.hash),
    await storeB.readConflictBlob(textItem.baseEntry.hash),
  );
  assert.equal(plan.conflictCount, 1);
  const [hunk] = plan.segments.filter((s) => s.kind === "conflict");
  const mergedBytes = assembleMergedText(plan, new Map([[hunk.id, { mode: "both-local-first" }]]));

  const res = await macB.resolveConflicts(new Map([
    [textItem.id, { kind: "text", action: "merged", bytes: mergedBytes }],
    [binItem.id, { kind: "binary", action: "keep-both", copyPath: "img-macB.png" }],
  ]));
  assert.equal(res.appliedIds.length, 2);
  assert.equal(macB.plugin.pendingConflicts.length, 0);
  assert.equal(await macB.readText("note.md"), "header\n\nfrom Mac B\nfrom Mac A\n\nfooter\n");
  assert.deepEqual(await macB.readDisk("img.png"), Buffer.from([0, 2, 2, 2]));
  assert.deepEqual(await macB.readDisk("img-macB.png"), Buffer.from([0, 3, 3, 3]));

  // Mac A pulls both resolved changes cleanly and subsequent sync is a no-op.
  await macA.syncNow();
  assert.equal(await macA.readText("note.md"), "header\n\nfrom Mac B\nfrom Mac A\n\nfooter\n");
  assert.deepEqual(await macA.readDisk("img-macB.png"), Buffer.from([0, 3, 3, 3]));
  await macB.syncNow();
  assert.match(macB.notices.at(-1), /已是最新/);
});

run("modify vs delete conflicts enter queue in both directions and honor keep-modified or confirm-delete", async (t) => {
  const server = testServer(false);
  const macA = await createMac(t, { linked: false, server });
  await macA.writeDisk("local-ed.md", "v0\n");
  await macA.writeDisk("remote-ed.md", "v0\n");
  await macA.writeDisk("confirm-del-local.md", "v0\n");
  await macA.writeDisk("confirm-del-remote.md", "v0\n");
  await macA.startSetup("upload");

  const macB = await createMac(t, { linked: false, server });
  await macB.startSetup("download");

  // Mac A deletes local-ed & confirm-del-local; edits remote-ed & confirm-del-remote.
  await fs.unlink(join(macA.root, "local-ed.md"));
  await fs.unlink(join(macA.root, "confirm-del-local.md"));
  await macA.writeDisk("remote-ed.md", "remote edit\n");
  await macA.writeDisk("confirm-del-remote.md", "remote edit doomed\n");
  await macA.syncNow();

  // Mac B edits local-ed & confirm-del-local; deletes remote-ed & confirm-del-remote.
  await macB.writeDisk("local-ed.md", "local edit\n");
  await macB.writeDisk("confirm-del-local.md", "local edit doomed\n");
  await fs.unlink(join(macB.root, "remote-ed.md"));
  await fs.unlink(join(macB.root, "confirm-del-remote.md"));
  await macB.syncNow();

  assert.equal(macB.plugin.pendingConflicts.length, 4);
  const byPath = new Map(macB.plugin.pendingConflicts.map((c) => [c.path, c]));
  assert.equal(byPath.get("local-ed.md").direction, "local-edited-remote-deleted");
  assert.equal(byPath.get("remote-ed.md").direction, "remote-edited-local-deleted");

  await macB.resolveConflicts(new Map([
    [byPath.get("local-ed.md").id, { kind: "modify-delete", action: "keep-modified" }],
    [byPath.get("remote-ed.md").id, { kind: "modify-delete", action: "keep-modified" }],
    [byPath.get("confirm-del-local.md").id, { kind: "modify-delete", action: "confirm-delete" }],
    [byPath.get("confirm-del-remote.md").id, { kind: "modify-delete", action: "confirm-delete" }],
  ]));
  assert.equal(macB.plugin.pendingConflicts.length, 0);

  assert.equal(await macB.readText("local-ed.md"), "local edit\n");
  assert.equal(await macB.readText("remote-ed.md"), "remote edit\n");
  assert.equal(existsSync(join(macB.root, "confirm-del-local.md")), false);
  assert.equal(existsSync(join(macB.root, "confirm-del-remote.md")), false);

  await macA.syncNow();
  assert.equal(await macA.readText("local-ed.md"), "local edit\n");
  assert.equal(await macA.readText("remote-ed.md"), "remote edit\n");
  assert.equal(existsSync(join(macA.root, "confirm-del-local.md")), false);
  assert.equal(existsSync(join(macA.root, "confirm-del-remote.md")), false);
});

run("case-only rename, folder case rename (with .DS_Store), and file<->folder swap sync cleanly on macOS APFS", async (t) => {
  const server = testServer(false);
  const macA = await createMac(t, { linked: false, server });
  await macA.writeDisk("todo.md", "tasks\n");
  await macA.writeDisk("docs/a.md", "doc a\n");
  await macA.writeDisk("swap", "was a file\n");
  await macA.writeDisk("dirswap/inner.md", "was in dir\n");
  await macA.startSetup("upload");

  const macB = await createMac(t, { linked: false, server });
  await macB.startSetup("download");
  // Drop a macOS .DS_Store inside Mac B's folders to verify empty-dir pruning handles it.
  await macB.writeDisk("docs/.DS_Store", Buffer.from([0, 1]));
  await macB.writeDisk("dirswap/.DS_Store", Buffer.from([0, 1]));

  // Mac A performs case-only renames and file<->folder swaps.
  await fs.rename(join(macA.root, "todo.md"), join(macA.root, "Todo.md"));
  await fs.rename(join(macA.root, "docs"), join(macA.root, "Docs"));
  await fs.unlink(join(macA.root, "swap"));
  await macA.writeDisk("swap/child.md", "now a folder\n");
  await fs.rm(join(macA.root, "dirswap"), { recursive: true, force: true });
  await macA.writeDisk("dirswap", "now a file\n");
  await macA.syncNow();

  await macB.syncNow();
  const rootEntries = await fs.readdir(macB.root);
  assert.ok(rootEntries.includes("Todo.md"), `expected Todo.md in ${rootEntries}`);
  assert.ok(rootEntries.includes("Docs"), `expected Docs in ${rootEntries}`);
  assert.equal(await macB.readText("Docs/a.md"), "doc a\n");
  assert.equal(await macB.readText("swap/child.md"), "now a folder\n");
  assert.equal(await macB.readText("dirswap"), "now a file\n");
});

run("lost publish reply recovers via device receipt even when another Mac supersedes it", async (t) => {
  const server = testServer(false);
  const macA = await createMac(t, { linked: false, server });
  await macA.writeDisk("a.md", "v0\n");
  await macA.startSetup("upload");

  const macB = await createMac(t, { linked: false, server });
  await macB.startSetup("download");
  await macB.writeDisk("b.md", "from B\n");

  const origPublish = server.remote.publishManifest;
  let droppedOnce = false;
  server.remote.publishManifest = async (request, etag) => {
    const ok = await origPublish(request, etag);
    if (!droppedOnce) {
      droppedOnce = true;
      // Another Mac immediately publishes a newer revision before Mac B hears back.
      server.changeServer("c.md", "from A\n");
      throw new Error("simulated timeout after server commit");
    }
    return ok;
  };

  await macB.syncNow();
  assert.equal(await macB.readText("b.md"), "from B\n");
  assert.equal(await macB.readText("c.md"), "from A\n");
  assert.equal((await macB.readState()).pending, null);
});

run("daily foreground auto-sync runs once per local day and retries after failure", async (t) => {
  const server = testServer(true);
  const mac = await createMac(t, { linked: true, server });
  let reads = 0;
  let failNext = true;
  const origRead = server.remote.readManifest;
  server.remote.readManifest = async () => {
    reads++;
    if (failNext) {
      failNext = false;
      throw new Error("offline");
    }
    return origRead();
  };

  mac.fg.openLayout();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(reads, 1);

  // Failed attempt should retry on next focus.
  mac.fg.focus();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(reads, 2);

  // Successful sync records today's date; subsequent focus does not re-sync.
  mac.fg.focus();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(reads, 2);

  // Manual Sync now still runs.
  await mac.syncNow();
  assert.equal(reads, 3);
});

run("StateStore prunes recovery folders older than retention window", async (t) => {
  const mac = await createMac(t, { linked: true });
  const store = new StateStore(mac.app.vault, "personal-sync");
  const oldDir = join(store.stateDir, "recovery", "2020-01-01", "120000-deadbeef");
  const freshPath = await store.saveRecovery("kept.md", new TextEncoder().encode("hi"));
  await fs.mkdir(oldDir, { recursive: true });
  await fs.writeFile(join(oldDir, "old.md"), "old");

  await store.pruneRecovery(14);
  assert.equal(existsSync(join(store.stateDir, "recovery", "2020-01-01")), false);
  assert.equal(existsSync(freshPath), true);
});

run(".obsidian config syncs plugins/settings while excluding workspace files, nested dotfiles, and hidden conflict clutter", async (t) => {
  const server = testServer(false);
  const macA = await createMac(t, { linked: false, server });
  await macA.writeDisk("Notes/Hello.md", "# Hello\n");
  await macA.writeDisk(".obsidian/app.json", '{"livePreview":true}\n');
  await macA.writeDisk(".obsidian/themes/Minimal/theme.css", "body { color: #111; }\n");
  await macA.writeDisk(".obsidian/plugins/calendar/data.json", '{"weekStart":"monday"}\n');
  await macA.writeDisk(".obsidian/workspace.json", '{"active":"macA"}\n');
  await macA.writeDisk(".obsidian/workspace-mobile.json", '{"active":"mobile"}\n');
  await macA.writeDisk(".obsidian/.DS_Store", Buffer.from([0, 1]));
  await macA.writeDisk(".obsidian/plugins/calendar/.git/HEAD", "ref: refs/heads/main\n");
  await macA.writeDisk(".git/HEAD", "ref: refs/heads/main\n");
  await macA.startSetup("upload");

  assert.deepEqual(server.snapshot().manifest.files.map((f) => f.path).sort(), [
    ".obsidian/app.json",
    ".obsidian/plugins/calendar/data.json",
    ".obsidian/themes/Minimal/theme.css",
    "Notes/Hello.md",
  ]);

  const macB = await createMac(t, { linked: false, server });
  await macB.writeDisk(".obsidian/app.json", '{"livePreview":false}\n');
  await macB.writeDisk(".obsidian/workspace.json", '{"active":"macB"}\n');
  await macB.startSetup("download");

  // Mac B adopts cloud .obsidian config cleanly, keeps its own workspace.json, creates no hidden conflict copy, and backs up to recovery.
  assert.equal(await macB.readText(".obsidian/app.json"), '{"livePreview":true}\n');
  assert.equal(await macB.readText(".obsidian/themes/Minimal/theme.css"), "body { color: #111; }\n");
  assert.equal(await macB.readText(".obsidian/plugins/calendar/data.json"), '{"weekStart":"monday"}\n');
  assert.equal(await macB.readText(".obsidian/workspace.json"), '{"active":"macB"}\n');
  const obsidianEntries = await fs.readdir(join(macB.root, ".obsidian"));
  assert.equal(obsidianEntries.some((name) => name.includes("conflict")), false);
  const recoveryEntries = await fs.readdir(join(macB.stateDir, "recovery"), { recursive: true });
  assert.ok(recoveryEntries.some((name) => name.endsWith(".obsidian/app.json")), "expected displaced .obsidian/app.json in recovery");

  // Concurrent edits to .obsidian/app.json converge to cloud version cleanly without creating conflict copies.
  await macA.writeDisk(".obsidian/app.json", '{"livePreview":true,"tabSize":2}\n');
  await macA.syncNow();
  await macB.writeDisk(".obsidian/app.json", '{"livePreview":true,"tabSize":4}\n');
  await macB.syncNow();
  assert.equal(await macB.readText(".obsidian/app.json"), '{"livePreview":true,"tabSize":2}\n');
  const obsidianEntriesAfter = await fs.readdir(join(macB.root, ".obsidian"));
  assert.equal(obsidianEntriesAfter.some((name) => name.includes("conflict")), false);

  // Removing a plugin on Mac A removes it on Mac B and prunes the empty plugin directory.
  await fs.rm(join(macA.root, ".obsidian/plugins/calendar"), { recursive: true, force: true });
  await macA.syncNow();
  await macB.syncNow();
  assert.equal(existsSync(join(macB.root, ".obsidian/plugins/calendar")), false);
  assert.equal(existsSync(join(macB.root, ".obsidian/app.json")), true);
  assert.equal(macB.plugin.pendingConflicts.length, 0);
});

run("path-case conflicts isolate cleanly while unrelated files sync, and resolve with backlink updates", async (t) => {
  const server = testServer(false);
  const macA = await createMac(t, { linked: false, server });
  await macA.writeDisk("safe.md", "v1\n");
  await macA.writeDisk("Index.md", "See [[todo]]\n");
  await macA.startSetup("upload");

  const macB = await createMac(t, { linked: false, server });
  await macB.startSetup("download");

  // Mac A creates Todo.md & Docs/a.md and edits safe.md; Mac B creates todo.md & docs/b.md.
  await macA.writeDisk("Todo.md", "remote todo\n");
  await macA.writeDisk("Docs/a.md", "remote doc a\n");
  await macA.writeDisk("safe.md", "v2\n");
  await macA.syncNow();

  await macB.writeDisk("todo.md", "local todo\n");
  await macB.writeDisk("docs/b.md", "local doc b\n");
  macB.resolvedLinks["Index.md"] = { "todo.md": 1 };
  await macB.syncNow();

  // Safe file synced cleanly despite path-case conflicts!
  assert.equal(await macB.readText("safe.md"), "v2\n");
  assert.equal(macB.plugin.pendingConflicts.length, 2);
  const fileCase = macB.plugin.pendingConflicts.find((c) => c.kind === "path-case" && !c.isFolder);
  const dirCase = macB.plugin.pendingConflicts.find((c) => c.kind === "path-case" && c.isFolder);
  assert.ok(fileCase && dirCase, "expected both single-file and folder path-case conflicts");
  assert.deepEqual(new VaultFiles(macB.app).getBacklinks(["todo.md"]), ["Index.md"]);

  // Rename local todo.md -> todo-local.md (with backlinks updated!), merge docs/ -> Docs/.
  await macB.resolveConflicts(new Map([
    [fileCase.id, { kind: "path-case", action: "rename-local", newLocalPrefix: "todo-local.md", updateLinks: true }],
    [dirCase.id, { kind: "path-case", action: "use-remote", updateLinks: true }],
  ]));

  assert.equal(macB.plugin.pendingConflicts.length, 0);
  assert.equal(await macB.readText("Index.md"), "See [[todo-local]]\n");
  assert.equal(await macB.readText("todo-local.md"), "local todo\n");
  assert.equal(await macB.readText("Todo.md"), "remote todo\n");
  assert.equal(await macB.readText("Docs/a.md"), "remote doc a\n");
  assert.equal(await macB.readText("Docs/b.md"), "local doc b\n");

  await macA.syncNow();
  assert.equal(await macA.readText("Index.md"), "See [[todo-local]]\n");
  assert.equal(await macA.readText("todo-local.md"), "local todo\n");
  assert.equal(await macA.readText("Docs/b.md"), "local doc b\n");
});

run("file vs directory conflicts isolate cleanly and support rename-local with backlinks, keep-remote, and keep-local", async (t) => {
  const server = testServer(false);
  const macA = await createMac(t, { linked: false, server });
  await macA.writeDisk("hub.md", "Link [[Alpha]]\n");
  await macA.startSetup("upload");

  const macB = await createMac(t, { linked: false, server });
  await macB.startSetup("download");

  // Mac A creates directory Alpha/sub.md and file Beta; Mac B creates file Alpha and directory Beta/child.md.
  await macA.writeDisk("Alpha/sub.md", "remote inside Alpha dir\n");
  await macA.writeDisk("Beta", "remote Beta file\n");
  await macA.syncNow();

  await macB.writeDisk("Alpha", "local Alpha file\n");
  await macB.writeDisk("Beta/child.md", "local Beta dir\n");
  macB.resolvedLinks["hub.md"] = { Alpha: 1 };
  await macB.syncNow();

  assert.equal(macB.plugin.pendingConflicts.length, 2);
  const alphaConflict = macB.plugin.pendingConflicts.find((c) => c.kind === "file-dir" && c.conflictRootLocal === "Alpha");
  const betaConflict = macB.plugin.pendingConflicts.find((c) => c.kind === "file-dir" && c.conflictRootLocal === "Beta");
  assert.ok(alphaConflict && betaConflict);

  // Rename local Alpha file -> Alpha-note.md (updating link in hub.md), keep local Beta dir (removing remote Beta file).
  await macB.resolveConflicts(new Map([
    [alphaConflict.id, { kind: "file-dir", action: "rename-local", newLocalPath: "Alpha-note.md", updateLinks: true }],
    [betaConflict.id, { kind: "file-dir", action: "keep-local" }],
  ]));

  assert.equal(macB.plugin.pendingConflicts.length, 0);
  assert.equal(await macB.readText("hub.md"), "Link [[Alpha-note]]\n");
  assert.equal(await macB.readText("Alpha-note.md"), "local Alpha file\n");
  assert.equal(await macB.readText("Alpha/sub.md"), "remote inside Alpha dir\n");
  assert.equal(await macB.readText("Beta/child.md"), "local Beta dir\n");

  await macA.syncNow();
  assert.equal(await macA.readText("hub.md"), "Link [[Alpha-note]]\n");
  assert.equal(await macA.readText("Alpha-note.md"), "local Alpha file\n");
  assert.equal(await macA.readText("Beta/child.md"), "local Beta dir\n");
});

run("staleness protection refuses blind overwrite when a conflicted file changes before applying", async (t) => {
  const server = testServer(false);
  const macA = await createMac(t, { linked: false, server });
  await macA.writeDisk("doc.md", "v0\n");
  await macA.startSetup("upload");

  const macB = await createMac(t, { linked: false, server });
  await macB.startSetup("download");

  await macA.writeDisk("doc.md", "remote v1\n");
  await macA.syncNow();
  await macB.writeDisk("doc.md", "local v1\n");
  await macB.syncNow();

  assert.equal(macB.plugin.pendingConflicts.length, 1);
  const item = macB.plugin.pendingConflicts[0];

  // User edits doc.md outside the modal before clicking Apply.
  await macB.writeDisk("doc.md", "local v2 edited later\n");
  const result = await macB.resolveConflicts(new Map([
    [item.id, { kind: "text", action: "keep-remote" }],
  ]));

  // Must refuse stale overwrite and refresh the conflict with the new local content intact!
  assert.deepEqual(result.staleIds, [item.id]);
  assert.equal(result.appliedIds.length, 0);
  assert.equal(await macB.readText("doc.md"), "local v2 edited later\n");
  assert.equal(macB.plugin.pendingConflicts.length, 1);
  assert.equal(macB.plugin.pendingConflicts[0].localEntry.hash, hash(Buffer.from("local v2 edited later\n")));
});

run("pending conflicts persist across plugin reload and suppress automatic foreground sync", async (t) => {
  const server = testServer(false);
  const macA = await createMac(t, { linked: false, server });
  await macA.writeDisk("x.md", "v0\n");
  await macA.startSetup("upload");

  const macB = await createMac(t, { linked: false, server });
  await macB.startSetup("download");
  await macA.writeDisk("x.md", "A\n");
  await macA.syncNow();
  await macB.writeDisk("x.md", "B\n");
  await macB.syncNow();
  assert.equal(macB.plugin.pendingConflicts.length, 1);

  // Reload a fresh PersonalSync instance on the same vault: conflicts must reload and block auto-sync.
  const reloaded = new PersonalSync(macB.app);
  await reloaded.onload();
  assert.equal(reloaded.pendingConflicts.length, 1);

  let reads = 0;
  const origRead = server.remote.readManifest;
  server.remote.readManifest = async () => { reads++; return origRead(); };
  macB.fg.openLayout();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(reads, 0, "expected foreground auto-sync to stay quiet while conflicts are pending");
});
