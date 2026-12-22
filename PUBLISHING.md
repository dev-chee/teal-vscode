# 发布到 Visual Studio Marketplace

## CNB 发布

新发布使用 [CNB 插件仓库](https://cnb.cool/teal-si/teal-vscode)。在同一版本迁移期间不要同时从 GitLab 上架同一个 Marketplace 扩展。GitLab 九目标流程留作历史兼容，不参与 CNB 新发行。

1. 在 `package.json` 明确指定尚未上架的稳定插件版本，更新 `CHANGELOG.md`；插件版本和 Teal 版本分别管理。
2. 打包从 `teal-si/teal-lang` 自动读取 CNB **Latest Release**，无需在插件源码里维护工具链版本。
   一次打包核验标签来源、工具链包和手册附件后冻结同一个快照；来源不完整就失败。正式 0.7.0 的兼容合同见下文。
   最终上架只回读本次打包记录的确切标签，即使打包期间上游又发了新版，也不会混入其他工具链。
3. 推送经审核的提交到 CNB `main`。普通推送和标签不触发发布。只需制品时使用
   **「验收并打包 Teal VS Code 扩展」**；需要上架时明确选择 **「发布 Teal VS Code 扩展」**。
   两个按钮均只出现在 `main`，需要写权限与 `master` 角色。在 API 上用
   `POST https://api.cnb.cool/teal-si/teal-vscode/-/build/start`，仅传
   `{"branch":"main","event":"api_trigger_extension_package"}` 或事件 `api_trigger_extension_release`；
   令牌需有 `repo-cnb-trigger:rw`。不要使用自定义配置、变量覆盖或旧提交。
4. 流水线锁定当前提交，同时核对上游标签、提交、构建 ID、所选工具链摘要和附件。Linux x64 运行静态 musl 工具链的原生协议集成测试；
   其他目标只验证并打包原生归档，不能据此宣布全平台原生测试通过。逐个回读 VSIX 的身份、平台、内置清单和文件摘要，
   把七个 VSIX 和回执存入本次 CNB 构建提交附件（30 天），在日志中输出文件名及 SHA-256。
5. 正式发布任务使用同一流水线内的回执和文件再次验证后，上传到 `dev-chee.teal-vscode`。
   上传成功不等于商店可安装；在对应提交运行 `node scripts/cnb-extension.mjs status`，确认七个平台均可见且通过验证，
   或在 Marketplace 后台检查。上架版本以 Marketplace 为准，本流程不创建 Git 标签，也不回写仓库文件。

正式上游五资产合同与 [Marketplace 平台标识](https://code.visualstudio.com/api/working-with-extensions/publishing-extension#platform-specific-extensions) 不同：

| CNB 来源目标 | 归档内 Rust target | Marketplace VSIX target |
| --- | --- | --- |
| `win32-x64` | `x86_64-pc-windows-msvc` | `win32-x64` |
| `win32-arm64` | `aarch64-pc-windows-msvc` | `win32-arm64` |
| `linux-x64` | `x86_64-unknown-linux-musl` | `linux-x64`、`alpine-x64` |
| `linux-arm64` | `aarch64-unknown-linux-musl` | `linux-arm64`、`alpine-arm64` |
| `darwin-arm64` | `aarch64-apple-darwin` | `darwin-arm64` |

每个 Linux 归档只下载、解压一次，同架构分别打包两种 Marketplace 标识，包内来源记录相同 archive SHA-256、
实际 Rust target 及规范资产目标。归档名、工具链元数据和 ELF 程序头必须共同满足新合约；拒绝带动态加载器、
外部库或外部符号版本要求的 Linux 二进制，不以旧 GNU/Alpine 七目标来源冒充新发行。
不重新编译 Teal，不发布 Linux ARMv7 或 Intel macOS 的 VSIX，不混用历史二进制。

### 0.7.0 正式发行兼容

插件 0.4.0 在上游 Latest Release 仍为 `toolchain-v0.7.0` 时允许使用原始九资产合同。
仅接受正式标签指向的 `4cc3fe214517be2d92da518ab318ee6e339de216` 和 `release` 来源；核对九份归档、回执名称、摘要、标签与手册附件，
只下载其中 Windows x64/ARM64、Linux GNU x64/ARM64、Alpine musl x64/ARM64 与 macOS ARM64 七份归档。
0.7.0 的 GNU x64/ARM64 与 Alpine x64 使用各自的动态加载器（Alpine ARM64 为静态 ELF），不得跨 libc 复用；记录实际资产标识，四个独立工具入口全部通过格式、架构、对应 ABI 与完整性校验。
此次 GNU x64 四工具最高要求 GLIBC_2.35；CNB Bookworm 原生协议测试仍是发布门禁。
新版工具链仍必须满足五资产与 multicall 合同；自动更新发现新版后正常切换，不固定在 0.7.0。
其他旧九资产或错配归档仍拒绝；新版仍拒绝 GNU 或动态加载器。
同版本已存在时，只接受从 Marketplace 回读后摘要完全相同的 VSIX；无法比对或发现不同内容就停下，
不能用 `--skip-duplicate` 掩盖冲突。若仅部分平台上传成功，先保留原 CNB 构建 URL、ID、附件及摘要；
只有保留相同构建工作区才可重试该发布阶段。若 CNB 重试不给原文件，由发布负责人核对冻结的附件后
通过 Marketplace 后台补传缺失目标，不启动新构建覆盖原版本。

### 无 CNB 构建额度时的本地兼容验收

可从 [Teal 0.7.0 发行页](https://cnb.cool/teal-si/teal-lang/-/releases/tag/toolchain-v0.7.0)
下载当前宿主对应的正式归档。在核对发行摘要、安全解压及清单中全部文件摘要后，将测试环境指向该目录：

```powershell
$env:TEAL_TOOLCHAIN_PATH = 'C:\path\to\teal-0.7.0-x86_64-pc-windows-msvc'
$env:TEAL_PACKAGE_PATHS = Join-Path $env:TEAL_TOOLCHAIN_PATH 'runtime\packages'
pnpm run test:unit
pnpm run test:toolchain
```

0.7.0 的独立语言发行包含四个 EXE（Unix 为四个可执行文件）、许可文件和标准包，
并非旧桌面宿主发行。原生测试使用普通语言 CLI/DAP 合同，不传旧宿主的权限文件参数；
单可执行文件 multicall 专属用例只在真实 multicall 工具链上验收。此路径只用于本地开发回归，
不替代正式 CNB 打包的来源、架构、静态链接、清单和摘要校验，不生成发布回执、不上架。
### CNB 首次配置

在私有的 `teal-si/teal-vscode-deploy-secrets` 仓库 `main` 上配置流水线引用的两个文件；
不存在或还未授权的密钥仓库不会由本仓库自动创建。按 [CNB 引用权限规则](https://docs.cnb.cool/zh/build/file-reference.html)
只放行 `teal-si/teal-vscode` 的 `main` 与相应人工事件，禁止 PR 和分支推送读取：

| 文件 | 用途及许可事件 |
| --- | --- |
| `toolchain-read.yml` | `TEAL_CNB_READ_TOKEN`，只能读取 `teal-si/teal-lang` 的标签、标签注解、Release 和附件；允许两种打包、两种正式发布事件。 |
| `marketplace.yml` | `AZURE_TENANT_ID`、`AZURE_CLIENT_ID`、`AZURE_CLIENT_SECRET`（同一已获发布权限的 Entra 身份）；或仍有效且具有 Marketplace Manage 的 `VSCE_PAT`，两种方式不要同时设置。只允许两种正式发布事件。 |

CNB 自动注入的 `CNB_TOKEN` 用于当前插件仓库的提交附件，不用于 Marketplace 或读取另一私有仓库。
CI 的读取令牌不会装入 VSIX。用户运行 CNB 版时会独立检查正式工具链发行；私有仓库需通过 VS Code
命令面板的 **Teal: 配置 CNB 工具链访问令牌** 保存个人只读令牌，离线始终可使用包内已校验版本。
Marketplace 的发布身份必须已加入 `dev-chee` 发布者并具备上传权限；`vsce verify-pat` 只做无上传的权限预检，
不能替代实际的发布权限验收。优先使用 [Microsoft Entra 身份或适用的 Marketplace 认证方式](https://code.visualstudio.com/api/working-with-extensions/publishing-extension)；
GitHub Actions 的 OIDC Trusted Publishing 不能直接复用在 CNB；CNB 的 Entra 环境凭据方式须在实际发布者下验收。
微软公告全球 PAT 将于 2027-01-27 停用，不要把旧全球 PAT 作为长期发布方案。

## 历史 GitLab 发布

旧流程由 GitLab 的 `release`（或 `release/*`）分支推送触发。旧 Runner 和来源快照仍按九目标合同解析，
不使用上述 CNB 版本清单。本节仅供维护现存流水线和历史制品；旧流程只接收原九目标源码快照，
不消费新五资产发行，也不以旧快照替代 CNB 新版发布。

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

新版工具链的第 3 版发行清单登记一个产品二进制。扩展校验入口、运行资源与桌面文件的摘要和执行位，
通过 `teal lsp` 和 `teal dap` 启动协议服务。固定的历史发布仍可使用第 1 版清单。

准备新发布时，通过项目变量或推送选项设置 `TEAL_SOURCE_TAG`，指向已发布且使用按需声明预览的 Teal
标签。准备作业检查固定源码中的工具链包资源，并拒绝仍含旧声明文件的版本。各平台随后验证实际归档。

切换到包含桌面入口的 Teal 归档前，扩展的下载器与 VSIX 打包器应一起通过新布局验收。macOS 只接受登记的
`Teal.app` 文件及与根目录一致的运行资源，Linux 和 Alpine 只接受完整的 `desktop/` 启动资源。旧布局仍可
用于已固定的上游版本。扩展启动 LSP 和 DAP 时继续调用归档根目录的工具链。

| 变量 | 默认值 | 用途 |
| --- | --- | --- |
| `TEAL_SOURCE_PROJECT` | `public-platform/teal-ai/teal` | Teal GitLab 项目完整路径 |
| `TEAL_SOURCE_TAG` | 发布时指定 | 上游 GitLab 的标注发布标签，固定流水线、源码提交和九个 job ID |

插件直接消费 Teal CI 的交叉构建结果。每个目标来自该次 pipeline 的 `build_release_*` job，文件为 `target/dist/teal-<源码包版本>-<Rust目标>.zip` 或 `.tar.gz`。缺少任何目标时失败。

新版本在准备阶段解析所选标签。后续各 job、准备 job 的重试和已成功版本的重试都按固定 pipeline/job ID 取包，防止构建途中来源变化。新建子流水线且该提交尚未打标时可以选择新的快照，但只能使用该子流水线的整套目标包。下载使用经过认证的 GitLab API 和 HTTPS，记录归档 SHA-256，并逐项验证包内 `manifest.json` 的文件集合、大小和 SHA-256；拒绝链接、越界路径和清单外实现源码。VSIX 包含 `teal`、`toolchain.json`、`runtime/` 及来源元数据，不包含 Rust 宿主实现源码。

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

在项目变量中设置上游 Teal 标签，或在允许传入流水线变量时用推送选项提供。PowerShell 中的 `$TealSourceTag` 为实际发布标签。

```powershell
git push funplus HEAD:refs/heads/release -o ci.variable="TEAL_SOURCE_TAG=$TealSourceTag"
```

不要手动推送 `v*` 标签来启动发布。网页新建 release 流水线不触发发布；失败后重试原父/子流水线对应 jobs。重试准备 job 不会重新分配版本或来源；同一次子流水线的旧目标包因此仍匹配同一指纹。升级到本门禁后，缺少包内计划指纹的旧 VSIX 必须重新打包。若标签已创建但 Marketplace 只完成部分目标，重试发布器会跳过已发布目标，继续剩余目标，保留相同版本与工具链来源。

目标集合为 `win32-x64`、`win32-arm64`、`linux-x64`、`linux-arm64`、`linux-armhf`、`alpine-x64`、`alpine-arm64`、`darwin-x64`、`darwin-arm64`。当前不发布 `web`，因为扩展执行依赖 Node.js 工作区宿主、子进程和 DAP。
