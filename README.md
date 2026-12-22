# Teal for VSCode

[![VS Code Marketplace](https://vsmarketplacebadges.dev/version/dev-chee.teal-vscode.svg)](https://marketplace.visualstudio.com/items?itemName=dev-chee.teal-vscode)

为 Teal 提供本地语言服务、终端运行和源码调试，支持 **VS Code 1.91 或更新版本**。CNB 发布面向 Windows x64／ARM64、Linux（含 Alpine）的 x64／ARM64，以及 macOS Apple Silicon。新版工具链同架构 Linux 与 Alpine VSIX 共用一个静态 musl 工具链，不依赖 glibc；0.7.0 仍使用各自 ABI 的归档。Linux ARMv7 和 Intel macOS 使用历史版本或本地工具链。WSL、Remote SSH、Dev Containers 和 Codespaces 使用远程宿主对应的工具链。

## 安装与工具链

可从 VS Code Marketplace 安装 [Teal Language for VS Code](https://marketplace.visualstudio.com/items?itemName=dev-chee.teal-vscode)。
手动安装时，从 [CNB 构建提交附件](https://cnb.cool/teal-si/teal-vscode)下载并解开已验证的制品归档，
选择适合当前扩展宿主的 VSIX，在 VS Code 中执行“扩展：从 VSIX 安装”。历史 VSIX 仍可在
[GitLab Release](https://gitlab-ee.funplus.io/public-platform/teal-ai/teal-vscode/-/releases/permalink/latest) 中找到。

`pnpm run package` 生成不内置工具链的通用开发包；用 `pnpm run package --target darwin-arm64` 可生成单个平台开发包。正式五个工具链资产、七平台 VSIX 打包见 [CNB 发布说明](PUBLISHING.md#cnb-发布)。

受信任工作区优先使用本地工具链，或者按下文选择 CNB 包内工具链与旧版托管工具链。也可以先在 Teal 源码仓库构建：

```powershell
.\install.ps1 -Prefix 'D:\tools\teal-lang'
```

在 VS Code 设置中搜索 `teal.toolchain.path`，填写工具链安装的**绝对目录**，例如：

```json
{
    "teal.toolchain.path": "d:\\tools\\teal-lang\\bin"
}
```

请在 `d:\teal-lang` 中执行安装命令。配置路径应指向同一个已解压的发行目录，或源码安装前缀的 `bin` 目录。新版仅含一个可执行文件 `tealc.exe` 和带有 `executableLayout: "multicall-v1"` 的 `toolchain.json`；扩展直接运行 `tealc lsp` 和 `tealc dap`。全文格式化优先复用同一工具链中已协商独立持久格式化通道（空闲后自动回收）；不具备该能力或无法验证当前缓冲区版本时回退到 `tealc fmt`。从源码安装时使用语言仓库的 `install.ps1` 生成配置标记；普通 Cargo 构建只生成程序，不是完整的安装目录。旧四工具目录仍可识别。

新版语言工具链的标准源码包需要显式选择。使用解压后的工具链时，在启动 VS Code 前将 `TEAL_PACKAGE_PATHS` 指向同一发行目录的 `runtime/packages`；使用源码构建时指向语言仓库的 `packages`。简单程序不需要此设置。

配置为空时，按 PATH 顺序寻找第一个完整工具链目录，不跨目录拼接版本。显式目录无效时直接提示，不回退 PATH。PATH 中的空项或相对目录不参与查找；变更系统 PATH 后需要重启 VSCode。

**CNB VSIX**：新上游正式发布只有五个工具链资产（0.7.0 选择其正式发行的七份所需 ABI 归档，不跨 libc 复用），新版 Linux 与 Alpine 扩展宿主按架构选择同一个静态 musl 归档；Marketplace 仍按宿主分别匹配 VSIX 标识。如果没有显式目录或完整 PATH 工具链，默认 `latest` 会独立检查并安装 CNB 的最新正式工具链；
**不用更新插件**。已有已校验版本或包内工具链时，打开文件不会等待网络。下载失败保留原可用版本，
新语言服务启动失败时回退；旧 GitHub 缓存不会覆盖 CNB 工具链。

CNB 私有发行需在命令面板执行 **Teal: 配置 CNB 工具链访问令牌**，输入能读取
`teal-si/teal-lang` 标签、标签注解、Release 和附件的**个人只读令牌**。它存入 VS Code 的 SecretStorage，
不写入工作区设置或 VSIX；留空确认可以清除。配置后可执行 **Teal: 检查并更新 Teal 工具链**。
不配置令牌或离线时，仍能用包内或此前已校验的工具链。固定标签仅选择该版本。

**开发包和旧版 VSIX**：受信任工作区保留 GitHub 托管方式。下载源为
`dev-chee/teal-vscode` 的公开 GitHub Releases，归档按当前宿主选择并校验 SHA-256：

| 平台 | 发行归档 |
| --- | --- |
| Windows x64 / ARM64 | `teal-win32-x64.zip` / `teal-win32-arm64.zip` |
| Linux glibc x64 / ARM64 / ARMv7 hard-float | `teal-linux-x64.tar.gz` / `teal-linux-arm64.tar.gz` / `teal-linux-armhf.tar.gz` |
| Alpine musl x64 / ARM64 | `teal-alpine-x64.tar.gz` / `teal-alpine-arm64.tar.gz` |
| macOS Intel / Apple Silicon | `teal-darwin-x64.tar.gz` / `teal-darwin-arm64.tar.gz` |

平台按扩展宿主的操作系统、架构和 libc/ARM ABI 选择；无法确认 ABI 时仍可配置本地工具链，但不会猜测托管归档。下载源尚未发布对应平台时，安装会明确失败，不下载其他架构代替。

旧版托管工具链安装到扩展宿主的全局存储目录，仍按其九平台 Release 合同验证。包内工具链和托管目录共用文件清单校验：
可执行文件必须是非空普通文件且在 Unix 下可执行，`manifest.json` 记录可执行文件和运行资源的路径、大小及 SHA-256；
符号链接、清单外文件和 Rust 宿主源码会被拒绝。

`teal.toolchain.autoUpdate` 默认为 `true`。插件激活时和每 6 小时检查当前托管渠道，
同宿主多窗口共享检查时间和安装锁；固定标签保持锁定。托管更新失败时保留旧版，成功切换后刷新 LSP。

多根工作区按所属文件夹读取更新开关和固定版本，不同固定标签独立保存安装选择。缓存状态保留当前版本与最近三个旧代次引用，另一窗口在该保留窗口内仍可离线选择原来的固定版本；更早的固定版本会按需重新下载。更新只刷新使用该版本的语言服务；新 LSP 启动失败会恢复本窗口的旧选择和语言服务，后续检查可重试已下载的候选目录。

安装及同标签修复使用独立代次目录；当前与最近三个旧代次会保留，未被状态引用且超过七天宽限期的目录会在后续成功安装后回收，避免长期占用磁盘。新目录校验完成后，先写入并同步临时状态文件，再原子替换 `current.json`。提交前 I/O 失败会回滚本次候选目录，旧选择保持不变；状态替换报错时会读回确认，结果不能确认则保留候选数据。回滚清理失败会同时报告原始错误和清理错误，后续安装可使用新代次重试。

插件仅在受信任工作区启动进程。未受信任时仍可使用语法高亮、括号和代码片段。远程工作区中扩展运行在工作区宿主，工具链、源码路径和终端均位于该宿主。浏览器连接 Codespaces 时使用远程 Node.js 宿主；纯浏览器宿主和虚拟文件系统暂不支持原生进程。

## WSL 安装

在连接到 WSL 的 VSCode 窗口中，把扩展安装到对应的 WSL 发行版。工具链也需要在 WSL 内构建：

```bash
cd /mnt/d/teal-lang
sh ./install.sh
```

在 WSL 远程设置中配置：

```json
{
    "teal.toolchain.path": "/home/yourname/.teal/bin"
}
```

该目录必须包含有执行权限的 Linux `tealc` 和对应的 `toolchain.json`。从源码安装时运行语言仓库的 `install.sh`，并在设置中填写其安装前缀下的 `bin`。WSL 配置使用 Linux 路径，不能填写 `d:\teal-lang` 或使用 Windows `.exe` 工具链。运行和集成终端调试均在 WSL 内执行；托管安装也发生在 WSL 扩展宿主内。

## 编辑

`.tl` 使用 Teal 语言服务。跳转到内建或宿主声明时，语言服务按需打开只读的 `*.declarations.tl` 预览。扩展为预览提供声明高亮，并隐藏运行与调试按钮。

无需工具链即可获得静态语法高亮，涵盖配置属性、自定义及限定名属性、`symbol.@Attribute` 投影、函数、类型、模块和常量声明、`self`、通配符 `_`，以及字符串插值中的变量和字段路径。实际颜色由主题决定；启用语义高亮后，语言服务器返回的分类可能覆盖静态颜色。

提供补全、诊断、悬停、签名帮助、定义、引用、重命名、文档及工作区符号、格式化和语义高亮。语言行为由本地 `tealc lsp` 决定；全文格式化使用所选工具链的格式配置（默认四空格和 LF）。支持独立持久格式化通道时，全文格式化不等待 LSP 语义查询；旧版服务可复用已协商的 LSP 格式化能力，其他情况使用独立命令行格式器；语法不完整时保留格式器的诊断或空编辑行为。

配套的 `tealc lsp` 区分属性、函数与方法、参数、字段、枚举成员、类型和泛型参数，并标记常量与声明；字符串、插值及转义继续使用静态高亮。服务端更新需要重新构建对应环境的 `tealc`，然后执行 **Teal: 重启语言服务器**；仅更新扩展不会替换本地工具链。

Windows 本地启动语言服务器前会将实际的 `tealc.exe` 复制到临时目录后通过 `lsp` 子命令启动，因此 源工具链目录 中的文件不会被语言服务器进程占用，构建期间可以直接替换它。

`teal.lsp.entryFiles` 可显式选择已登记或按约定发现的根分析文件，相对路径以所属工作区文件夹为基准。项目可以登记深层的 `[[bin]]` 和 `[[test]]` 目标，约定入口包括 `src/main.tl`、`src/lib.tl` 和 `tests/` 下的直接 `.tl` 文件。设为空数组时，服务端在诊断或查询时按需选择入口，普通模块沿所属声明树分析。

每个含已打开 Teal 文档的工作区文件夹有独立语言服务器。嵌套工作区按文档实际归属隔离；打开或关闭文档时重新注册精确文档范围。工作区外的已保存文件按父目录管理，未保存的新文件需要先保存。

由于服务器在初始化时扫描磁盘，未打开的 `.tl` 文件创建、修改或删除后，插件会防抖重启对应服务器以刷新索引。已打开文件的编辑通过 LSP 增量同步给所属客户端；保存嵌套工作区的文件时，包含该路径但不负责同步该文档的父客户端也会刷新磁盘索引。设置或工作区目录变化会重启受影响的客户端。

命令面板中提供：

- **Teal: 重启语言服务器**：工具链更新或服务器退出后重新连接。
- **Teal: 安装 Teal 工具链**：在受信任的 Windows x64 或 WSL Linux x64 扩展宿主中下载并校验托管发行版。
- **Teal: 显示日志**：查看启动路径、协议及错误。
- **Teal: 配置工具链**：打开插件设置。

`teal.trace.server` 可选 `off`、`messages`、`verbose`，默认关闭协议跟踪；详细跟踪可能包含正在编辑的源码。

## 运行

点击编辑器右上角运行按钮，或执行 **Teal: 运行当前文件**。插件先保存当前文件，再通过 VS Code Task 在集成终端中执行 `tealc run`（旧版本为 `teal run`），可使用标准输入。工作目录为所属工作区文件夹；工作区外文件使用父目录。

```json
{
    "teal.run.options": ["--build-profile", "release"],
    "teal.run.args": ["first argument", "中文参数"]
}
```

`options` 是 CLI 选项，不包含程序文件或 `--`；`args` 是程序参数。插件以独立参数传递，路径或参数中的空格不需要额外添加引号。这些设置不进行 `${...}` 变量替换。权限由工具链的工作区配置或 `--permission-file` 指定的 TOML 规则决定，插件不会自动增加权限。相对权限文件路径以运行工作目录为基准。

## 调试

普通程序可执行 **Teal: 调试当前文件**，或在“运行和调试”中选择 Teal。也可建立
`.vscode/launch.json`。

```json
{
    "version": "0.2.0",
    "configurations": [{
        "type": "teal",
        "request": "launch",
        "name": "Teal: Launch",
        "program": "${file}",
        "cwd": "${workspaceFolder}",
        "args": [],
        "console": "integratedTerminal",
        "stopOnEntry": false
    }]
}
```

支持断点、继续/暂停、单步进入/越过/跳出、调用栈、局部变量、复合值展开、监视、变量修改及未处理 RuntimeError 的异常断点。Teal 0.2.0 使用 `Result<T, RuntimeError>` 表达可返回的错误。`console` 可选 `integratedTerminal` 或 `externalTerminal`；插件默认使用集成终端，调试进程的输入输出属于该终端。

Launch 支持 lint 数组 `allow`/`warn`/`deny`/`forbid`，以及 `compilerDebug`。`permissionFile` 指向已有的权限规则 TOML 文件，相对路径以 `cwd` 为基准。工具链校验文件格式和规则，默认使用工作区权限配置。旧版工具链支持 `permissionFile`；新版 `tealc` 工具链仅运行普通程序，宿主自行管理权限，需要调试时连接宿主。DAP 会拒绝需要交互批准的操作。

更新现有 `launch.json` 时，删除 `tier` 和 `runtimeProfile`。调试进程按程序入口的可达调用检查 Host 绑定。旧 `allowCapabilities`、`allowReadFiles`、`allowReadDirectories`、`allowWriteFiles`、`allowWriteDirectories`、`allowExecutables` 和 `allowEnvironment` 统一迁移到 `permissionFile` 中的规则。

程序入口为 `fn main() -> i32` 或 `task main() -> i32`。调试固定关闭优化并生成调试信息。求值受服务端限制，不能通过监视表达式调用用户函数、宿主或 FFI。不调试运行请使用插件运行命令，而非 Ctrl+F5。

### Attach

普通程序也可以由同一工具链在目标环境启动 debuggee。

```powershell
tealc dap --debuggee --listen 127.0.0.1:4711 --token YOUR_RANDOM_SECRET --program program.tl
```

Agent 应用由 Rust 宿主通过 `teal-agent-sdk` 启动。宿主启用 `dap-attach` 后，使用它公布的回环端口
和本次调试 token。断开调试连接会释放所有调试暂停，应用继续运行。

以下配置在连接时提示输入 token。

```json
{
    "version": "0.2.0",
    "configurations": [{
        "type": "teal",
        "request": "attach",
        "name": "Teal: Attach",
        "host": "127.0.0.1",
        "port": 4711,
        "token": "${input:tealDebugToken}"
    }],
    "inputs": [{
        "id": "tealDebugToken",
        "type": "promptString",
        "description": "Teal debuggee token",
        "password": true
    }]
}
```

`host` 使用回环 IP 地址。远程连接通过 SSH 隧道转发到本机回环端点。插件不提供远程源码路径映射，
也不记录调试 token。

## 开发与验证

需要 Node.js 22.13+ 和 pnpm 11。依赖版本记录在 `pnpm-lock.yaml`。

```powershell
pnpm install --frozen-lockfile
pnpm run typecheck
pnpm run lint
pnpm run build
pnpm run test:unit
$env:TEAL_TOOLCHAIN_PATH = 'D:\tools\teal-lang\bin'
$env:TEAL_PACKAGE_PATHS = 'D:\teal-lang\packages'
$env:VSCODE_EXECUTABLE_PATH = 'C:\Program Files\Microsoft VS Code\Code.exe'
pnpm test
pnpm run package
```

`pnpm run test:unit` 在 Windows/Linux/macOS 均可运行，覆盖配置校验、文档保存、工具链解析和 LSP 会话调度，不启动 VS Code，也不要求 Teal 二进制。`pnpm test` 支持 Windows/Linux/macOS x64 与 ARM64；Linux 无图形环境时使用 `xvfb-run --auto-servernum pnpm test`。测试前先安装本次工具链并将环境变量改为实际路径；如果使用解压发行包，源码包路径改为发行目录的 `runtime/packages`；测试使用隔离的 VS Code 配置目录。在源码目录按 F5 启动扩展开发宿主，在新窗口中配置本地工具链路径。`pnpm run watch` 用于持续构建。普通打包只包含捆绑后的扩展代码、语言资源和文档；GitLab 发布 job 使用经校验的 `--toolchain-path-file` 将单一目标的 Teal 分发包放入 `dist/toolchain` 后再生成 VSIX。依赖许可保存在 `THIRD_PARTY_NOTICES.md`。

在 WSL 中验证真实工具链：

```bash
TEAL_TOOLCHAIN_PATH="$HOME/.teal/bin" TEAL_PACKAGE_PATHS=/mnt/d/teal-lang/packages pnpm run test:toolchain
```

`test:toolchain` 在全部目标的原生或模拟执行环境均可运行，覆盖 CLI 参数与输入、嵌套工作区 LSP 刷新、DAP 启动/暂停/继续；它不替代 VS Code 扩展宿主端到端测试。测试入口会重新编译并清理旧测试产物，避免已删除的测试继续运行。

## 代码结构

- `extension.ts` 注册命令和扩展生命周期；`environment.ts` 检查宿主、信任和工具链。
- `languageClient.ts` 适配 VS Code 文档、事件、文件监视器和语言客户端；`languageSessions.ts` 独立管理会话、刷新队列和符号归属。
- `execution.ts` 适配运行任务和调试接口；`configuration.ts`、`debugOptions.ts` 校验并归一化配置；`documents.ts` 负责源码文档选择和保存。
- `toolchain.ts`、`platform.ts` 处理工具发现和平台路径规则；`reporting.ts` 集中处理日志、通知和命令错误。
- 核心单测直接调用这些模块；`toolchain.integration.ts` 通过标准协议连接真实工具，编辑器交互测试保留在 `extensionHost.test.ts`。

测试环境与实际验收结果见测试入口及 `target/test-gate/local-vscode/` 下生成的报告；报告目录和 VSIX 是本地产物，不纳入 Git。发布流程见 [`PUBLISHING.md`](PUBLISHING.md)：向 GitLab（`funplus` remote）的 `release` / `release/*` 分支推送新提交，使用 Teal 最新成功构建生成内置工具链的 VSIX；全部目标首次构建成功后自动递增 patch、打 tag 并发布 Marketplace，新版本必须高于所有分支的稳定版本标签。准备 job 的重试恢复原快照，打标和上架前均校验九包的计划指纹；同一成功提交重试复用原 tag 和原 Teal 构建。

macOS 中，由 Teal 程序通过 Host 启动的原生 Mach-O 进程使用冻结的私有执行镜像；可执行文件相对资源和动态库路径需要显式配置。VS Code 直接启动工具链的路径保持不变，具体约束见 [Host 文档](https://github.com/dev-chee/teal/blob/main/crates/teal-host/README.md)。

## 全平台 CI

插件 GitLab 发布从 Teal 项目指定分支（默认 `release`）最新成功的 pipeline 选取全部 9 个目标，准备阶段固定源码 SHA、pipeline 和 job ID，校验分发清单后嵌入各目标 VSIX，不依赖预先发布的 GitHub 工具链 Release。Windows x64、Ubuntu x64（WSL）、macOS x64 三个 Runner 完成全部打包；ARM64、ARMhf 与 Alpine 目标使用 Teal CI 的交叉构建结果。`release` 分支首次构建成功后自动分配版本 tag 并上架，已打标版本的重试保持来源不变；详情见 [`PUBLISHING.md`](PUBLISHING.md)。

GitLab 在 Windows、GNU/Linux、macOS 的 x64 宿主运行真实 CLI/LSP/DAP 和 VS Code 测试，覆盖集成终端调试、单步、变量、运行输入和 attach。CI 不启动外部终端与完整多根工作区交互测试；本地 `pnpm test` 可运行完整集合。其余目标只校验分发包并打包，不要求 ARM Runner、Docker 或 QEMU，不能将交叉编译或打包成功视为原生执行验收。公开工具链的 GitHub Release 仍由 Teal 仓库的 `toolchain-v*` 流程维护，供现有自动更新器使用。
