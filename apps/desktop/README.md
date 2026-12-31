# Future Desktop

Tauri 2 外壳 + Bun 进程内本地运行时（方案 B）。不需要 Cloudflare 账号、Node、`cf dev` 或 Vite 开发服务器。

## 结构

- `src/server.ts`：`Bun.serve` 单进程服务。`/__local/*` 返回锁定的 Demo 会话；`/__instance/<id>/api/*` 直接调用 `apps/worker/src/index.ts` 的 Hono app；其余路径回退到 SPA `index.html`。
- `src/d1.ts`：基于 `bun:sqlite` 的 D1 最小组件，供 Drizzle D1 driver 使用。
- `src/r2.ts`：基于本地文件系统的 R2 最小组件（`put/get/head/delete`），附件写入 `<data-dir>/attachments/policies/<policyId>/`。
- `src/fixture-auth.ts`：每次启动生成的 RS256 fixture issuer，替代 Cloudflare Access；同时复用 `apps/worker/local/fixtures.ts` 的合成 Demo 目录。
- `src-tauri/`：Tauri 2 壳。启动 `future-runtime` sidecar（参数 `--data-dir <app_local_data_dir>/data --web-root <resource_dir>/static --port 0`；可用环境变量 `FUTURE_DESKTOP_DATA_DIR` 覆盖数据目录）。全新数据目录首次启动显示引导页，由用户选择“从空白开始”（传 `--no-seed`）或“载入示例数据”，选择写入 `setup.json` 后才启动 runtime；已有数据库/标记的数据目录直接启动。窗口先显示打包的加载页；读取到 stdout 的 `{"event":"ready","url":...}` 后导航到回环地址，20 秒未就绪或 sidecar 异常退出时在窗口内显示中文错误；恢复备份后 runtime 以退出码 42 退出时自动重启 sidecar 并导航到新端口。单实例由 `tauri-plugin-single-instance` 保证，二次启动只聚焦已有窗口。系统托盘提供显示主窗口、打开数据目录、打开日志目录、开机自动启动（注册表 Run 项）、检查更新…和退出。退出时先向 sidecar stdin 写 `shutdown\n` 并等待优雅退出（最多 3 秒），超时才 kill。

`/__local/capability` 与 `/__local/start` 返回 `locked: true, desktop: true`，前端因此隐藏环境切换、Cloudflare Access 退出登录、开发者/CLI、Backy 推送和 hexly.ai 链接，只保留本地数据标识与 JSON 导出；Windows/Linux 搜索快捷键提示为 `Ctrl+K`。API 只通过带每次启动随机 UUID 的 `/__instance/<uuid>/api/*` 暴露，`/api/*` 仅保留公开健康检查 `/api/live`。所有响应带 CSP 与基础安全头；本地模式下的 Backy webhook 和作者 profile 由同一进程的确定性 fixture 边界应答（作者名固定为“本地用户”）；`/__local/*` 备份/恢复/信息接口要求同源。桌面空白库首页显示“三步开始使用 Future”引导卡片，不渲染全零图表。桌面模式仅提供本地 Demo/个人数据，不包含 Cloudflare Access 登录或 CLI bearer 登录流程。

桌面设置页额外显示“本地数据与备份”卡片（数据/备份/日志目录、自动快照列表、完整备份下载）；非桌面模式不渲染也不请求这些端点。

数据安全接口（要求本机同源，跨站 `Origin`/`Referer` 返回 403）：

- `GET /__local/info`：返回 `desktop`、`version`、`dataDir`、`databasePath`、`attachmentsDir`、`backupsDir`、`logsDir`，以及 `backup.automaticRetention`（7）、`backup.manualRetention`（5）和按新到旧排序的 `backup.automaticSnapshots`。
- `GET /__local/backup`：即时生成并下载完整备份 zip。包含 `manifest.json`、由 `VACUUM INTO` 生成的独立 `future.sqlite` 快照，以及 `attachments/` 下全部附件和 `.metadata.json` 侧车。响应带 `Content-Disposition: attachment` 与 `X-Future-Backup: <文件名>`；zip 先写临时文件再原子改名，不暴露半成品。
- `POST /__local/restore`：上传 `application/zip`（也接受 `application/octet-stream`，最大 512 MiB）恢复完整备份。运行时流式接收上传，校验 manifest（`app:"future", formatVersion:1`）、条目白名单/路径、附件总大小和 `PRAGMA integrity_check` 后写入 `dataDir/.restore-staging`，返回 `{ ok:true, restartRequired:true, exitCode:42 }` 并以退出码 **42** 优雅退出；外壳检测 42 后重启 sidecar，新进程在打开数据库前应用恢复。

## 数据

Windows 默认数据目录由 Tauri 的 `app_local_data_dir()` 决定：`%LOCALAPPDATA%\ai.hexly.future\data`。也可用环境变量 `FUTURE_DESKTOP_DATA_DIR` 覆盖；未设置时兼容读取旧变量 `SURETY_DESKTOP_DATA_DIR`。

从 Surety（≤2.3.x）升级到 Future 3.0.0：

- 新数据目录为空、旧目录 `%LOCALAPPDATA%\ai.hexly.surety\data` 存在时，首次启动会把旧目录复制到新目录（旧目录原样保留），并在新目录写下 `.migrated-from-surety` 标记。
- 数据目录中只有旧 `surety.sqlite` 时，启动前复制为 `future.sqlite`（含 `-wal/-shm`），旧文件保留；迁移记录表 `_surety_migrations` 自动改名为 `_future_migrations`。
- 自动快照保留策略和列表同时识别旧的 `surety-YYYY-MM-DD.sqlite` 与新的 `future-YYYY-MM-DD.sqlite`，手动备份同时识别 `Surety-backup-*.zip` 与 `Future-backup-*.zip`；同一天已有旧快照时不再生成重复的新快照。
- `POST /__local/restore` 同时接受旧格式（`app:"surety"` + `surety.sqlite`）和新格式（`app:"future"` + `future.sqlite`）备份；恢复前保存的 `pre-restore-*` 目录会保留原 DB 文件名。

- `future.sqlite`（WAL，首次启动自动执行 `apps/worker/migrations/` 中已内嵌的迁移）
- `attachments/`
- `catalog.json`（首次建库写入 Demo 数据后的标记；之后重启不会重复灌入）
- `setup.json`（首次启动引导选择：`demo` 或 `empty`；`empty` 时后续启动继续 `--no-seed`）
- `backups/`：每个本地自然日首次启动时生成 `future-YYYY-MM-DD.sqlite` 自动快照（最多保留 7 份，同日重启不重复）；按需完整备份保存为 `Future-backup-YYYYMMDD-HHMMSS.zip`（最多保留 5 份）
- `backups/pre-restore-YYYYMMDD-HHMMSS/`：应用恢复前自动保存的原 `future.sqlite`、`-wal/-shm`、`attachments/`、`catalog.json`，最多保留最近 2 份；恢复失败会自动尝试回滚，不完整的 staging 在下次启动时丢弃
- `logs/runtime.log`（运行时启动、关闭日志；壳日志在 `%LOCALAPPDATA%\ai.hexly.future\logs\future-shell.log`，超过 5 MiB 轮转）

删除该目录即可得到全新的首次启动体验。数据库结构版本记录在 `_future_migrations` 表。

## 构建

在仓库根目录执行（需要 Bun 1.5.0、Rust MSVC 工具链；WebView2 在 Windows 11 自带）：

```bash
bun install
bun run build:desktop
```

流程：Vite 构建 SPA 到 `apps/worker/static` → `bun build --compile` 生成
`apps/desktop/src-tauri/binaries/future-runtime-<target-triple>.exe` → `tauri build`。
启用自动更新后 `tauri build` 需要 updater 签名私钥：设置 `TAURI_SIGNING_PRIVATE_KEY` 为私钥文件**内容**（不是路径），密码密钥同时设置 `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`；否则构建会报缺少私钥。示例（PowerShell）：`$env:TAURI_SIGNING_PRIVATE_KEY = Get-Content -Raw <私钥文件>`。私钥不要提交到仓库；CI 通过仓库 Secrets 提供，发布 tag 构建需要正式私钥，普通分支构建由工作流临时生成一次性 key。
产物位于 `apps/desktop/src-tauri/target/release/`：

- `future-desktop.exe`（主程序）
- `future-runtime.exe`、`static/`（未打包运行时的同目录依赖）
- `bundle/nsis/Future_3.0.0_x64-setup.exe`（NSIS 安装包）
- `bundle/nsis/Future_3.0.0_x64-setup.exe.sig`（updater 签名，随 `latest.json` 发布）

只做快速调试构建（不生成安装包）：

```bash
bun run build:desktop -- --debug --no-bundle
./apps/desktop/src-tauri/target/debug/future-desktop.exe
```

直接运行本地运行时（开发调试，默认读取仓库 `apps/worker/static`）：

```bash
bun run --cwd apps/desktop start -- --data-dir ./.future-desktop-dev --port 7012
```

## 测试

```bash
bun test apps/desktop/__tests__ --path-ignore-patterns __none__
```

覆盖 SPA 静态/回退、锁定会话、Demo 数据读写、同源校验、作者 profile fixture 边界、multipart 附件上传下载、重启后数据与附件持久化及不重复灌入、完整备份恢复与退出码 42 流程。
`lifecycle.test.ts` 验证运行时就绪输出、安全响应头、stdin `shutdown` 优雅退出、日志落盘与 WAL checkpoint。
`backup.test.ts` 验证每日自动快照去重与 7 份保留、`/__local/info` 字段、完整 zip 的 manifest/一致性 SQLite 快照/附件及元数据、5 份手动备份保留与跨站拒绝。

版本一致性、Windows CI/Release 工作流、编译后 runtime E2E、静默安装冒烟脚本和发布注意事项见 [`docs/desktop-release.md`](../../docs/desktop-release.md)。

## 当前边界

- 安装包未做 Authenticode 签名（无代码签名证书，SmartScreen 可能提示）；自动更新已接入 Tauri updater 与签名校验，但真实下载安装更新依赖发布带签名 `latest.json` 的 GitHub Release（当前 fork 尚未跑发布工作流）。
- 恢复只支持 Future 或旧版 Surety 生成的完整备份 zip（`formatVersion:1`），恢复会替换当前数据并把原数据保留到 `backups/pre-restore-*`。
- 仅验证了 Windows x64 构建；macOS 需签名/公证，Linux 需 WebKitGTK 依赖。
- 仅实现 Worker 实际使用的 D1/R2 表面；`D1Database.dump()`、R2 列表/分片读取等未实现。

## 改名说明（Future 3.0.0）

- 产品显示名、安装包名（`Future_<version>_x64-setup.exe`）、主程序（`future-desktop.exe`）、运行时（`future-runtime.exe`）、包名（`@future/*`、`@nocoo/future`，CLI 命令 `future`）、日志（`future-shell.log`、`logs/runtime.log`）、Tauri identifier（`ai.hexly.future`）均已从 Surety 改名。
- **外部地址与绑定名保持不变**：GitHub 仓库仍为 `nocoo/surety`（上游）与 `wuwuzhazha/surety`（fork / 更新端点 `releases/latest/download/latest.json`）；站点与 API 域名 `surety.hexly.ai` / `surety-api.hexly.ai`、D1 `surety-db`、R2 `surety` 不随产品名改动，更新签名公钥与 GitHub Secrets 名（`TAURI_SIGNING_PRIVATE_KEY` 等）也保持不变。
- 旧版 Surety 的 `%LOCALAPPDATA%\ai.hexly.surety` 日志目录不会迁移；需要旧日志请自行保留。旧环境的 `SURETY_*` 变量（`SURETY_DESKTOP_DATA_DIR`、`SURETY_UPDATE_ENDPOINT`、CLI 的 `SURETY_API_URL` 等）仅作为新变量未设置时的回退。
- 数据库内部表名（`_surety_migrations`）只在首次打开时改名为 `_future_migrations`，不改动任何业务表结构；旧 `surety.sqlite` 文件保留不删。
