# Codex 的宿主适配

三方（DSH、Antigravity、Codex）完全对等，共享同一份工作区 `.superworker/` 台账与 `superworker-core` 引擎。Codex 通过单个 `superworker` 工具把 Core 的全部词直接透传给引擎，不设命令白名单，也不增加私有授权或交付参数。

## 技能同步

技能（`skills/`）直接从同语言的上游 `dsh-superworker` 原样同步，不插入宿主覆盖横幅，也不通过 `overlays/` 或文本补丁改写 `sw-route` / `sw-conduct` 等上游行为语义。执行聊天按上游 `sw-conduct` 完成任务、提交 `handoff`、`settle`、清理提交以及显式调用 `advance` 推进下一棒。

`scripts/host-adaptation.mjs` 保留为空适配清单，以维持同步与校验流水线（`sync.mjs` / `verify.mjs`）结构简单一致。

## 跨宿主差异

仅有平台接入方式本身的差异：

- Codex 在本地通过 `launcher/` 共享启动器与 `mcp/desktop/executor.mjs` 接入共享 App Server。
- Codex 技能在 UI 中以插件命名空间 `$codex-superworker:<skill>` 引用。
- 工作区 `cwd` 若为 linked git worktree，MCP 自动解析回主仓库 `.superworker/` 台账。

关于模型选择、交接与恢复的对称规则，见[平等宿主接力约定](cycle-advance-contract.md)。
