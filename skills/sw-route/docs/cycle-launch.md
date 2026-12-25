# 建线、校验与起跑（Codex 规划入口适配）

> 本文件由同步脚本按 overlay 生成，替代上游同名文档中可执行的落线与起跑步骤；上游的只读语义仍保留在下方。

**Codex 规划入口只开放规划面**：建线（`cycle create`）、建点与批量建点（`dag add`，含 `--from-file` 批量与 `--cycle` 出生染线）、连边（`dag depend`）、选型写入（`config set` 项目/线/节点层）与节点规格（`node docs`）可经唯一 `superworker` 工具执行；起跑侧的 `cycle start`、`cycle add`、`hold`、`dispatch`（真实派发）与 `advance` 仍全部被入口拒绝。插件不会开会话、排队、占位或转发，也不得改用命令行、DSH、Antigravity 或后台服务绕过。

## 本阶段可做

- 只读查询：`cycle list`、`cycle current`、`cycle show <cycle> <node>`、`plan --cycle <line>`（读图：上游 / 就绪项 / 下一步 / 阻塞原因）、`dag list`、`dag info <id>`、`dag context <id>`、`dag search <regex>`。
- 建线与染线：`cycle create <id> [--title <标题>]` 新开一条线；新节点用 `dag add ... --cycle <线名>`（单点或 `--from-file` 整批）在出生时染入该线，未染线节点保持 `unassigned`。把已有节点染入线（`cycle add`）未开放。
- 连边与规格：`dag depend <id> --on <依赖 id…>` 连边；`node docs`（工具的 `docs` 载荷）写各节点 `intention.md` / `spec.md`（仅未开跑节点）。
- 选型校验与发现：`cycle preflight`（按解析宿主分组校验可达性、显式模型门禁、模型与思考档位）、`hosts` 与 `hosts --models <host>`（先发现可达宿主，再只向点名宿主定向查询模型，不群发拉取）；选型写入用 `config set`（工作区层）。
- 无副作用预演：`dispatch <cycle> --dry-run`（已认领时给出候选节点与模型/思考档位路由；未认领时只解释下一步或无可派项；不认领、不落盘、不开会话）。
- 用户询问起跑、接力或交钥匙时：如实说明本阶段只到规划为止，起跑与交钥匙未开放；不要声称已经起跑或正在运行。

## 上游只读语义（起跑侧，不可在本阶段执行）

- 上游「落线」指 `cycle start` / `cycle create` 加 `cycle add`；本入口开放其中 `cycle create` 与出生染线，`cycle add` 与 `cycle start` 不开放。`cycle current` 的 `Node:` 只表示线当前握住的节点，不代表会话已经打开。
- 上游起跑有两条路径：默认 `advance --json` 按排名钉住可用槽位；点名节点则 `hold <node_id> --cycle <line>` 后 `dispatch <line>`。两者都会钉节点、落地 prompt / run 文档并交给执行器开会话。
- 上游若没有原生 opener 会返回 `spawn_error` 并给出「交钥匙」指令；本阶段没有这条路径：`advance` / `dispatch` 在入口即被拒绝，不写任何记录，也不开会话。
