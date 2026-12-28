# Surety Desktop

Tauri 2 外壳 + Bun 进程内本地运行时（方案 B）。不需要 Cloudflare 账号、Node、`cf dev` 或 Vite 开发服务器。

## 结构

- `src/server.ts`：`Bun.serve` 单进程服务。`/__local/*` 返回锁定的 Demo 会话；`/__instance/<id>/api/*` 直接调用 `apps/worker/src/index.ts` 的 Hono app；其余路径回退到 SPA `index.html`。
- `src/d1.ts`：基于 `bun:sqlite` 的 D1 最小组件，供 Drizzle D1 driver 使用。
- `src/r2.ts`：基于本地文件系统的 R2 最小组件（`put/get/head/delete`），附件写入 `<data-dir>/attachments/policies/<policyId>/`。
- `src/fixture-auth.ts`：每次启动生成的 RS256 fixture issuer，替代 Cloudflare Access；同时复用 `apps/worker/local/fixtures.ts` 的合成 Demo 目录。
- `src-tauri/`：Tauri 2 壳。启动 `surety-runtime` sidecar（参数 `--data-dir <app_local_data_dir>/data --web-root <resource_dir>/static --port 0`），读取 stdout 的 `{"event":"ready","url":...}` 后创建窗口加载该地址；退出时结束 sidecar。

`/__local/capability` 返回 `locked: true`，前端因此隐藏环境切换；API 只通过带每次启动随机 UUID 的 `/__instance/<uuid>/api/*` 暴露，`/api/*` 仅保留公开健康检查 `/api/live`。本地模式下的 Backy webhook 和作者头像由同一进程的确定性 fixture 边界应答。桌面模式仅提供本地 Demo/个人数据，不包含 Cloudflare Access 登录或 CLI bearer 登录流程。

## 数据

Windows 默认数据目录由 Tauri 的 `app_local_data_dir()` 决定：`%LOCALAPPDATA%\ai.hexly.surety\data`。

- `surety.sqlite`（WAL，首次启动自动执行 `apps/worker/migrations/` 中已内嵌的迁移）
- `attachments/`
- `catalog.json`（首次建库写入 Demo 数据后的标记；之后重启不会重复灌入）

删除该目录即可得到全新的首次启动体验。数据库结构版本记录在 `_surety_migrations` 表。

## 构建

在仓库根目录执行（需要 Bun 1.5.0、Rust MSVC 工具链；WebView2 在 Windows 11 自带）：

```bash
bun install
bun run build:desktop
```

流程：Vite 构建 SPA 到 `apps/worker/static` → `bun build --compile` 生成
`apps/desktop/src-tauri/binaries/surety-runtime-<target-triple>.exe` → `tauri build`。
产物位于 `apps/desktop/src-tauri/target/release/`：

- `surety-desktop.exe`（主程序）
- `surety-runtime.exe`、`static/`（未打包运行时的同目录依赖）
- `bundle/nsis/Surety_2.3.18_x64-setup.exe`（NSIS 安装包）

只做快速调试构建（不生成安装包）：

```bash
bun run build:desktop -- --debug --no-bundle
./apps/desktop/src-tauri/target/debug/surety-desktop.exe
```

直接运行本地运行时（开发调试，默认读取仓库 `apps/worker/static`）：

```bash
bun run --cwd apps/desktop start -- --data-dir ./.surety-desktop-dev --port 7012
```

## 测试

```bash
bun test apps/desktop/__tests__
```

覆盖 SPA 静态/回退、锁定会话、Demo 数据读写、同源校验、作者 profile fixture 边界、multipart 附件上传下载、重启后数据与附件持久化及不重复灌入。

## 当前边界

- 安装包未签名（无 Authenticode 证书，SmartScreen 可能提示）；未配置自动更新。
- 未做单实例锁、托盘、启动时加载页；关闭窗口时通过 `CommandChild::kill()` 强杀 sidecar，SQLite WAL 在下次启动时自动恢复。
- `/api/live` 和 fixture 边界以外的云端能力不适用桌面端；侧边栏的“退出登录”仍指向上游 Cloudflare Access 登出地址，桌面本地会话下无实际意义。
- 仅验证了 Windows x64 构建；macOS 需签名/公证，Linux 需 WebKitGTK 依赖。Tauri `csp: null` 为临时配置，发布前应收紧到本地回环地址。
- 仅实现 Worker 实际使用的 D1/R2 表面；`D1Database.dump()`、R2 列表/分片读取等未实现。
