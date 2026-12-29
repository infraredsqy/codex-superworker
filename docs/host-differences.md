# Codex 的宿主适配

三方（DSH、Antigravity、Codex）完全对等，共享同一份工作区 `.superworker/` 台账与 `superworker-core` 引擎。Codex 通过单个 `superworker` 工具把 Core 的全部词直接透传给引擎，不设命令白名单，也不增加私有授权或交付参数。

## 技能同步

技能（`skills/`）直接通过 `scripts/sync.mjs` 从同语言的上游 `dsh-superworker` 原样同步，不插入宿主覆盖横幅，也不改写 `sw-route` / `sw-conduct` 等上游行为语义。执行聊天按上游 `sw-conduct` 完成任务、提交 `handoff`、`settle`、清理提交以及显式调用 `advance` 推进下一棒。

## 跨宿主差异

Codex 和 Antigravity 各自打包 Antigravity 仓库的 `mcp/shared/`。它负责 stdio、工具声明、命令参数转换和面板的台账读写。宿主入口各自解析工作区和派发请求。独立面板由 DSH 构建，DSH 直接注册原生工具，运行时无需 MCP。

## 整线复审

Windows 共享桌面支持由 Codex 规划并驱动收尾的整线验收。通过规划聊天建线时，Core 记录会话来源。开启 `review_auto` 后，第一轮从规划聊天派生，后续轮次从上一次验收聊天派生并压缩上下文，复审会话采用目标项目生效的权限与模型设置。

验收通过只读接口解析目标设置。解析不到所需的权限或模型时，派发故障会给出原因。压缩明确拒绝或失败且已结束时，验收带警告继续；压缩超时或连接中断时会报错中止，避免向仍忙的聊天发任务。

缺少同宿主的规划来源或在另一宿主收尾时，预检会提示 `review-auto-fork-unavailable`，整线结束后跳过自动验收。派生或投递结果不明时按普通派发故障处理，先核对原聊天和已创建的子聊天。单个节点的独立复审由 `node_review_rounds` 控制。

## Codex 的本机接入

- Codex 在本地通过 `launcher/` 共享启动器与 `mcp/desktop/executor.mjs` 接入共享 App Server。
- 当前 Windows 共享入口保留面板和自动接单。若要让助手通过 `codex_app` 读取其他聊天，需完全退出后用原入口启动。详见[启动器说明](desktop-launcher.md)。
- Codex 技能在 UI 中以插件命名空间 `$codex-superworker:<skill>` 引用。
- 工作区 `cwd` 若为 linked git worktree，MCP 自动解析回主仓库 `.superworker/` 台账。

关于模型选择、交接与恢复的对称规则，见[平等宿主接力约定](cycle-advance-contract.md)。
