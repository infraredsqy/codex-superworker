# DSH 派发链（上游只读参考）

> 本文件原为上游 DSH 宿主的派发链说明。Codex 第一阶段不启用任何 DSH 派发、Sidecar 控制面、宿主接力或 `DSH_CONDUCT_SPAWN_DRY_RUN` 演练；生产入口只读，`dispatch` / `advance` 被拒绝，不会向 DSH 或 Antigravity 转发、开聊、排队或占位。本入口只开放只读规划面（图查询、`cycle preflight` 校验、`hosts`/`hosts --models` 发现与定向模型查询、`dispatch <cycle> --dry-run` 无副作用预演）；保留此说明只作为上游语义的只读参考。

上游 DSH 派发链要点（只读事实）：

- 宿主侧统一判定 `advance`，仅当计划为 `dispatch` 时推进；计划为 `wait` 时严格停止。面板点击与自动接力（轮次结束或会话离开宿主时触发）在 DSH 侧汇入同一个判定。
- 默认路由下宿主在进程内创建并追踪会话，把它关联到目标工作区根目录；外部路由在外部进程开会话，本宿主不追踪也不接收完成回传，没有跨宿主轮询。
- 静态 prompt 只落单行调用命令 `/sw-conduct <node-id> [pipeline]`；动态上下文与用户指令由宿主随每轮注入，不拼进静态 prompt。
- 派发顺序：读 `started` 记号 → 插件 dispatch 闸门（只读、幂等，可拒绝并保持认领不动）→ 落启动材料 → 调 executor 开会话 → 最后写 `started` 认领。无 opener 的进程拒绝 `dispatch`；`advance` 只钉节点并记录 `spawn_error`；`settle` 只更新记录，不开会话。
- 上游还存在 `DSH_CONDUCT_SPAWN_DRY_RUN` 演练与 `DSH_CONDUCT_MODEL` 等宿主开关；Codex 插件第一阶段都不读取、不启用，本文件提到的任何 DSH 通道都不可调用。入口唯一可用的演练是 `dispatch <cycle> --dry-run`：它只读解析路由与闸门，不写 `started` 认领、不开会话。
