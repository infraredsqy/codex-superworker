# DSH 派发故障排查（上游只读参考）

> 原文件是 DSH 宿主的派发故障排查手册（`no-session-service`、Sidecar 控制面、外部路由回传等）。Codex 第一阶段不运行 conduct 侧 DSH 派发链、不启动 Sidecar、不依赖模型兜底或自动恢复；以下只保留为上游只读参考。

## 上游事实（不可在 Codex 第一阶段执行）

- 外部路由没有完成回传与自动恢复：外部会话不上宿主事件总线，宿主不接收外部终止原因，等待与推进只由普通 plan/judge 路径决定（宿主只判定自己打开的会话）。
- 上游派发被拒（`no-session-service`、`prompt-missing`、`open-failed`）时不写 `started` 认领，面板把错误 `detail` 显示给用户，自动接力记录告警但不抛到事件总线。
- 若会话已打开但 `started` 认领写入失败，上游会报错并附带会话 ID，避免重复派发；恢复时按 `cycle retry <cycle> <node> --drop` → `hold` → `advance` 或普通 plan 路径处理。
- 上游外部通道优先走 Sidecar 控制面，不可用时降级到 hub（鉴权失败直接拒绝）；遇 `approval-required` 时按宿主策略告警放行或拒绝。
- 在 Codex 第一阶段，这些 conduct 侧派发通道、Sidecar 与重试路径都不开放：上游引擎的无授权 `advance` 与无 `authorize` 载荷的真实 `dispatch` 直接拒绝，不会转发、排队、开聊或占位（入口的 `advance` 只开放受限整线三面——只读预览、绑定 `codex-planning-entry` 的整线授权下的一波推进、`--stop` 停止，见 `sw-route` 的 `cycle-launch.md`）；入口唯一启用的 DSH 通道是带 `authorize` 载荷的单节点授权派发（接单回执、待核对、不自动重发），另有 `dispatch <cycle> --dry-run` 无副作用预演、`advance <cycle> --preview` 只读预览与 `cycle preflight` 只读校验可用。
