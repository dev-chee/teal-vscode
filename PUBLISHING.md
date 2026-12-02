# 发布到 Visual Studio Marketplace

插件发布由 GitLab 的 `release`（或 `release/*`）分支推送触发。流水线使用 Windows x64、Ubuntu x64（WSL）和 macOS x64 三个 Runner，为全部九个桌面目标生成内置 Teal 工具链的 VSIX。全部验证和打包成功后才自动打标签并上架；不需要手动创建版本标签。

## 版本与发布顺序

1. 推送新的 release 分支提交，父流水线先执行类型检查、Lint 和单元测试。
2. `release` trigger 取得 `vscode-release` 锁，等待整个子流水线结束。锁覆盖版本分配、Teal 构建选择、九平台打包、打 tag 和上架，避免并发分配同一版本。最终 job 另持有 `marketplace-publish` 锁，使直接重试子 job 时也保持上架串行；两个锁名称不同，避免父子互相等待。
3. 根据该分支最近的稳定 `vX.Y.Z` 标签递增 patch，候选版本至少为 `package.json.version`。首次没有历史标签时使用此下限。候选版本还必须高于全仓稳定标签，例如 `v1.2.3` 所在分支遇到全局 `v2.0.0` 时至少分配 `v2.0.1`。
4. 准备阶段解析 Teal 发布标签记录的 GitLab pipeline，或在未配置标签时选择指定分支最新成功的 pipeline。全部九个目标制品须属于该次 pipeline 和同一源码 SHA。版本和来源写入 `target/release.json`。单独重试准备 job 时，按最早成功的 `prepare_release` job ID 恢复此文件；原制品过期或丢失时失败。
5. 各平台 job 按固定 job ID 下载 Teal 的分发归档，校验并嵌入 VSIX。打包时使用 `--release-plan-file target/release.json`，先核对工具链身份，再将完整准备计划的规范化 SHA-256 指纹写入包内清单。版本只写入 CI 检出副本的 `package.json`，不额外提交版本变更。
6. 九个目标全部成功后，`publish_marketplace` 读取九个 VSIX 内的插件版本、计划指纹和工具链来源，全部与当前计划一致后才创建标注标签；创建新标签时再次检查全局版本上限。随后调用 `node scripts/publish.mjs`，调用 Marketplace 前再次验证全部包。标签标注记录插件版本、SHA、构建 pipeline 和 Teal 构建快照；已有标签必须匹配完整计划，不能只凭相同文件名或源码 SHA 放行。

例如上次为 `v0.1.7`，下一次新提交首次构建成功后生成 `v0.1.8`。失败的构建不打 tag；同一成功提交再次运行时复用原 tag 和原 Teal 快照，不再次递增，也不重新选择最新工具链。旧的排队提交若已有后继提交成功打标，会被拒绝，避免把旧源码作为更高版本上架。tag 推送本身不会触发流水线。

显式升版时更新源代码中的 `package.json.version` 和变更日志。日常 patch 由 CI 递增，发布 VSIX 的实际版本以 `target/release.json` 和自动 tag 为准。

## Teal 构建来源

新版 `manifest.json` 使用 `formatVersion: 2`，按平台校验语言、Hosted、Agent 和服务进程的完整文件集合、
摘要和执行位。扩展通过公开的 `teal lsp` 和 `teal dap` 启动协议服务。

当前发布配置锁定上游 `toolchain-v0.4.1`。发布下一版工具链时，在 `.gitlab/release.yml` 更新 `TEAL_SOURCE_TAG`。未配置标签时，从 `TEAL_SOURCE_REF` 选择最新成功的构建。

切换到包含桌面入口的 Teal 归档前，扩展的下载器与 VSIX 打包器应一起通过新布局验收。macOS 只接受登记的
`Teal.app` 文件及与根目录一致的运行资源，Linux 和 Alpine 只接受完整的 `desktop/` 启动资源。旧布局仍可
用于已固定的上游版本。扩展启动 LSP 和 DAP 时继续调用归档根目录的工具链。

| 变量 | 默认值 | 用途 |
| --- | --- | --- |
| `TEAL_SOURCE_PROJECT` | `public-platform/teal-ai/teal` | Teal GitLab 项目完整路径 |
| `TEAL_SOURCE_TAG` | `toolchain-v0.4.1` | 上游 GitLab 的标注发布标签，固定流水线、源码提交和九个 job ID |
| `TEAL_SOURCE_REF` | `release` | 未设置发布标签时，选择此分支的最新成功构建 |

插件直接消费 Teal CI 的交叉构建结果。每个目标来自该次 pipeline 的 `build_release_*` job，文件为 `target/dist/teal-<源码包版本>-<Rust目标>.zip` 或 `.tar.gz`。缺少任何目标时失败。

“最新”只在新版本准备阶段解析一次。后续各 job、准备 job 的重试和已成功版本的重试都按固定 pipeline/job ID 取包，防止构建途中来源变化。新建子流水线且该提交尚未打标时可以选择新的快照，但只能使用该子流水线的整套目标包。下载使用经过认证的 GitLab API 和 HTTPS，记录归档 SHA-256，并逐项验证包内 `manifest.json` 的文件集合、大小和 SHA-256；拒绝链接、越界路径和清单外实现源码。VSIX 包含 `teal`、`toolchain.json`、`runtime/` 及来源元数据，不包含 Rust 宿主实现源码。

包内身份记录 GitLab 项目、pipeline、job、源码 SHA 和归档摘要；不会把尚未公开的 CI 构建伪装成 GitHub 正式 Release。现有自动更新器仍从公开 GitHub Releases 更新；当 PATH 和托管工具链不可用时，默认 `latest` 设置可使用已校验的包内工具链。显式固定某个 GitHub Release 时，不会回退到其他 GitLab 构建。

新版 Teal 源流水线永久保留平台发行包。旧流水线和插件流水线遵循各自的制品保留期。固定来源过期或删除后，重建会失败。部分上架失败时应优先重试原流水线的发布 job。

打标后，发布 job 为同一 GitLab 标签创建 Release，并附上原发布子流水线的九个 VSIX 下载链接。
这些链接随打包制品到期。重试时校验现有 Release 的提交和链接，保留已发布的正文。

## 三个 Runner

| 默认标签 | 宿主 | 打包目标 | 实际运行验证 |
| --- | --- | --- | --- |
| `windows` | Windows x64 | `win32-x64`、`win32-arm64` | Windows x64 协议与 VS Code 宿主测试 |
| `linux` | Ubuntu x64 / WSL | `linux-x64`、`linux-arm64`、`linux-armhf`、`alpine-x64`、`alpine-arm64` | GNU/Linux x64 协议与 VS Code 宿主测试 |
| `macos` | macOS x64 | `darwin-x64`、`darwin-arm64` | macOS x64 协议与 VS Code 宿主测试 |

标签可用 `TEAL_RUNNER_TAG_WINDOWS`、`TEAL_RUNNER_TAG_LINUX`、`TEAL_RUNNER_TAG_MACOS` 覆盖。Runner 需预装 Git 与支持 ZIP/tar.gz 的 `tar`。Unix 使用 Bash，优先使用 PATH 或 Homebrew 标准路径中的 Node.js 22 及以上版本和 npm；缺少时自动下载 Node.js 22.23.4 到 `target/ci/node/`，校验官方 SHA-256 后使用，需要 `curl` 及 `sha256sum`（Linux）或 `shasum`（macOS）。Unix job 将 pnpm 11.25.0 安装到 `target/ci/npm/`，无需全局目录写权限。Windows 使用 PowerShell，仍需预装 Node.js 22 x64 和 npm，job 自行安装 pnpm。Ubuntu/WSL 需预装 Xvfb 及 VS Code/Electron 依赖，macOS/Windows 需支持 VS Code 宿主测试。

VS Code 宿主下载使用 120 秒空闲超时。设置 `VSCODE_EXECUTABLE_PATH` 时直接使用指定的本机宿主。
Linux 的宿主下载若在重试后遗留解压管道，启动器会在宿主验证成功及日志写完后结束。

ARM64、ARMhf 与 Alpine 目标在插件流水线中只做制品和完整性验证、打包；其交叉编译由 Teal 仓库负责。不要求 ARM Runner、Docker 或 QEMU；这些目标未在此流程执行原生宿主或模拟器测试，不能把打包成功视为运行验收通过。

## 一次性配置

在 GitLab 项目的 **Settings -> CI/CD -> Variables** 配置以下变量，均开启 Masked（支持时可选 Masked and hidden）、Protected，关闭变量展开：

| 变量 | 权限与可用范围 |
| --- | --- |
| `TEAL_GITLAB_READ_TOKEN` | 可读取 Teal 项目的 pipeline、jobs、源码版本和制品，以及插件项目自身 pipeline/jobs 和准备制品的 `read_api` token；Environment scope 为 `*`，准备与打包 jobs 需要使用 |
| `GITLAB_RELEASE_TOKEN` | 可在插件项目创建受保护标签和 GitLab Release 的 `api` token；Environment scope 为 `marketplace`，只在最终 job 使用 |
| `VSCE_PAT` | Visual Studio Marketplace Publisher `dev-chee` 的发布凭据，`Marketplace -> Manage` 权限；Environment scope 为 `marketplace` |

`CI_JOB_TOKEN` 的默认 API 权限不足以枚举另一项目的 pipeline/jobs，此流程使用显式读取 token，详见 [GitLab job token 权限](https://docs.gitlab.com/ci/jobs/ci_job_token/)。创建标签使用 [Tags API](https://docs.gitlab.com/api/tags/)，不会把写入 token 放入 Git remote 或命令行。

保护 `release` 分支（以及使用到的 `release/*` 分支）和 `v*` 标签，授予发布账号及打标 token 对应账号创建标签的权限，并允许三个 Runner 执行受保护分支流水线。Protected 变量只有在受保护 ref 上可用。GitHub Secret 不会自动迁移。

## 触发与重试

本仓库 `funplus` 指向 GitLab，`origin` 指向 GitHub。先提交本次发布所需的代码和 CI 配置，然后推送：

```powershell
# HEAD 是准备发布的提交；也可在 release 分支直接 git push funplus release。
git push funplus HEAD:refs/heads/release
```

如果需要覆盖本次固定的上游标签，可在项目变量中设置 `TEAL_SOURCE_TAG`，或在允许传入流水线变量时使用：

```powershell
git push funplus HEAD:refs/heads/release -o ci.variable="TEAL_SOURCE_TAG=toolchain-v0.4.1"
```

不要手动推送 `v*` 标签来启动发布。网页新建 release 流水线不触发发布；失败后重试原父/子流水线对应 jobs。重试准备 job 不会重新分配版本或来源；同一次子流水线的旧目标包因此仍匹配同一指纹。升级到本门禁后，缺少包内计划指纹的旧 VSIX 必须重新打包。若标签已创建但 Marketplace 只完成部分目标，重试发布器会跳过已发布目标，继续剩余目标，保留相同版本与工具链来源。

目标集合为 `win32-x64`、`win32-arm64`、`linux-x64`、`linux-arm64`、`linux-armhf`、`alpine-x64`、`alpine-arm64`、`darwin-x64`、`darwin-arm64`。当前不发布 `web`，因为扩展执行依赖 Node.js 工作区宿主、子进程和 DAP。
