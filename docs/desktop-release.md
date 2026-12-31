# 桌面版发布与构建

Future Desktop 使用 Tauri 2 外壳 + Bun 编译的 `future-runtime` sidecar，当前目标只有 Windows x64（NSIS，用户级安装）。

> 改名说明：产品与安装包已由 Surety 改为 Future（3.0.0）。GitHub 仓库 slug 仍为 `wuwuzhazha/surety`（fork）与 `nocoo/surety`（上游），更新端点、签名公钥、Secrets 名与 release 资产名 `latest.json` 均未改变，因此已有安装仍可从同一 Release 检查更新。旧版 Surety 的数据与备份兼容策略见 [apps/desktop/README.md](../apps/desktop/README.md#数据)。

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
2. `apps/desktop/scripts/build-runtime.ts`：`bun build --compile` → `apps/desktop/src-tauri/binaries/future-runtime-x86_64-pc-windows-msvc.exe`
3. `tauri build` → `apps/desktop/src-tauri/target/release/future-desktop.exe`、`future-runtime.exe`、`static/`、`bundle/nsis/Future_<version>_x64-setup.exe`

调试构建（不生成安装包）：

```powershell
bun run build:desktop -- --debug --no-bundle
apps\desktop\src-tauri\target\debug\future-desktop.exe
```

## 版本号

发布前必须同步以下位置（保持一致）：

1. 根 `package.json` 的 `version`
2. `apps/desktop/package.json` 的 `version`
3. `apps/desktop/src-tauri/tauri.conf.json` 的 `version`
4. `apps/desktop/src-tauri/Cargo.toml` 的 `[package].version`
5. `apps/desktop/src-tauri/Cargo.lock` 中 `name = "future-desktop"` 的 `version`（构建后由 Cargo 更新）

`bun scripts/verify-desktop-version.ts` 会检查前四项（存在 `Cargo.lock` 时一并检查第五项），不一致时以非 0 退出并列出差异。可用 `--root <dir>` 指向另一份仓库副本。

发布前可用脚本一次同步以上位置，再提交并由校验脚本复核：

```powershell
bun scripts/bump-desktop-version.ts 3.0.1
bun scripts/verify-desktop-version.ts
```

Tauri `productName` 为 `Future`，安装包文件名因此为 `Future_<version>_x64-setup.exe`；发布 tag 使用 `desktop-v<version>`，工作流会校验 tag 与 `package.json` 版本一致。

## GitHub Actions

`.github/workflows/desktop-release.yml`：

- 触发：`push` 到 `main` 或 `feat/desktop*`、相关路径的 `pull_request`、手动 `workflow_dispatch`、以及推送 `desktop-v*` tag。
- `build`（`windows-latest`）：安装 Node 22 / Bun 1.5.0 / Rust MSVC → `bun install --frozen-lockfile` → 版本检查 → 运行时测试 → 准备 updater 签名密钥 → `bun run build:desktop` → **编译后运行时 E2E**（`bun scripts/desktop-runtime-e2e.ts`）→ 生成 `.sha256`（tag 事件还会生成 `latest.json`）→ 静默安装/卸载冒烟 → 上传 `future-desktop-windows-x64` artifact（安装包 + 校验文件，tag 时含 `latest.json`，保留 14 天）。
- `release`（仅 tag 触发，`ubuntu-latest`，`contents: write`）：下载 artifact，用 `gh release create`（已存在时 `gh release upload --clobber`）发布安装包、`.sha256` 与 `latest.json` 到对应 GitHub Release。

### 工作流 secrets 与 updater 签名策略

- 普通分支 / PR 构建（非 `desktop-v*` tag）：若仓库未配置 `TAURI_SIGNING_PRIVATE_KEY`，`Prepare updater signing key` 步骤会用 `tauri signer generate` 生成一次性临时密钥并写入 `RUNNER_TEMP`，仅用于让启用了 `createUpdaterArtifacts` 的 `tauri build` 成功产出；该模式**不会生成或上传 `latest.json`**，临时签名不会被发布。
- Release tag 构建（`desktop-v*`）：必须具备仓库 secret `TAURI_SIGNING_PRIVATE_KEY`（私钥文件内容；若密钥设置了密码还需 `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`），缺失时工作流明确失败。构建后用正式私钥产生的 `.sig` 生成 `latest.json`，随安装包发布到 GitHub Release。
- tag 构建 / 发布还需要 `contents: write` 权限（release job 已声明）与仓库 Actions 启用；`GH_TOKEN` 使用内置 `github.token`。若单个 tag 触发重复构建，`gh release upload --clobber` 覆盖同名资产。
- **非 tag 分支构建与 tag 正式签名/Release 发布均已在 GitHub runner 实跑通过**：非 tag 分支 run `52241277166`（2026-12-28，`feat/desktop-integration`，commit `abe9a68`）完成一次性临时 key、构建、NSIS 打包、runtime E2E、静默安装冒烟与 artifact 上传；tag 发布已覆盖 `desktop-v2.3.19`–`desktop-v2.3.21`（Surety）与 `desktop-v3.0.0`（Future，run `52878187565`，使用仓库正式 `TAURI_SIGNING_PRIVATE_KEY`，产出 `Future_3.0.0_x64-setup.exe`、`.sha256`、`latest.json` 并发布为 Latest Release）。

## 编译后运行时 E2E

`scripts/desktop-runtime-e2e.ts` 对构建产出的真实 `future-runtime` 可执行文件及 `static/` 做黑盒 API 回归（默认路径为 `apps/desktop/src-tauri/target/release/future-runtime.exe` 与 `.../release/static`，不依赖 Tauri 窗口或 WebView2）：

```powershell
# 使用 release 产物
bun scripts/desktop-runtime-e2e.ts

# 本地使用 `bun run --cwd apps/desktop build:runtime` 产出的侧车与 Vite 静态产物
bun scripts/desktop-runtime-e2e.ts `
  --runtime apps/desktop/src-tauri/binaries/future-runtime-x86_64-pc-windows-msvc.exe `
  --web-root apps/worker/static
```

脚本在 `os.tmpdir()` 下创建隔离数据目录并验证 10 个步骤：

1. 编译后 runtime 正常输出 ready JSON，`/__local/capability` 返回 `local/desktop/locked`。
2. Demo 种子经 `/__local/start` + `/api/members` 可见（4 位成员）。
3. `/__local/info` 字段与每日自动 SQLite 快照文件有效。
4. `/__local/backup` 返回 zip：manifest、非空且带 `SQLite format 3` 头的 `future.sqlite`、非空 PNG/PDF 附件。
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
  -InstallerPath apps\desktop\src-tauri\target\release\bundle\nsis\Future_3.0.0_x64-setup.exe `
  -ExpectedSha256 <sha256>
```

脚本行为：

- 只允许安装到临时目录（默认 `$env:RUNNER_TEMP\future-smoke`，否则 `[IO.Path]::GetTempPath()\future-smoke`）；`-InstallDir` 必须在临时根目录下、绝对路径、不含空白/引号（NSIS 的 `/D=` 必须是最后一个未加引号的参数）。
- 调用安装器 `/S /D=<dir>`；检查 `future-desktop.exe`、`future-runtime.exe`、`static\index.html`、`uninstall.exe` 存在。
- 默认用 `<dir>\uninstall.exe /S` 卸载，等待 `future-desktop.exe` 被移除（最长 30 秒），再清理已验证位于临时根目录内的目录。
- 不传 `/DELETEAPPDATA`，不会删除 `%LOCALAPPDATA%\ai.hexly.future` 下的用户数据。
- `-KeepInstalled` 可保留安装结果用于排查；支持 `-WhatIf` 预演（脚本内的安装/删除动作通过 `ShouldProcess` 控制）。

CI 在每次桌面工作流构建后自动执行该脚本；本地可按上述命令手动运行（脚本只安装到临时目录，不带 `/DELETEAPPDATA`，不会删除用户数据）。

## 自动更新发布流程

应用侧（`apps/desktop/src-tauri`）已接入 Tauri v2 updater：`bundle.createUpdaterArtifacts = true`，`plugins.updater.pubkey` 为更新签名公钥，`endpoints` 指向 `https://github.com/wuwuzhazha/surety/releases/latest/download/latest.json`，托盘“检查更新…”会检查并在确认后下载安装、重启。发布新版本需要：

1. 用 `bun scripts/bump-desktop-version.ts <new-version>` 同步版本号并提交；打 tag `desktop-v<new-version>` 推送。
2. 在 GitHub 仓库 Settings → Secrets and variables → Actions 配置：
   - `TAURI_SIGNING_PRIVATE_KEY`：updater 私钥文件**内容**（不是路径）。
   - `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`：生成密钥时设置的密码；无密码密钥可不配置或设为空。
   ```powershell
   gh secret set TAURI_SIGNING_PRIVATE_KEY --repo wuwuzhazha/surety < path\to\future-updater.key
   # 只有密钥设置了密码时才需要：
   gh secret set TAURI_SIGNING_PRIVATE_KEY_PASSWORD --repo wuwuzhazha/surety
   ```
3. 推送 tag 触发 `Desktop` 工作流。若需要为改名前的旧安装包（`Surety_<v>_x64-setup.exe`）生成清单，可给 `generate-update-manifest.ts` 传 `--legacy-installer`；默认只接受 `Future_<v>_x64-setup.exe`。build job 启用 `createUpdaterArtifacts` 后产出安装包及对应的 `.exe.sig`；`Package installer and checksum` 步骤调用 `bun scripts/generate-update-manifest.ts --version <v> --installer <exe> --signature <exe>.sig --out .../latest.json` 生成更新清单（结构：`version` / `notes` / `pub_date` / `platforms["windows-x86_64"].{signature,url}`，URL 指向该 tag 的 GitHub Release 安装包）。release job 将 `Future_<v>_x64-setup.exe`、`.sha256` 与 `latest.json` 发布；`latest.json` 的资产名必须正好是 `latest.json`，与 `releases/latest/download/latest.json` 端点对应。
4. 私钥用于给更新包签名，**丢失或泄露都必须视为严重事件**：丢失后老客户端无法验证新更新（需要让用户手动重装/轮换公钥版本）；泄露可能被伪造更新。请离线备份私钥并把密码单独保存；不要把私钥提交到仓库或写进日志。公钥在 `apps/desktop/src-tauri/tauri.conf.json` 的 `plugins.updater.pubkey`，不要与私钥混淆。

本地调试更新检查：应用支持环境变量 `FUTURE_UPDATE_ENDPOINT` 覆盖更新端点。可用 `bun` 临时 HTTP 服务托管 `latest.json`，将 `FUTURE_UPDATE_ENDPOINT=http://127.0.0.1:<port>/latest.json` 后启动桌面程序，再从托盘点击“检查更新…”。`latest.json` 里的 `signature` 必须来自同一把私钥且与 `url` 指向的安装包版本绑定；仅验证“已是最新版本/检查失败”分支时可返回当前版本或错误响应。真实下载安装需要一个版本号更高且用正式私钥签名的新安装包，尚未完成端到端验证。

## 签名与当前限制

以下能力**尚未实现或配置**：

- **Authenticode 代码签名（已接入，未配置证书）**：workflow 支持通过仓库 secrets `WINDOWS_CERTIFICATE`（PFX 文件内容的 Base64）与 `WINDOWS_CERTIFICATE_PASSWORD` 启用签名：`Prepare Authenticode signing (optional)` 把证书写到 `RUNNER_TEMP`，生成只含 `bundle.windows.signCommand` 的临时 `--config` 传给 `bun run build:desktop`，由 `scripts/sign-windows.ps1` 调用 `signtool`（SHA-256 + DigiCert 时间戳）在打包阶段签名 `future-desktop.exe` 与 NSIS 安装包（因此 updater `.sig` 与 `.sha256` 覆盖的是已签名产物）；`Verify Authenticode signatures` 步骤要求 `Get-AuthenticodeSignature` 为 `Valid`。**当前仓库未配置该证书**，已发布的 3.0.0 安装包仍是未签名的，SmartScreen 可能提示"未知发布者"。要到这一步需要购买/申请可公开信任的 OV/EV 代码签名证书（自签名证书不能消除 SmartScreen，仅可在本地验证机制）。
- **Authenticode 签名机制本地验证（自签名证书）**：`scripts/sign-windows.ps1` 已用临时自签名证书对 3.0.0 安装包与 `future-desktop.exe` 副本成功签名（`SignatureType=Authenticode`；因根不受信任 `Status=UnknownError`，符合预期），临时证书已从证书存储删除。配置真实证书后仍需在 CI 跑一次 tag 构建并核对 `Status=Valid`。
- **证书/密钥轮换与公证**：macOS 未构建；macOS 需要 Developer ID 签名与公证，Linux 需要额外 WebKitGTK 依赖与打包目标。
- **卸载数据策略**：NSIS 卸载器支持 `/DELETEAPPDATA` 删除 `%LOCALAPPDATA%\ai.hexly.future` 与 `%APPDATA%\ai.hexly.future`；默认不勾选，交互卸载时由用户选择。当前冒烟脚本不验证该分支。
- **CI 环境差异**：本地验证所在环境已有 WebView2、Rust 缓存与网络；GitHub runner 首次构建需下载 Cargo crates、NSIS 及 WebView2 相关工具，耗时可能明显更长（workflow 给了 45 分钟上限）。

## 验证状态

可在本地复现的验证：

- `bun scripts/verify-desktop-version.ts`：版本一致时通过。
- `bun test apps/desktop/__tests__`：运行时、备份/恢复、生命周期单元/集成测试。
- `bun scripts/desktop-runtime-e2e.ts`：对编译后 runtime 的 10 步 API 回归（本地 Windows 已验证通过）。
- `bun scripts/generate-update-manifest.ts`：本地用临时安装包文件名/签名文件验证生成 `latest.json`；版本不一致、占位签名等失败样例返回非 0。
- YAML 解析 `.github/workflows/desktop-release.yml` 与 PowerShell AST 解析 `scripts/desktop-install-smoke.ps1`。
- `scripts/desktop-install-smoke.ps1` 在安装包与临时目录条件下执行静默安装 → 校验文件 → 卸载；CI 中自动运行。
- `scripts/sign-windows.ps1` + 自签名证书：对安装包与 `future-desktop.exe` 副本执行 `signtool` 签名并校验 `SignatureType=Authenticode`（根不受信任时 `Status=UnknownError` 属预期）。

已在本地实际验证：

- 应用内 updater 完整链路（2026-12-31）：安装 `Surety 2.3.21`（desktop-v2.3.21 Release）→ 托盘"检查更新…" → 从 GitHub Release `latest.json` 发现 `v3.0.0` → 确认后下载并安装 `Future_3.0.0_x64-setup.exe` → 自动启动 `future-desktop.exe`（`ProductVersion 3.0.0`，日志 `[future-runtime] Ready ... (version 3.0.0)`）。旧 `Surety 2.3.21` 与当前版本使用同一 updater 公钥与更新端点。

尚未执行：

- 配置受信任的 Authenticode 证书后，在 CI 重新构建/发布并验证签名安装包（`Get-AuthenticodeSignature` 为 `Valid`），再复跑静默安装冒烟与 SHA-256 核对。
