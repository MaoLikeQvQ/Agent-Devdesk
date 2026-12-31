# Apple Silicon macOS 桌面更新发行

**旧版必须先手装一次支持更新、且嵌入正确公钥的 DMG。** 退出旧应用，将新 APP 从磁盘映像拖到可写的「应用程序」目录，再启动。不要直接在只读 DMG 里更新。项目、会话和设置仍使用原应用标识及数据目录。更新可延后；确认安装前结束运行中的 Agent、任务和检查。手动点击「下载、安装并重启」即确认本次升级，验签通过且服务空闲后自动安装重启。后台自动下载仍需另行确认。

稳定源固定为 [MaoLikeQvQ/Agent-Devdesk 的 latest.json](https://github.com/MaoLikeQvQ/Agent-Devdesk/releases/latest/download/latest.json)。客户端匿名读取，无需 GitHub 凭据。下面的脚本只构建、校验本地文件，**不会创建仓库、标签或 Release，不会推送、上传、发布或替换已安装的应用**。构建本身仍可能下载依赖。

## 版本和普通构建

在仓库根目录、Apple Silicon macOS、Node.js 24、pnpm workspace、Rust arm64 工具链和 Xcode 工具环境操作。`apps/desktop/src-tauri/tauri.conf.json` 的 `version` 是发行版本，使用无前缀的稳定 `x.y.z`，高于此前稳定版。同步以下版本镜像：

- 根目录、`apps/{desktop,service,web}`、`packages/contracts` 的 `package.json`；
- `apps/desktop/src-tauri/Cargo.toml` 的 `[package]` 及更新后的 `Cargo.lock` 中本应用的条目。

```sh
pnpm check:desktop-version
pnpm test:update-release
pnpm build:desktop --ci
```

普通构建执行版本检查、APP 内置资源检查及首装 DMG 制镜和校验，不需要更新私钥。原有 `--config`、`--bundles`、`--no-bundle` 等自定义参数仍交给 Tauri，不能据此宣称更新资产已就绪。缺少生产公钥的普通构建不作为可更新发行版。

## 更新器与本地验收

桌面壳使用 [tauri-plugin-updater 2.14.1](https://crates.io/crates/tauri-plugin-updater/2.14.1)（Apache-2.0 OR MIT，未修改），只给本地 `main` 窗口授权五个应用命令，不授予原始插件权限。用 [reqwest](https://crates.io/crates/reqwest) 0.13、[semver](https://crates.io/crates/semver) 1 区分 GitHub 响应与版本，用 [minisign-verify](https://crates.io/crates/minisign-verify) 0.3（MIT）、[base64](https://crates.io/crates/base64) 0.23、[tar](https://crates.io/crates/tar) 0.4、[flate2](https://crates.io/crates/flate2) 1、[plist](https://crates.io/crates/plist) 1 复核内存中同一份字节，[Tokio](https://crates.io/crates/tokio) 1（MIT）调度。以上均为未修改的 crates.io 发行包，除标明 MIT 外为 MIT 或 Apache-2.0；具体版本和校验和见 `apps/desktop/src-tauri/Cargo.lock`。

`node scripts/check-desktop-updates.mjs` 在独立 `target/update-ci` 下构建，并运行 `scripts/smoke-desktop-updates.mjs`。需要可打开窗口的 macOS 会话和足够空间。测试构建只在 `update-fixture` 特性下使用一次性公钥、回环 HTTP 及临时路径，非指定副本拒绝启动。脚本使用临时目录中的空项目、临时本机终端和设置页确认流程，检查坏包、延后、重复检查、忙碌保护及实际升级退出。请勿分发此构建。正式应用不包含测试自动操作、测试地址或测试公钥。

## 维护者密钥

1. 使用受控、可信的构建机及审查过的源码。首次由维护者在仓库和云同步目录之外的受保护目录中，用本仓库锁定的 Tauri CLI `signer generate --write-keys` 生成一次带口令的密钥对（可先运行 `pnpm --filter @agent-devdesk/desktop tauri signer generate --help`）。保护终端，不录屏、不采集输出；不使用 `--ci` 生成生产密钥。私钥只允许本人读写，离线备份私钥及口令。不要为每个版本重新生成。
2. 通过密钥管理工具向发行进程注入 `TAURI_SIGNING_PRIVATE_KEY_PATH`（仓库外普通文件的绝对路径，权限 `0600`）及 `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`（口令）。不用内联私钥 `TAURI_SIGNING_PRIVATE_KEY`。禁止把私钥、口令或发布凭据写入源码、命令参数、历史、日志、`.env`、说明文件、构建资源或客户端；关闭 shell 跟踪，不传 GitHub 令牌。构建子进程使用环境白名单，只有签名子进程需要更新私钥路径和口令，其输出不转发。
3. `DEVDESK_UPDATE_PUBLIC_KEY` 设为经独立渠道核对的 Tauri `.pub` **文件中的完整 Base64 文本**，不是路径、二次编码或内部某一行。生产构建用 `option_env!` 编入公钥。核对与当前已部署客户端的信任根相同；仅验证新包自洽不能证明该密钥就是生产密钥。测试环境使用一次性密钥和独立输出目录，不得分发测试公钥、测试源或 `update-fixture` 构建。
4. 丢失私钥时不能再为已装客户端签发受信更新，另行安排可信 DMG 手装迁移；怀疑泄露立即暂停发布并启动安全处置。Updater 签名不替代 Apple 代码签名、公证、Gatekeeper 或 DMG 的独立审核。

## 准备和复核本地发行目录

示例中的 `v0.1.0` 换成 `v` 加实际桌面版本。另备非空 UTF-8 纯文本说明（最多 32 KiB），人工复核无敏感信息。构建期间不要同时修改版本或复用同一输出目录。若设置 `CARGO_TARGET_DIR`，使用独立绝对路径。

```sh
pnpm prepare:update-release v0.1.0 /absolute/path/to/release-notes.txt
```

此命令重新运行标准 `build:desktop --ci` 流程，使用同一最终 APP 制作更新包。签名调用已有 [Tauri CLI](https://github.com/tauri-apps/tauri/tree/dev/crates/tauri-cli) `@tauri-apps/cli` 2.13.0（Apache-2.0 OR MIT，未修改），通过 `--app-version` 绑定版本。脚本在临时目录物化 runtime 内安全的相对链接，禁用 AppleDouble，归档只含一个顶层 `Agent-Devdesk.app`。不改写原 APP。通过校验后才将四项资产移入 `apps/desktop/src-tauri/target/release/bundle/updater/v<版本>/`（或 `$CARGO_TARGET_DIR/release/bundle/updater/v<版本>/`）：

- `Agent-Devdesk_<版本>_aarch64.dmg`：首装；
- `Agent-Devdesk_<版本>_aarch64.app.tar.gz`：完整更新包；
- 同名追加 `.sig`：Tauri minisign 签名；
- `latest.json`：`version`、`notes`、UTC `pub_date`、`platforms.darwin-aarch64`。`url` 为本仓库 `/releases/download/v<版本>/<包名>` 的 HTTPS 地址，`signature` 是 `.sig` 内容而不是链接。

已有同版本目录时不覆盖。撤销本次签名密钥注入，保留独立核对的公钥，再做只读复核：

```sh
pnpm verify:update-release v0.1.0
# 或核对独立复制的四项资产（目录内不要混入 .DS_Store 等其他文件）
pnpm verify:update-release v0.1.0 /absolute/path/to/assets
```

校验不需私钥、不启动 APP。脚本比对标签、版本、文件集合、固定地址、平台、清单与 `.sig` 一致性；用 Node 内置密码库独立验证更新包和受信注释，再检查归档、包内标识与版本、架构、运行时和嵌入公钥，并用 `hdiutil verify` 核对 DMG 完整性。**更新包签名不覆盖 DMG 或更新说明**，应另核对首装包的应用版本、签名、公证和说明。任一步失败都不能发布；先排查配置、密钥、权限和剩余空间，重新从受审版本构建，不要手改清单绕过检查。

## 发布前与恢复

- 执行类型、测试、Rust 锁定检查，另用临时数据目录、独立可写 APP 副本和一次性测试签名完成两个版本间的升级。记录低版与高版、路径、服务 PID、重连、项目/会话/设置保留、失败或忙碌时未替换以及退出无残留。勿用日常安装或真实数据。`test:update-release` 的小型签名样本不代替真实升级。
- **将来获得发布授权后**，维护者才在当前公开仓库核对目标提交和 `v<版本>` 草稿，将上述四个文件作为同一个稳定 Release 的资产，逐项核对名称、大小、字节及说明。不要上传源码目录、密钥、APP 工作副本或测试产物。确认非预发布、四项齐全、可作为 Latest，再由维护者决定发布。发布后另以匿名客户端核对稳定地址和真实下载；本地通过不代表线上已验证。本次不推送、不上传、不发布。
- 验签或下载失败时保留原 APP，检查来源和网络后重试；状态未知、仍忙或停服失败时暂缓，确认无进行中的工作后再试。替换或重启失败先确认原进程和受管服务已退出，避免并行启动；保留可恢复的旧 APP 及用户数据备份，从已核实的副本或可信 DMG 恢复，不删除数据目录、不手改版本降级。线上资产有误时暂停分发，修复后发布更高稳定版本，不复用旧标签换包。
