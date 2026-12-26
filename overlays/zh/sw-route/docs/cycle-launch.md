# 建线、校验、认领、授权派发与受限整线推进（Codex 规划入口适配）

> 本文件由同步脚本按 overlay 生成，替代上游同名文档中可执行的落线与起跑步骤；上游的只读语义仍保留在下方。

**Codex 规划入口开放规划面、一项授权交付与受限整线推进面，通道由节点路由的宿主词决定**：建线（`cycle create`）、建点与批量建点（`dag add`，含 `--from-file` 批量与 `--cycle` 出生染线）、连边（`dag depend`）、选型写入（`config set` 项目/线/节点层）、节点规格（`node docs`）与认领（`hold <node> --cycle <线名>`）可经唯一 `superworker` 工具执行；真实派发只在用户明确授权时开放——`dispatch <cycle>` 带 `authorize` 载荷（`{ "node": "<节点 id>" }`，点名恰好一个已认领节点）：路由在 `dsh` 或 `antigravity` 宿主时经共享引擎向对应的本机门牌派一单；路由在 `codex` 宿主（驱动宿主）时走两步桌面交付——第一次调用在正在运行的桌面上新建并命名一个聊天（尚无模型请求，共享服务须已广播创建事件），待用户确认侧栏可见后，同一行加裸旗标 `--visible` 才发出唯一一轮。自动起跑侧的 `cycle start`、`cycle add` 与上游引擎自身的无限制 `advance` 仍被入口拒绝；收尾（`handoff`、`settle`）只对桌面派发的节点、由被派聊天出示交付令牌时放行；插件不自动排队、不占位、不轮询，也不得改用命令行、其他宿主或后台服务绕过。

**受限整线推进面（与单节点 `authorize` 授权严格分开命名与校验）**：`cycle grant <cycle>` 以 `grant` 载荷签发一条线的唯一整线授权——逐节点点名 `host`/`model`(/`effort`)、并发上限（`maxConcurrent`）、可选派发预算（`maxDispatches`）与停手语义（`whenShelved`）；通配节点键、空 `nodes`、任何绕过人工门的字段（`visible`/`autoApprove`/`token`/`proxy` 等）与单节点 `{ node }` 形状一律拒绝，且每个未完成线节点都必须按引擎实时解析逐一显式覆盖，一处选型漂移即整体拒绝签发。`advance <cycle> --preview` 严格只读地读回「现在推进一波会做什么」（执行范围、并发、预算、费用归属、codex 人工门、待核对项与全部阻断原因）。`advance <cycle>` 在一份绑定本入口调度方 `codex-planning-entry` 的有效授权下恰好推进一波：按依赖与并发上限认领/派发计划内节点，回执只是接单回执，遇待核对（`in-flight`/`pending-check`/回执丢失）整线停手，绝不自动重发、不轮询——下一波永远是一次新的显式调用。`advance <cycle> --stop` 以 `grant` 载荷点名归属调度方随时撤销授权；绑定其他调度方（如桌面接力 `desktop-launcher-relay`）的授权由那个调度方运行与撤销，本入口只如实报告 `dispatcher-mismatch`。codex 路由的节点在这里也保持两步：一波只建聊天（`create-only`），侧栏可见确认与 `--visible` 唯一一轮仍归用户；`DSH_CONDUCT_SPAWN_DRY_RUN` 演练开关开启时真实推进拒绝。

## 本阶段可做

- 只读查询：`cycle list`、`cycle current`、`cycle show <cycle> <node>`、`plan --cycle <line>`（读图：上游 / 就绪项 / 下一步 / 阻塞原因）、`dag list`、`dag info <id>`、`dag context <id>`、`dag search <regex>`。
- 建线与染线：`cycle create <id> [--title <标题>]` 新开一条线；新节点用 `dag add ... --cycle <线名>`（单点或 `--from-file` 整批）在出生时染入该线，未染线节点保持 `unassigned`。把已有节点染入线（`cycle add`）未开放。
- 连边与规格：`dag depend <id> --on <依赖 id…>` 连边；`node docs`（工具的 `docs` 载荷）写各节点 `intention.md` / `spec.md`（仅未开跑节点）。
- 选型校验与发现：`cycle preflight`（按解析宿主分组校验可达性、显式模型门禁、模型与思考档位）、`hosts` 与 `hosts --models <host>`（先发现可达宿主，再只向点名宿主定向查询模型，不群发拉取）；选型写入用 `config set`（工作区层），交付目标宿主写 `dsh`、`antigravity`（本机门牌，Antigravity 必须选目录中的精确模型 ID，档位随 ID，不另设 effort）或 `codex`（桌面交付，须显式模型与思考档位）。
- 无副作用预演：`dispatch <cycle> --dry-run`（已认领时给出候选节点与模型/思考档位路由；未认领时只解释下一步或无可派项；不认领、不落盘、不开会话）与 `advance <cycle> --preview`（整线推进的只读预览：需要一份已存在的整线授权才有执行范围可读，没有授权时如实报告 `grant-missing`）。预演校验引擎选型，真实推进另核验授权、目标门牌和目录。
- 认领选中任务：`hold <node> --cycle <线名>` 把用户选中的节点钉到线上（同一写入会把节点染入线）；认领不开会话。一次授权只覆盖认领的那个任务，默认并行配置不会扩大它。
- 整线授权（用户明确要求时）：`cycle grant <cycle>` 带 `grant` 载荷签发整线授权（见上）。授权本身不派发任何东西——授权落在 `.superworker/meta/cycle-advance/grants/<cycle>.json` 并写审计行；想让本入口推进，`dispatcherId` 用 `codex-planning-entry`；想交给桌面接力自动推进，`dispatcherId` 用桌面接力自己的调度方 id。已有 active 授权拒绝覆盖；撤销后的授权须显式传 `supersedeRevoked: true` 才签发新 `grantId`。
- 受限整线推进（用户明确要求时）：`advance <cycle>` 每次调用恰好推进一波（见上）。这是唯一放开的「多节点按依赖推进」入口——仍只在本入口调度方名下的有效授权内、按授权点名选型运行；回执只是接单回执，完成与否以执行侧交单结算为准；遇回执丢失保持**待核对**，入口绝不重发、不清记录、不轮询。随时 `advance <cycle> --stop` 点名归属调度方撤销授权（接力方遇撤销即锁存停机）。
- 授权派发（用户明确要求时）：`dispatch <cycle>` 带 `authorize` 载荷（`{ "node": "<节点 id>" }`）把单个已认领节点按路由通道交付。`dsh` 和 `antigravity` 通道返回**接单回执**：门牌已开聊、会话已建。`codex` 通道（桌面交付）第一步返回**建会话回执**：聊天已建并命名（线程 id、名称、交付记录落在 `.superworker/meta/desktop-delivery/`），**尚无模型请求**；待用户确认侧栏可见后，重复同一行并加 `--visible` 发送唯一一轮（载有引擎启动提示、节点材料与已安装的指挥技能）。任务完成与否以执行侧的交单结算为准——桌面派发由被派聊天自己收尾：凭提示里的交付令牌经工具先 `handoff` 再 `settle`，一次授权只覆盖这一个节点。缺选型（宿主未选、宿主不被入口服务、Antigravity 缺目录模型，或桌面交付缺显式模型/档位）在创建前拒绝；回执不完整（超时/断连/丢回执）保持**待核对**，入口绝不自动重发、不重发轮次、不轮询，核对线索见 `.superworker/meta/<host>-dispatch-audit.jsonl`、桌面交付记录与 `plan` 的 `last_relay_fault`。
- 读回结果：结算归执行侧（DSH 和 Antigravity 各自交单、结算；桌面交付由被派聊天收尾）。规划端用 `plan`、`cycle show`、`session list`、`dag info` 与 `advance <cycle> --preview` 只读回看状态与结果，不得自行宣布完成，不得重复结算，也不因读回触发任何额外派单。
- 用户询问起跑、接力或交钥匙时：如实说明无授权自动起跑与自动接力未开放；单节点交付只在明确授权下进行，整线推进只在受限整线授权下进行；不要声称已经自动起跑或正在运行。

## 上游只读语义（起跑侧；自动起跑与接力不可在本阶段执行）

- 上游「落线」指 `cycle start` / `cycle create` 加 `cycle add`；本入口开放其中 `cycle create` 与出生染线，`cycle add` 与 `cycle start` 不开放。`cycle current` 的 `Node:` 只表示线当前握住的节点，不代表会话已经打开。
- 上游起跑有两条路径：默认 `advance --json` 按排名钉住可用槽位；点名节点则 `hold <node_id> --cycle <line>` 后 `dispatch <line>`。本入口保留第二条路径的单节点形状（`hold` + 带 `authorize` 的 `dispatch`），并去掉自动扩容：上游引擎 `advance` 的按并行配置批量钉住与开聊不开放（入口的 `advance` 是另一条路——整线授权 + 受限一波推进，见上文）。
- 上游若没有原生 opener 会返回 `spawn_error` 并给出「交钥匙」指令；本入口只交给节点选定的宿主，失败不改投。
