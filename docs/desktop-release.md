# 桌面版发布与构建

Surety Desktop 使用 Tauri 2 外壳 + Bun 编译的 `surety-runtime` sidecar，当前目标只有 Windows x64（NSIS，用户级安装）。

## 本地构建

前置条件：Bun 1.5.0、Node.js 22.12+、Rust stable MSVC 工具链（`x86_64-pc-windows-msvc`）、WebView2（Windows 11 自带；安装器会检测/引导安装）。

```powershell
bun install --frozen-lockfile
bun scripts/verify-desktop-version.ts
bun test apps/desktop/__tests__
bun run build:desktop
```

`bun run build:desktop` 依次执行：

1. `apps/web` 的 Vite 构建 → `apps/worker/static`
2. `apps/desktop/scripts/build-runtime.ts`：`bun build --compile` → `apps/desktop/src-tauri/binaries/surety-runtime-x86_64-pc-windows-msvc.exe`
3. `tauri build` → `apps/desktop/src-tauri/target/release/surety-desktop.exe`、`surety-runtime.exe`、`static/`、`bundle/nsis/Surety_<version>_x64-setup.exe`

调试构建（不生成安装包）：

```powershell
bun run build:desktop -- --debug --no-bundle
apps\desktop\src-tauri\target\debug\surety-desktop.exe
```

## 版本号

发布前必须同步以下位置（保持一致）：

1. 根 `package.json` 的 `version`
2. `apps/desktop/package.json` 的 `version`
3. `apps/desktop/src-tauri/tauri.conf.json` 的 `version`
4. `apps/desktop/src-tauri/Cargo.toml` 的 `[package].version`
5. `apps/desktop/src-tauri/Cargo.lock` 中 `name = "surety-desktop"` 的 `version`（构建后由 Cargo 更新）

`bun scripts/verify-desktop-version.ts` 会检查前四项（存在 `Cargo.lock` 时一并检查第五项），不一致时以非 0 退出并列出差异。可用 `--root <dir>` 指向另一份仓库副本。

发布前可用脚本一次同步以上位置，再提交并由校验脚本复核：

```powershell
bun scripts/bump-desktop-version.ts 2.3.19
bun scripts/verify-desktop-version.ts
```

Tauri `productName` 为 `Surety`，安装包文件名因此为 `Surety_<version>_x64-setup.exe`；发布 tag 使用 `desktop-v<version>`，工作流会校验 tag 与 `package.json` 版本一致。

## GitHub Actions

`.github/workflows/desktop-release.yml`：

- 触发：`push` 到 `main` 或 `feat/desktop*`、相关路径的 `pull_request`、手动 `workflow_dispatch`、以及推送 `desktop-v*` tag。
- `build`（`windows-latest`）：安装 Node 22 / Bun 1.5.0 / Rust MSVC → `bun install --frozen-lockfile` → 版本检查 → 运行时测试 → `bun run build:desktop` → **编译后运行时 E2E**（`bun scripts/desktop-runtime-e2e.ts`）→ 生成 `.sha256` → 静默安装/卸载冒烟 → 上传 `surety-desktop-windows-x64` artifact（安装包 + 校验文件，保留 14 天）。
- `release`（仅 tag 触发，`ubuntu-latest`，`contents: write`）：下载 artifact，用 `gh release create`（已存在时 `gh release upload --clobber`）发布到对应 GitHub Release。

工作流不需要自定义 secrets；`GH_TOKEN` 使用内置 `github.token`。这是首版工作流，**尚未在 GitHub runner 上实际运行过**；本地验证情况见下方"验证状态"。

## 编译后运行时 E2E

`scripts/desktop-runtime-e2e.ts` 对构建产出的真实 `surety-runtime` 可执行文件及 `static/` 做黑盒 API 回归（默认路径为 `apps/desktop/src-tauri/target/release/surety-runtime.exe` 与 `.../release/static`，不依赖 Tauri 窗口或 WebView2）：

```powershell
# 使用 release 产物
bun scripts/desktop-runtime-e2e.ts

# 本地使用 `bun run --cwd apps/desktop build:runtime` 产出的侧车与 Vite 静态产物
bun scripts/desktop-runtime-e2e.ts `
  --runtime apps/desktop/src-tauri/binaries/surety-runtime-x86_64-pc-windows-msvc.exe `
  --web-root apps/worker/static
```

脚本在 `os.tmpdir()` 下创建隔离数据目录并验证 10 个步骤：

1. 编译后 runtime 正常输出 ready JSON，`/__local/capability` 返回 `local/desktop/locked`。
2. Demo 种子经 `/__local/start` + `/api/members` 可见（4 位成员）。
3. `/__local/info` 字段与每日自动 SQLite 快照文件有效。
4. `/__local/backup` 返回 zip：manifest、非空且带 `SQLite format 3` 头的 `surety.sqlite`、非空 PNG/PDF 附件。
5. 同源新增成员成功，成员数变为 5。
6. 同一 runtime 上传垃圾 zip 到 `__local/restore` 返回 400 且不退出。
7. 跨站 `Origin` 上传备份返回 403 且不退出。
8. 上传有效备份返回 `{ok:true,restartRequired:true,exitCode:42}`，runtime 以退出码 42 优雅退出。
9. 同 dataDir 重启 runtime 后自动应用恢复：成员恢复为 4、附加成员消失、附件恢复为 2、`backups/pre-restore-*` 存在、`.restore-staging` 已清理、自动快照不重复、手动备份仍在。
10. stdin 发送 `shutdown\n`，runtime 以退出码 0 退出。

任一步失败脚本会杀掉子进程、清理临时目录并以非 0 退出；`--keep` 可保留临时目录排查。脚本**不覆盖** Tauri 窗口、WebView2 UI 文件选择框或签名安装包本身；这些由 CI 的静默安装冒烟及手工/桌面 UI 测试覆盖。

## 静默安装冒烟

```powershell
./scripts/desktop-install-smoke.ps1 `
  -InstallerPath apps\desktop\src-tauri\target\release\bundle\nsis\Surety_2.3.18_x64-setup.exe `
  -ExpectedSha256 <sha256>
```

脚本行为：

- 只允许安装到临时目录（默认 `$env:RUNNER_TEMP\surety-smoke`，否则 `[IO.Path]::GetTempPath()\surety-smoke`）；`-InstallDir` 必须在临时根目录下、绝对路径、不含空白/引号（NSIS 的 `/D=` 必须是最后一个未加引号的参数）。
- 调用安装器 `/S /D=<dir>`；检查 `surety-desktop.exe`、`surety-runtime.exe`、`static\index.html`、`uninstall.exe` 存在。
- 默认用 `<dir>\uninstall.exe /S` 卸载，等待 `surety-desktop.exe` 被移除（最长 30 秒），再清理已验证位于临时根目录内的目录。
- 不传 `/DELETEAPPDATA`，不会删除 `%LOCALAPPDATA%\ai.hexly.surety` 下的用户数据。
- `-KeepInstalled` 可保留安装结果用于排查；支持 `-WhatIf` 预演（脚本内的安装/删除动作通过 `ShouldProcess` 控制）。

CI 在每次桌面工作流构建后自动执行该脚本；本地可按上述命令手动运行（脚本只安装到临时目录，不带 `/DELETEAPPDATA`，不会删除用户数据）。

## 签名、更新与当前限制

以下能力**尚未实现或配置**：

- **Authenticode 代码签名 / 时间戳**：安装包与 `surety-desktop.exe` 当前未签名，Windows SmartScreen 可能提示"未知发布者"。Tauri 2 支持在 `bundle.windows` 配置证书指纹/时间戳 URL，或在打包后使用 `signtool` 等工具签名；需购买/申请代码签名证书并把证书与密码放入 GitHub Actions secrets（例如 `WINDOWS_CERTIFICATE`、`WINDOWS_CERTIFICATE_PASSWORD`），再在打包后签名并重新生成校验文件。当前 workflow 不含此步骤。
- **Tauri Updater 自动更新**：未安装 `tauri-plugin-updater`，`tauri.conf.json` 未配置 `plugins.updater`，也没有更新签名公钥与 `latest.json` 更新端点。上线自动更新前需要：在应用侧接入插件、生成 minisign 密钥对、把公钥写入配置、在发布流程中用私钥（GitHub secret，例如 `TAURI_SIGNING_PRIVATE_KEY` / `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`）签名更新包、托管 `latest.json` 与安装包。当前 Release 仅提供手动下载安装。
- **证书/密钥轮换与公证**：macOS 未构建；macOS 需要 Developer ID 签名与公证，Linux 需要额外 WebKitGTK 依赖与打包目标。
- **卸载数据策略**：NSIS 卸载器支持 `/DELETEAPPDATA` 删除 `%LOCALAPPDATA%\ai.hexly.surety` 与 `%APPDATA%\ai.hexly.surety`；默认不勾选，交互卸载时由用户选择。当前冒烟脚本不验证该分支。
- **CI 环境差异**：本地验证所在环境已有 WebView2、Rust 缓存与网络；GitHub runner 首次构建需下载 Cargo crates、NSIS 及 WebView2 相关工具，耗时可能明显更长（workflow 给了 45 分钟上限）。

## 验证状态

可在本地复现的验证：

- `bun scripts/verify-desktop-version.ts`：版本一致时通过。
- `bun test apps/desktop/__tests__`：运行时、备份/恢复、生命周期单元/集成测试。
- `bun scripts/desktop-runtime-e2e.ts`：对编译后 runtime 的 10 步 API 回归（本地 Windows 已验证通过）。
- YAML 解析 `.github/workflows/desktop-release.yml` 与 PowerShell AST 解析 `scripts/desktop-install-smoke.ps1`。
- `scripts/desktop-install-smoke.ps1` 在安装包与临时目录条件下执行静默安装 → 校验文件 → 卸载；CI 中自动运行。

尚未执行：

- GitHub Actions 实际运行（runner 上的 NSIS/WebView2 下载、构建耗时、tag 发布流程）。
- 签名后的安装包验证（Authenticode 证书尚未配置）。
