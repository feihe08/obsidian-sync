# p-sync

面向个人的 Obsidian 笔记同步插件（**Obsidian → Cloudflare Worker → 私有 R2**），追求简单、稳定、不丢数据。

当前版本专注做好 **两台 Mac 之间的双向同步** 与 **云端快照备份/还原**，iPhone 同步列在文末 TODO。

## 架构概览

- **后端（[worker/index.ts](worker/index.ts)）**：单个 Cloudflare Worker + 私有 R2 桶，使用 Bearer Token 鉴权。
  - `current.json`：当前文件清单（路径、SHA-256、字节数）和设备发布回执，通过强 `ETag`（`If-Match` / `If-None-Match`）保证并发原子更新。
  - `blobs/<sha256>`：按内容哈希存储的不可变文件字节，删除仅从清单移除引用，不影响历史快照。
  - `backups/<id>.json`：每日新加坡时间 23:55 自动快照（`<日期>~scheduled`）与手动快照（`<日期>~<revision>`），兼容读取早期纯日期快照。
- **插件（[plugin/](plugin/)）**：纯 macOS 桌面插件，本机连接配置、同步基准和 14 天内的恢复原件存放在库外 `~/Library/Application Support/Obsidian Personal Sync/<库编号>/`，不污染笔记库和 Git。

## 安装与配置（Mac）

要求 macOS + Obsidian 1.8.10+ + 系统 Git（`/usr/bin/git`，用于 Markdown 三方合并）。

### 方式一：通过 BRAT 安装并自动更新（推荐）

1. 在 Obsidian **设置 → 第三方插件 → 浏览** 中安装并启用 **BRAT**。
2. 在 BRAT 中点击 **Add Beta plugin**，填入本仓库地址 `feihe08/obsidian-sync`，安装后启用 **p-sync**。后续发布新版本后，BRAT 会自动提示更新。

### 方式二：本地手动安装

```sh
npm ci
npm run build
```

将 `dist/personal-sync/` 复制到目标 Vault 的 `.obsidian/plugins/personal-sync/`，重启 Obsidian 并启用 **p-sync**。

### 首次连接与同步

1. 在 **p-sync → 同步** 中填写服务器地址与访问令牌，点击 **保存连接**：
   - 正式服务：`https://obsidian-sync.figsky.com`（R2 桶 `obsidian-personal-sync`，`VAULT_ID = personal-notes`）
   - 测试服务：`https://obsidian-sync-test.figsky.com`（R2 桶 `obsidian-personal-sync-test`，`VAULT_ID = personal-sync-test`）
   - 访问令牌位于来源 Mac 的 `~/Library/Application Support/Obsidian Personal Sync/worker-secret.json` 中的 `SYNC_TOKEN`。
2. 首次关联：
   - **第一台 Mac**：点击 **上传本机笔记** 创建云端副本。
   - **其他 Mac**：点击 **从云端下载** 拉取云端副本（保留本机独有文件，同名异内容会自动保留冲突副本）。

## 同步规则

- **触发时机**：每天首次打开或回到 Obsidian 前台时自动同步一次；失败会在下次回到前台时重试。也可随时点击设置页 **立即同步** 或在命令面板执行 **p-sync: 立即同步**。同步弹窗提供 **取消同步** 按钮。
- **同步范围**：同步普通笔记、附件以及 `.obsidian/` 配置目录（含插件、主题、快捷键和设置，单文件上限 64 MiB）；自动排除 `.obsidian/workspace.json`、`.obsidian/workspace-mobile.json`、所有其他 `.` 开头的隐藏文件/目录（如 `.git`、`.trash`、`.DS_Store` 以及 `.obsidian/` 内部的隐藏文件）和符号链接。同步 `.obsidian/` 更新后，重启 Obsidian 即可让插件与主题变更生效。
- **未保存编辑**：同步开始前自动保存已打开的 Markdown 编辑器缓冲区；更新已打开的笔记时通过 `Vault.process` 原地刷新。
- **合并与冲突（弹窗式冲突解决中心）**：
  - Markdown 两端修改不重叠时，自动调用 `/usr/bin/git merge-file` 合并。
  - 日常双向同步遇到无法自动合并的冲突时，**先同步所有无冲突文件**，再把冲突项收进库外持久化队列并弹出 **「解决同步冲突」窗口**（底部状态栏与命令面板 `p-sync: 解决同步冲突` 可随时重新打开，处理前不改写笔记正文）：
    - **文本冲突**：基于 `/usr/bin/git merge-file --diff3` 与 `diff`，默认并排对比（可切统一视图 / 结果预览 / 显示 Base），支持逐块点选（选本机 / 选云端 / 本机+云端 / 云端+本机 / 原地手动编辑）或另存为两份。
    - **图片 / 音频 / 视频 / 二进制冲突**：不做字节 diff，直接并排预览（缩略图 / `<audio>` / `<video>` / 系统应用打开）并三选一（保留本机 / 保留云端 / 两者都保留）。
    - **大小写或文件/目录路径冲突**：不中断其他文件同步，在弹窗内选择统一命名或重命名保留两者；涉及真改名时默认调用 Obsidian 原生 `fileManager.renameFile()` 自动更新全库双向链接。
    - **修改 vs 删除冲突**：展示修改内容对比与反向链接提示，在「保留修改版 / 确认删除」间二选一。
    - **双向链接影响提示**：每条冲突卡片自动通过 `metadataCache.resolvedLinks` 提示有哪些笔记引用了当前冲突文件。
  - `.obsidian/` 配置文件双端修改时，静默以云端版本为准覆盖本机（不进弹窗打扰），被覆盖的本机原件仍备份到恢复区保留 14 天。
  - 首次「从云端下载」仍保留同名冲突副本的快速关联策略。
- **本地恢复区**：被远端覆盖或删除的本地原件会自动备份到 `~/Library/Application Support/Obsidian Personal Sync/<库编号>/recovery/`，14 天后自动清理。

## 备份与还原

- 在 **设置 → p-sync → 备份** 可查看所有按日/手动快照，并点击 **立即备份** 保存当前云端版本。
- 命令行从快照还原到空目录（自动逐文件校验 SHA-256）：
  ```sh
  node scripts/backup.mjs list "/path/to/connection.json"
  node scripts/backup.mjs manual "/path/to/connection.json"
  node scripts/backup.mjs restore "/path/to/connection.json" BACKUP_ID "/path/to/restored-notes"
  ```

## 开发、测试与发布

```sh
npm run check               # TypeScript 类型检查（插件 + Worker）
npm run build               # 检查、打包插件并生成 ZIP
npm test                    # 运行桌面同步、网络层与 Worker 备份测试
npm run release             # 发布当前 manifest.json 版本到 GitHub Release（供 BRAT 更新）
npm run release -- patch    # 递增版本号（patch/minor/major/X.Y.Z）、提交打标并发布
```

首次发布前需先提交改动并关联 GitHub 仓库：

```sh
git add -A && git commit -m "Simplify Mac sync and add release script"
gh repo create obsidian-sync --public --source=. --remote=origin --push
npm run release
```

Worker 配置见 [cloudflare.config.ts](cloudflare.config.ts)（`mode === "live"` 为正式环境，默认测试环境）。

## TODO

- [ ] **iPhone / iPad 同步**：等两台 Mac 长期稳定后，再按需补回移动端同步客户端与 Worker 的 `capacitor://localhost` CORS 支持。
- [ ] **按需优化**：若后续有需要，再补充自定义忽略规则或单文件冲突对比视图。
