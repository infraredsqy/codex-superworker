# 平等宿主接力约定

Codex、DSH 和 Antigravity 是三个完全对等的宿主，共享同一份工作区 `.superworker/` 台账与同一个 `superworker-core` 引擎。每一方都可以运行 Core，按当前依赖、并发、暂停状态与节点选型派发下一棒。规划聊天退出后，接到任务的宿主仍可以继续。只有下一棒确实交给 Codex 时，才需要它的共享桌面在线。

## 三端对称原则

- **模型与档位**：本机自派发（`host === drivingHost`）允许省略模型与档位，继承宿主默认配置。跨宿主入站门牌默认 `requireExplicitModel: true`（可配置），档位始终可选。
- **入口与工具**：三个宿主都把 Core 的全部词直接暴露给 Agent。Codex MCP 不设命令白名单，不引入 `authorize`、`delivery` 等私有参数，也不做 `settle` 隐式自动接力。
- **技能语义**：三端同步同一份上游 `superworker-core` 技能。执行聊天按 `sw-conduct` 完成工作、`handoff`、`settle`、清理提交以及显式调用 `advance` 推进下一棒。
- **唯一权威**：节点的认领、派发占位、`started` 标记、会话注记（`.superworker/meta/sessions/<node>.json`）、重试、暂停与故障记录（`meta/relay-faults/`）全部归 Core 管理。Codex 不维护平行的 `desktop-delivery/` 账本或交付令牌。

## 一次交接

1. 派发方的 Core 认领节点、取得派发占位并落运行材料。
2. 派发执行器（`mcp/cycle-advance.mjs`）按节点目标宿主路由到：
   - `codex`：本机共享桌面执行器（`mcp/desktop/executor.mjs`）——建聊天、可选附技能、发首轮、返回 `{ sessionId, turnId }`；
   - `dsh`：DSH 本机门牌（`mcp/dsh/`）；
   - `antigravity`：Antigravity 本机门牌（`mcp/antigravity-dispatch.mjs`）。
3. 入站门牌（`launcher/inbound-door.mjs`）仅接受回环地址与有效 Bearer 令牌，复用同一个 `createDesktopExecutor` 建聊天并发首轮。若目标为 Codex，派发成功会通过 Core 写入 `sessions.note(node, 'run', sessionId, 'codex')`。
4. 共享 App Server 按目标工作区解析生效权限和审批策略，宿主将审批交给用户。

## 失败与恢复

派发失败或结果不明时，执行器直接抛错，Core 按统一规则记录普通 `relay-fault`，不会自动重发，也不会在 Core 里写永久禁派锁。用户或 Agent 可以随时按 Core 原生命令核对原聊天，再执行 `cycle retry`、`dag approve`、改派宿主或其他恢复操作。
