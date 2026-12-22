# Teal VS Code 扩展协作规则

- 新发行走 CNB 的 `main`，日常只运行 PR 检查。打包与 Marketplace 上传是不同的授权；未获明确许可不触发上架、不推送发布标签。
- 发布前核对 `package.json` 的稳定插件版本与 `CHANGELOG.md`。插件版本与工具链版本独立；每次 CNB 打包读取上游 Latest Release 并冻结本次快照，不把工具链版本写死在源码里。
- CNB 新版本使用同一上游快照的五个工具链制品及其摘要，两个 Linux 架构统一静态 musl；Marketplace 仍发七个平台 VSIX，各 Linux/Alpine 同架构复用同一归档，不拼接历史制品。唯一例外是正式 `toolchain-v0.7.0` 的不可变九资产合同，完整核验其来源并只选取原 Alpine 静态 musl 与所需 Windows/macOS 五份归档，保留真实来源身份；发现新版后使用新合同。运行时独立更新，内置工具链只作回退。旧 GitLab 流程仍按九目标快照验收，不与 CNB 对同一扩展版本并行发行。
- 定位失败先读原流水线、提交附件和回执。不要改标签、覆盖现有 VSIX 或输出凭据；上传成功后还要回读 Marketplace 验证结果。
- 触发方式、凭据权限、平台矩阵与恢复步骤见 [PUBLISHING.md](PUBLISHING.md#cnb-发布)。
