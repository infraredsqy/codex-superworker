# DSH 派发链（上游只读参考）

> 本文件原为上游 DSH 宿主的派发链说明。Codex 第一阶段启用的是唯一工具里的**单节点授权派发**与**受限整线推进面**。单节点派发按节点路由的宿主词分三通道：`dsh` 和 `antigravity` 交各自的本机门牌接单；`codex` 宿主（驱动宿主）走两步桌面交付——先在正在运行的桌面上建聊天并确认侧栏可见，再加 `--visible` 发送唯一一轮，由被派聊天执行并凭交付令牌收尾（见 `close-and-handoff.md`）。整线推进按 `cycle grant <cycle>` 的 `grant` 载荷逐节点点名宿主与模型签发授权，`advance <cycle>` 在绑定 `codex-planning-entry` 的有效授权下每次调用推进一波（`--preview` 只读预览、`--stop` 停止；绑定桌面接力调度方的授权归那个调度方运行，见 `sw-route` 的 `cycle-launch.md`）。上游 conduct 侧的派发链——直接调用 Sidecar 控制面、宿主接力、`DSH_CONDUCT_SPAWN_DRY_RUN` 演练、面板批量推进——一律不启用，上游引擎的无授权 `advance` 被拒绝，也不会向其他宿主转发、开聊、排队或占位。除授权派发与受限整线推进外，入口开放的是规划面（读回查询、建线/建点/连边/选型/节点文档等规划写入、`hold` 认领、`cycle preflight` 校验、`hosts`/`hosts --models` 发现与定向模型查询、`dispatch <cycle> --dry-run` 无副作用预演）；保留此说明只作为上游语义的只读参考。

上游 DSH 派发链要点（只读事实）：

- 宿主侧统一判定 `advance`，仅当计划为 `dispatch` 时推进；计划为 `wait` 时严格停止。面板点击与自动接力（轮次结束或会话离开宿主时触发）在 DSH 侧汇入同一个判定。
- 默认路由下宿主在进程内创建并追踪会话，把它关联到目标工作区根目录；外部路由在外部进程开会话，本宿主不追踪也不接收完成回传，没有跨宿主轮询。
- 静态 prompt 只落单行调用命令 `/sw-conduct <node-id> [pipeline]`；动态上下文与用户指令由宿主随每轮注入，不拼进静态 prompt。
- 派发顺序：读 `started` 记号 → 插件 dispatch 闸门（只读、幂等，可拒绝并保持认领不动）→ 落启动材料 → 调 executor 开会话 → 最后写 `started` 认领。无 opener 的进程拒绝 `dispatch`；`advance` 只钉节点并记录 `spawn_error`；`settle` 只更新记录，不开会话。
- 上游还存在 `DSH_CONDUCT_SPAWN_DRY_RUN` 演练与 `DSH_CONDUCT_MODEL` 等宿主开关；Codex 插件第一阶段不读取、不启用 conduct 侧的这些开关，本文件提到的 conduct DSH 通道都不可调用；授权派发遇到开启的演练开关时按「拒绝此单」处理，并提示改走 `dispatch <cycle> --dry-run` 预演。入口唯一可用的预演是 `dispatch <cycle> --dry-run`：它只读解析路由与闸门，不写 `started` 认领、不开会话。
