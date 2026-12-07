import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const bump = args.find((arg) => arg !== "--dry-run");

function run(cmd, cmdArgs, { capture = false, allowDryRunSkip = false } = {}) {
  if (dryRun && allowDryRunSkip) {
    console.log(`[dry-run] ${cmd} ${cmdArgs.join(" ")}`);
    return "";
  }
  return execFileSync(cmd, cmdArgs, {
    encoding: "utf8",
    stdio: capture ? ["ignore", "pipe", "pipe"] : "inherit",
  });
}

function readJson(path) {
  return JSON.parse(readFileSync(resolve(path), "utf8"));
}

function writeJson(path, data) {
  if (dryRun) {
    console.log(`[dry-run] update ${path}`);
    return;
  }
  writeFileSync(resolve(path), JSON.stringify(data, null, 2) + "\n");
}

function nextVersion(current, target) {
  if (!target) return current;
  if (/^\d+\.\d+\.\d+$/.test(target)) return target;
  const parts = current.split(".").map(Number);
  if (parts.length !== 3 || parts.some(Number.isNaN)) {
    throw new Error(`manifest.json 中的当前版本号无效：${current}`);
  }
  const [major, minor, patch] = parts;
  if (target === "patch") return `${major}.${minor}.${patch + 1}`;
  if (target === "minor") return `${major}.${minor + 1}.0`;
  if (target === "major") return `${major + 1}.0.0`;
  throw new Error(`无效的版本参数：${target}（请传 patch / minor / major 或 X.Y.Z）`);
}

function main() {
  const manifest = readJson("manifest.json");
  const pkg = readJson("package.json");
  const versions = readJson("versions.json");
  const version = nextVersion(manifest.version, bump);

  if (!dryRun) {
    if (run("git", ["status", "--porcelain"], { capture: true }).trim()) {
      throw new Error("工作区有未提交的改动，请先 git commit 后再发布。");
    }
    const remotes = run("git", ["remote"], { capture: true }).trim().split("\n").filter(Boolean);
    if (!remotes.includes("origin")) {
      throw new Error("未配置 git remote origin，请先关联 GitHub 仓库。");
    }
    try {
      run("gh", ["auth", "status"], { capture: true });
    } catch {
      throw new Error("请先运行 gh auth login 登录 GitHub CLI。");
    }
  }

  const existingTags = run("git", ["tag", "-l", version], { capture: true }).trim();
  if (existingTags === version) {
    throw new Error(`标签 ${version} 已存在，请指定新版本号（例如 npm run release -- patch）。`);
  }

  run("npm", ["test"], { allowDryRunSkip: true });

  const changed = version !== manifest.version || pkg.version !== version || versions[version] !== manifest.minAppVersion;
  if (changed) {
    manifest.version = version;
    pkg.version = version;
    versions[version] = manifest.minAppVersion;
    writeJson("manifest.json", manifest);
    writeJson("package.json", pkg);
    writeJson("versions.json", versions);
  }

  run("npm", ["run", "build"], { allowDryRunSkip: true });

  if (changed) {
    run("git", ["add", "manifest.json", "package.json", "versions.json"], { allowDryRunSkip: true });
    run("git", ["commit", "-m", `Release ${version}`], { allowDryRunSkip: true });
  }

  run("git", ["tag", version], { allowDryRunSkip: true });
  run("git", ["push", "origin", "HEAD"], { allowDryRunSkip: true });
  run("git", ["push", "origin", version], { allowDryRunSkip: true });

  const assets = [
    "dist/personal-sync/main.js",
    "dist/personal-sync/manifest.json",
    "dist/personal-sync/styles.css",
  ];
  run("gh", ["release", "create", version, ...assets, "--title", version, "--generate-notes"], {
    allowDryRunSkip: true,
  });

  console.log(dryRun ? `[dry-run] 将发布版本 ${version}` : `已发布 GitHub Release ${version}，两台 Mac 可在 BRAT 中更新。`);
}

try {
  main();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
