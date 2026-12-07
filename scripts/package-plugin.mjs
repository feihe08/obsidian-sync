import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rename, rm } from "node:fs/promises";
import { resolve } from "node:path";

const dist = resolve("dist");
const { id, version } = JSON.parse(await readFile(resolve(dist, "personal-sync/manifest.json"), "utf8"));
const output = `${id}-${version}.zip`;
const temp = await mkdtemp(resolve(dist, ".package-"));
try {
  // Start a fresh archive so files from prior builds can never enter the release.
  execFileSync("zip", ["-q", "-X", resolve(temp, output), `${id}/main.js`, `${id}/manifest.json`, `${id}/styles.css`], { cwd: dist });
  await rename(resolve(temp, output), resolve(dist, output));
} finally {
  await rm(temp, { recursive: true, force: true });
}
