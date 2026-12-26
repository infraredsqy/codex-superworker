# 手动开局与选线（Codex 第一阶段适配）

> 上游同名文档描述 `/sw-conduct` 的手动开局、选线与 `advance` 收手规则。本文件由同步脚本按 overlay 生成，只执行只读覆盖规则；上游语义保留在下方作为只读参考。

**Codex 第一阶段生产入口在开局场景只读**：`cycle start`、`cycle add`、`dag approve`、`dag revive` 等起跑与停点解除词一律被拒绝；`advance` 在本场景只做只读预览（`advance <cycle> --preview`），它的另外两面（整线授权下的一波推进、`--stop` 停止）属于规划端在整线授权下的推进入口（见 `sw-route` 的 `cycle-launch.md`），不经本开局场景代跑；`hold` 认领与带 `authorize` 载荷的单节点 DSH 派发只经规划入口按用户明确授权开放，不由本场景代跑。插件不会自动开新会话、不会排队或转发，也不得改用命令行、DSH、Antigravity 或后台服务绕过。

## 本阶段只做只读查询

- 用户手动调用 `$codex-superworker:sw-conduct`、`status` 或直接描述想跑的任务时，先执行 `cycle list`，需要时再执行 `cycle current`、`plan` 等只读查询，把现有线与状态如实汇报。
- 不推进、不开机、不解除停点。向用户说明：本规划入口在本场景只用于只读查询（查看已有台账，含 `advance <cycle> --preview` 只读预览），落线、起跑、停点解除与接力在本场景未开放；规划写入、授权派发与受限整线推进只经规划入口按边界执行，不经本场景代跑。不要给出「已起跑 / 正在运行 / 等待下一棒」的声称。

## 上游语义（只读参考，不可执行）

- 上游手动入口用 `cycle list` + `cycle current` 识别 `running` / `waiting` / 无 cycle，再决定 `advance --cycle <id> --json` 或走开机。
- 上游开机要求图里已有就绪节点并染入新线：`cycle start <slug> --title ... --nodes <ids>`，随后 `advance --json`。
- 上游 `advance` 按排名钉住可用槽位（最多 `parallel` 个）、落地 prompt 与本轮 run 文档并交给执行器开新会话；有原生 opener 时当场开会话并结束本会话，无 opener 时返回 `spawn_error` 并交钥匙。
- 停点由节点 `mode`（如 `checkpoint`）与 `when_shelved` 实时推算；上游用 `dag approve` / `dag revive` 解除停点后再次 `advance`。这些操作在本阶段全部不执行；相关契约事实见 `conduct-state.md`。
