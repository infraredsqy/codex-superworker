# 建线、校验、认领与授权派发（Codex 规划入口适配）

> 本文件由同步脚本按 overlay 生成，替代上游同名文档中可执行的落线与起跑步骤；上游的只读语义仍保留在下方。

**Codex 规划入口开放规划面与一项授权交付**：建线（`cycle create`）、建点与批量建点（`dag add`，含 `--from-file` 批量与 `--cycle` 出生染线）、连边（`dag depend`）、选型写入（`config set` 项目/线/节点层）、节点规格（`node docs`）与认领（`hold <node> --cycle <线名>`）可经唯一 `superworker` 工具执行；真实派发只在用户明确授权时开放——`dispatch <cycle>` 带 `authorize` 载荷（`{ "node": "<节点 id>" }`，点名恰好一个已认领节点）经共享引擎与 DSH 执行器向本机 DSH 门牌派一单。自动起跑侧的 `cycle start`、`cycle add`、`advance` 与收尾接力（`settle`、`handoff`）仍全部被入口拒绝；插件不自动开会话、不排队、不占位、不轮询，也不得改用命令行、Antigravity 或后台服务绕过。

## 本阶段可做

- 只读查询：`cycle list`、`cycle current`、`cycle show <cycle> <node>`、`plan --cycle <line>`（读图：上游 / 就绪项 / 下一步 / 阻塞原因）、`dag list`、`dag info <id>`、`dag context <id>`、`dag search <regex>`。
- 建线与染线：`cycle create <id> [--title <标题>]` 新开一条线；新节点用 `dag add ... --cycle <线名>`（单点或 `--from-file` 整批）在出生时染入该线，未染线节点保持 `unassigned`。把已有节点染入线（`cycle add`）未开放。
- 连边与规格：`dag depend <id> --on <依赖 id…>` 连边；`node docs`（工具的 `docs` 载荷）写各节点 `intention.md` / `spec.md`（仅未开跑节点）。
- 选型校验与发现：`cycle preflight`（按解析宿主分组校验可达性、显式模型门禁、模型与思考档位）、`hosts` 与 `hosts --models <host>`（先发现可达宿主，再只向点名宿主定向查询模型，不群发拉取）；选型写入用 `config set`（工作区层），交付目标宿主写 `dsh`。
- 无副作用预演：`dispatch <cycle> --dry-run`（已认领时给出候选节点与模型/思考档位路由；未认领时只解释下一步或无可派项；不认领、不落盘、不开会话）。预演与真实派发同一套门禁：宿主 `dsh`、显式模型门禁与档位判定同源。
- 认领选中任务：`hold <node> --cycle <线名>` 把用户选中的节点钉到线上（同一写入会把节点染入线）；认领不开会话。一次授权只覆盖认领的那个任务，默认并行配置不会扩大它。
- 授权派发（用户明确要求时）：`dispatch <cycle>` 带 `authorize` 载荷（`{ "node": "<节点 id>" }`）派单个已认领节点到本机 DSH 门牌。返回**接单回执**：宿主已开聊、会话已建；任务完成与否以执行宿主的交单结算为准。缺选型（宿主未选或尚未选到 `dsh`、门牌要求显式模型而模型空缺）在派发前拒绝；回执不完整（超时/断连/丢回执）保持**待核对**，入口绝不自动重发、不轮询，核对线索见工作区台账 `.superworker/meta/dsh-dispatch-audit.jsonl` 与 `plan` 的 `last_relay_fault`。
- 读回结果：结算归执行宿主（DSH 侧交单、结算）。规划端用 `plan`、`cycle show`、`session list`、`dag info` 只读回看状态与结果，不得自行宣布完成，不得重复结算，也不因读回触发任何额外派单。
- 用户询问起跑、接力或交钥匙时：如实说明自动起跑与接力未开放，DSH 单节点交付只在明确授权下进行；不要声称已经自动起跑或正在运行。

## 上游只读语义（起跑侧；自动起跑与接力不可在本阶段执行）

- 上游「落线」指 `cycle start` / `cycle create` 加 `cycle add`；本入口开放其中 `cycle create` 与出生染线，`cycle add` 与 `cycle start` 不开放。`cycle current` 的 `Node:` 只表示线当前握住的节点，不代表会话已经打开。
- 上游起跑有两条路径：默认 `advance --json` 按排名钉住可用槽位；点名节点则 `hold <node_id> --cycle <line>` 后 `dispatch <line>`。本入口保留第二条路径的单节点形状（`hold` + 带 `authorize` 的 `dispatch`），并去掉自动扩容：`advance` 的按并行配置批量钉住与开聊不开放。
- 上游若没有原生 opener 会返回 `spawn_error` 并给出「交钥匙」指令；本入口的 opener 是 DSH 执行器：只向本机 DSH 门牌派单，其他宿主（Antigravity、驱动宿主 Codex）不派、不转发。
