# Teal VS Code 扩展协作规则

- 新发行走 CNB 的 `main`，日常只运行 PR 检查。打包与 Marketplace 上传是不同的授权；未获明确许可不触发上架、不推送发布标签。
- 发布前核对 `package.json` 的稳定插件版本、`CHANGELOG.md` 和 `.cnb/extension-release.json` 的固定上游版本。插件版本不能直接用 Teal 工具链版本代替。
- CNB 新版本使用七平台上游制品及其摘要，不拼接历史制品。旧 GitLab 流程仍按九目标快照验收，不与 CNB 对同一扩展版本并行发行。
- 定位失败先读原流水线、提交附件和回执。不要改标签、覆盖现有 VSIX 或输出凭据；上传成功后还要回读 Marketplace 验证结果。
- 触发方式、凭据权限、平台矩阵与恢复步骤见 [PUBLISHING.md](PUBLISHING.md#cnb-发布)。
