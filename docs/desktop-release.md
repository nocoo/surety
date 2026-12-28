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
- `build`（`windows-latest`）：安装 Node 22 / Bun 1.5.0 / Rust MSVC → `bun install --frozen-lockfile` → 版本检查 → 运行时测试 → `bun run build:desktop` → 生成 `.sha256` → 静默安装/卸载冒烟 → 上传 `surety-desktop-windows-x64` artifact（安装包 + 校验文件，保留 14 天）。
- `release`（仅 tag 触发，`ubuntu-latest`，`contents: write`）：下载 artifact，用 `gh release create`（已存在时 `gh release upload --clobber`）发布到对应 GitHub Release。

工作流不需要自定义 secrets；`GH_TOKEN` 使用内置 `github.token`。这是首版工作流，**尚未在 GitHub runner 上实际运行过**；本地验证情况见下方"验证状态"。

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

本机未实际执行该脚本（避免改动共享桌面环境）；已做 PowerShell AST 语法解析。CI 首次运行是它的第一次真实执行。

## 签名、更新与当前限制

以下能力**尚未实现或配置**：

- **Authenticode 代码签名 / 时间戳**：安装包与 `surety-desktop.exe` 当前未签名，Windows SmartScreen 可能提示"未知发布者"。Tauri 2 支持在 `bundle.windows` 配置证书指纹/时间戳 URL，或在打包后使用 `signtool` 等工具签名；需购买/申请代码签名证书并把证书与密码放入 GitHub Actions secrets（例如 `WINDOWS_CERTIFICATE`、`WINDOWS_CERTIFICATE_PASSWORD`），再在打包后签名并重新生成校验文件。当前 workflow 不含此步骤。
- **Tauri Updater 自动更新**：未安装 `tauri-plugin-updater`，`tauri.conf.json` 未配置 `plugins.updater`，也没有更新签名公钥与 `latest.json` 更新端点。上线自动更新前需要：在应用侧接入插件、生成 minisign 密钥对、把公钥写入配置、在发布流程中用私钥（GitHub secret，例如 `TAURI_SIGNING_PRIVATE_KEY` / `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`）签名更新包、托管 `latest.json` 与安装包。当前 Release 仅提供手动下载安装。
- **证书/密钥轮换与公证**：macOS 未构建；macOS 需要 Developer ID 签名与公证，Linux 需要额外 WebKitGTK 依赖与打包目标。
- **卸载数据策略**：NSIS 卸载器支持 `/DELETEAPPDATA` 删除 `%LOCALAPPDATA%\ai.hexly.surety` 与 `%APPDATA%\ai.hexly.surety`；默认不勾选，交互卸载时由用户选择。当前冒烟脚本不验证该分支。
- **CI 环境差异**：本地验证所在环境已有 WebView2、Rust 缓存与网络；GitHub runner 首次构建需下载 Cargo crates、NSIS 及 WebView2 相关工具，耗时可能明显更长（workflow 给了 45 分钟上限）。

## 验证状态

本分支（`feat/desktop-p2-release`）已执行：

- `bun scripts/verify-desktop-version.ts`：通过（全部 2.3.18）。
- PowerShell AST 语法解析 `scripts/desktop-install-smoke.ps1`：通过（见提交说明/交付报告）。
- `scripts/desktop-install-smoke.ps1 -WhatIf`：以现有安装包路径演练通过，仅打印计划，未安装。
- YAML 解析 `.github/workflows/desktop-release.yml`：通过（见交付报告）。

未执行：

- GitHub Actions 实际运行（含 runner 上的 NSIS 下载、静默安装/卸载）。
- 安装包本身的安装过程（留待 CI 冒烟或人工在测试机验证）。
