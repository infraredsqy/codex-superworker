# 收尾关节点、交接单与 `advance` 动作（Codex 第一阶段适配）

> 本文件由同步脚本按 overlay 生成。上游同名文档中关于关节点写入与 `advance` 接力的步骤在本阶段不可执行；只读语义保留在下方。

**Codex 第一阶段收尾与接力仍一律拒绝**：`handoff`、`settle`、`advance`、`dag approve`、`dag revive` 等在本阶段一律被拒绝；宿主不会自动运行 `advance`，也不会开下一棒。唯一例外是规划入口带 `authorize` 载荷的单节点 DSH 派发与只读回看（见 `conduct-dsh-dispatch.md`），收尾结算仍归执行宿主。不要调用它们，也不要改用命令行、DSH、Antigravity 或后台服务绕过。

## 本阶段只汇报只读结果

- 需要查看收尾去向时可执行只读的 `plan --after <node> --json`（不写盘）。
- 不要调用 `handoff --form` / `handoff` / `settle`，也不要手写状态文件或改走 `.superworker/.git` 代替关节点。
- 若模型在本阶段被要求收尾或接力：只汇总只读查询结果，并明确告知用户写入、关节点记录与下一棒接力未开放；不要声称节点已收尾或下一棒已开出。

## 上游只读语义（不可在本阶段执行）

- 上游关节点三步：`handoff --form <cycle>` 只印交接单形状；`handoff <cycle> <node> completed -s ... -o ...` 只写交接单；`settle <node>` 读取交接单判决，把节点标为 `completed` / `shelved` 并运行收尾插件接缝（可能插入维护节点），但不钉新节点、不开会话。`handoff --form` 与 `settle` 在本阶段同样不通过入口执行。
- 上游关节点之前可只读预演 `plan --after <node> --json`；交接单字段形状以 `handoff --form` 为准，常见键为 `deliverable`、`acceptance`、`touched`，配置了读数的线多出 `reading`；未测到的读数键必须整键删除，绝不填 0。
- 上游推进链：提交与推送完成后运行 `advance --cycle <cycle> --json`（宿主会在会话结束时自动运行），按返回的 `action` 处理：`dispatch` 表示下一棒由本端执行器或外部宿主接力开出；`stop_pipeline` 表示到达出发点或检查点；`wait` 按 `note` / `close_with` 等待；`spawn_error` 表示没有原生 opener。
- `checkpoint` 停点在上游由 `dag approve <node>` 解除后再次 `advance --cycle <cycle> --json`。以上写入、解除与接力在 Codex 第一阶段都不可用。
