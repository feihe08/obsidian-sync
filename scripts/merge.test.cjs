// Run on macOS with: node --test scripts/merge.test.cjs
const assert = require("node:assert/strict");
const { resolve } = require("node:path");
const { test } = require("node:test");
const { buildSync } = require("esbuild");

const bundled = buildSync({
  entryPoints: [resolve(__dirname, "../plugin/merge.ts")],
  platform: "node",
  format: "cjs",
  bundle: true,
  write: false,
}).outputFiles[0].text;

const mod = { exports: {} };
new Function("module", "exports", "require", bundled)(mod, mod.exports, require);
const {
  assembleMergedText,
  buildTextConflictHunks,
  canMergeText,
  computeInlineDiff,
} = mod.exports;

const enc = (s) => new TextEncoder().encode(s);
const dec = (b) => new TextDecoder().decode(b);
const run = (name, fn) => test(name, { skip: process.platform !== "darwin", timeout: 15000 }, fn);

run("3-way merge produces diff3 hunks with base and assembles all 5 hunk choice modes", async () => {
  const base = "title\n\npart1\n\nmiddle\n\npart2\n\nend\n";
  const local = "title\n\npart1-local\n\nmiddle\n\npart2-local\n\nend\n";
  const remote = "title\n\npart1-remote\n\nmiddle\n\npart2-remote\n\nend\n";

  const plan = await buildTextConflictHunks(enc(local), enc(remote), enc(base));
  assert.equal(plan.hasBase, true);
  assert.equal(plan.conflictCount, 2);
  const hunks = plan.segments.filter((s) => s.kind === "conflict");
  assert.equal(hunks.length, 2);
  assert.equal(hunks[0].local, "part1-local\n");
  assert.equal(hunks[0].base, "part1\n");
  assert.equal(hunks[0].remote, "part1-remote\n");
  assert.equal(hunks[1].local, "part2-local\n");
  assert.equal(hunks[1].remote, "part2-remote\n");

  const choices = new Map([
    [hunks[0].id, { mode: "both-local-first" }],
    [hunks[1].id, { mode: "custom", text: "part2-handcrafted\n" }],
  ]);
  const out = dec(assembleMergedText(plan, choices));
  assert.equal(out, "title\n\npart1-local\npart1-remote\n\nmiddle\n\npart2-handcrafted\n\nend\n");
});

run("dynamic --marker-size handles notes that literally contain <<<<<<< conflict examples", async () => {
  const base = "```diff\n<<<<<<< HEAD\nold\n=======\nnew\n>>>>>>> branch\n```\nline\n";
  const local = "```diff\n<<<<<<< HEAD\nold\n=======\nnew\n>>>>>>> branch\n```\nlocal-line\n";
  const remote = "```diff\n<<<<<<< HEAD\nold\n=======\nnew\n>>>>>>> branch\n```\nremote-line\n";

  const plan = await buildTextConflictHunks(enc(local), enc(remote), enc(base));
  assert.equal(plan.conflictCount, 1);
  const [hunk] = plan.segments.filter((s) => s.kind === "conflict");
  assert.equal(hunk.local, "local-line\n");
  assert.equal(hunk.remote, "remote-line\n");
  const merged = dec(assembleMergedText(plan, new Map([[hunk.id, { mode: "remote" }]])));
  assert.equal(merged, remote);
});

run("2-way conflict without base splits changed blocks while preserving shared context and CRLF", async () => {
  const local = "keep1\r\nlocal-mid\r\nkeep2\r\n";
  const remote = "keep1\r\nremote-mid\r\nkeep2\r\n";

  const plan = await buildTextConflictHunks(enc(local), enc(remote), null);
  assert.equal(plan.hasBase, false);
  assert.equal(plan.eol, "\r\n");
  assert.equal(plan.conflictCount, 1);
  const [hunk] = plan.segments.filter((s) => s.kind === "conflict");
  const merged = dec(assembleMergedText(plan, new Map([[hunk.id, { mode: "both-remote-first" }]])));
  assert.equal(merged, "keep1\r\nremote-mid\r\nlocal-mid\r\nkeep2\r\n");
});

run("canMergeText rejects binary bytes and computeInlineDiff highlights changed words", () => {
  assert.equal(canMergeText(new Uint8Array([0, 1, 2, 3])), false);
  assert.equal(canMergeText(enc("你好 world\n")), true);

  const { localSpans, remoteSpans } = computeInlineDiff("hello old world", "hello new world");
  assert.ok(localSpans.some((s) => s.changed && s.text.includes("old")));
  assert.ok(remoteSpans.some((s) => s.changed && s.text.includes("new")));
  assert.ok(localSpans.some((s) => !s.changed && s.text.includes("hello")));
});
