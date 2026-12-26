# Codex SuperWorker

SuperWorker 的 Codex 本地插件。它把 DSH 引擎与插件（`vendor/superworker-core/`）、适配后的技能（`skills/`）、单工具 MCP（工具名 `superworker`）、随桌面启停的共享启动器（`launcher/`）、用户级可逆安装器（`install/`）与只读环境诊断（`diagnostics/`）打在一起；运行时不依赖 Python、Antigravity、DSH 服务或开发机上的其他工程。

> **想直接安装、诊断或卸载？** 无需了解开发细节，直接看唯一详细指南 [INSTALL.md](INSTALL.md)（Agent 入口路标见 [AGENTS.md](AGENTS.md)）。

## 用户速览（安装前先看这 5 件事）

1. **能做什么**：在 Codex 里做规划查询与规划写入（建线、建点、连边、节点文档、选型）、认领选中任务，并在你明确授权后一次派发一个节点（`dsh` 和 `antigravity` 各交本机对应宿主，`codex` 路线在你确认可见后往共享桌面聊天发唯一一轮）；也可以先 `cycle grant` 给一条线签发整线授权，再由 `advance <cycle>` 每次调用按依赖推进一波（codex 节点仍只建聊天，可见确认归你）；当前不自动起跑、不自动重发，没有授权的整线推进一律拒绝。派发与推进的执行会消耗**对应目标宿主**的模型配额；诊断、预览与 `--dry-run` 不消耗额度。
2. **要改变哪个启动入口**：安装器**不会修改或删除你原来的 Codex 桌面入口**，只对原入口做只读校验，然后在用户目录下新建一个专属的共享入口（Windows 为开始菜单 `SuperWorker Desktop.lnk`）。普通入口依然保留规划、DSH、Antigravity 和桌面原生 `codex_app` 工具；需要从 Codex 桌面派单时，从自建的共享入口打开。
3. **何时需要本人在场**：
   - 安装、升级（含 Windows 一次性退出后升级/重开）、卸载前，确认预览列出的安装路径、权限影响、现有入口引用、配额影响与任何阻断原因（以及是否同意 `--purge-drift` 清理用户改动；`--after-exit` 不接受 `--purge-drift`）；
   - 桌面派发前，在侧栏亲眼确认新聊天已经出现（**可见确认**，然后才同意加 `--visible` 发送唯一一轮；`dsh` / `antigravity` 通道不用 `--visible`）；
   - 运行期间出现工作区审批弹窗时，由你亲自决定接受或拒绝（**执行审批**，Agent 绝不代批）；
   - 诊断报「进行中的轮次」时，单次快照无法区分正常推进、等待审批与已停滞——先回原聊天确认，**确认前不要中断、退出或重装**；
   - 遇到真正的连接身份不匹配（`codexHome` 或服务 PID 不符）、版本变化、旧连接、切换中断或原入口变化时，决定重开、恢复或人工处理。
4. **完整退出与升级有什么影响**：最小化、关窗留在托盘、连接暂断、派发端退出或 MCP 重启都**不会**结束本次共享服务。只有桌面主进程**真正退出**时，启动器才回收本次专属服务与连接桥——这**可能打断正在执行的任务**，重新打开后只能按可用历史核对，不能保证任务仍在运行。升级、卸载和恢复原入口必须等桌面完全退出后再进行；Windows 上如需“退出后自动完成一次升级并可选重开共享入口”，可显式选用 `--after-exit`（详见 [INSTALL.md](INSTALL.md) 第 9 节），期间如果你先手动重开了普通入口或共享入口，编排器会保留现有窗口、绝不强杀。另外，**确认安装版本/插件注册正常**与**确认实际连接建立**是两件事，升级或重开后应分别核对。
5. **怎样用一句话委托 Agent 安装或升级**（复制下面这句话发给没有开发背景的 Agent）：

> 请只使用当前发布件目录，先阅读 `AGENTS.md` 和 `INSTALL.md`；跑一次诊断样例冒烟和 `install/install.mjs preview --json`，把将创建或替换的文件/入口、权限影响、原入口校验、配额影响和所有阻断原因发给我，等我确认后再安装或升级。全程不要修改原桌面入口、不要静默提权、不要强杀桌面，也不要替我确认侧栏可见、审批任何命令或在回执不明时自动重发。

## 平台与当前验证边界

- **Windows**：已完成模拟与隔离 CLI 实测（共享启动器、私有 ACL 与中继、用户级安装/升级/一次性退出后升级与重开/中断恢复/卸载、只读诊断与活跃轮次保守提示）；**真实日常桌面 GUI 的双击启动链、托盘、侧栏可见确认与审批弹窗仍待现场验收**。共享模式下桌面原生 `codex_app` 工具不可用，普通入口保留该能力。
- **macOS / Linux**：仅完成公共层/样例形态的模拟与单元测试（WSL2 仅验证公共层与服务协议）；**未完成原生桌面验收，尚未交付硬杀启动器时的作业对象等价物，直连适配器尚未向启动器报告对端到达，且不支持 `--after-exit` / `--reopen-shared` / `--reopen-only`**。

完整平台矩阵、已知限制、实测诊断输出与恢复步骤见 [INSTALL.md](INSTALL.md)。

## 当前能做什么、不能做什么（规划面）

- **规划读回**：帮助、工作区识别（`version` / `doctor`）、规划查询与选型（`plan`、`dag list/info/context/search/open/validate/help`、`cycle list/current/show/preflight`、`config list/get/describe`、`session list/show`、`instruction list`、`spark list`）、宿主与模型发现（`hosts` 先发现可达宿主、`hosts --models <host>` 只向点名宿主定向查询模型，从不群发拉取），以及无副作用的派发预演（`dispatch <cycle> --dry-run`：不认领、不落盘、不开会话）与整线推进的只读预览（`advance <cycle> --preview`：读回「现在推进一波会做什么」，同样零写入；无授权时如实报告 `grant-missing`，授权属其他调度方时如实报告 `dispatcher-mismatch`）。帮助请求只对这套开放词/子词开放：帮助页顶部先给出当前允许清单与禁用声明，下方随包上游帮助原文仅作只读参照（`node docs`、`advance`、`cycle grant` 三个插件自著词回各自的插件帮助页）。`cwd` 请传含 `.superworker` 的工作区根目录绝对路径（linked worktree 会解析回主树）。遇到缺失、相对路径、不存在的目录，或当前目录没有 `.superworker` 台账，工具会明确报错，并拒绝改去读用户目录或其他仓库。`--project` 只接受与 `cwd` 相同的路径（或 linked worktree 解析回的主树根）。
- **规划写入（只作用于 cwd 选定的工作区）**：建线 `cycle create <id> [--title]`；建点与批量建点 `dag add`（单点，或 `--from-file <批量.json>` 一次整批：`ref`/`title`/`mode`/`weight`/`depends_on`/`config`，任一行非法整批拒绝；`--cycle <线名>` 出生染线）；连边 `dag depend <id> --on <依赖 id…>`；选型写入 `config set <键> <值>`（仅项目 / `--cycle <id>` / `--node <id>` 层；`--global` 写用户主目录，一律拒绝；`--host` 与 `--effort` 指定宿主与思考档位）；节点意图与规格 `node docs`（插件辅助词：`docs` 载荷按节点 id 写 `.superworker/nodes/<id>/intention.md` 与 `spec.md`，仅未开跑节点，坏 id 整次拒绝）；认领选中任务 `hold <node> --cycle <线名>`（把用户选中的节点钉到线上，不开会话）；整线授权 `cycle grant <cycle>`（以 `grant` 载荷签发一条线的唯一授权，见下一节）。`--from-file` 批量文件必须是选定工作区内的绝对路径（`.superworker/meta/batch/` 是上游约定的临时位置）；写在 `docs` 载荷里的内容只落节点文档，不碰台账其他文件。
- **授权派发（用户明确要求时，通道由节点路由的宿主词决定）**：`dispatch <cycle>` 带 `authorize` 载荷（`{ "node": "<节点 id>" }`，点名恰好一个已认领节点）。一次授权只覆盖点名的一个节点：默认并行配置与其他就绪节点都不会被捎带派发。`dsh` 路由经共享引擎的认领、材料与 DSH 执行器（`mcp/dsh/`）把这一单交给本机 DSH 入站门牌，缺选型在认领前拒绝，门牌要求显式模型而模型空缺在发单前拒绝。`antigravity` 交给本机 Antigravity 插件，显式选目录中的模型 ID，详见 [Antigravity 派单](docs/antigravity-dispatch.md)。`codex` 路由（驱动宿主）走**两步桌面交付**（`mcp/desktop/executor.mjs`，详见 [docs/desktop-session.md](docs/desktop-session.md)）：第一次调用经目标核验（工作区/仓库/工作树关联、桌面项目唯一命中、显式模型+档位、已安装指挥技能 `codex-superworker:sw-conduct`）在正在运行的桌面上新建并命名一个聊天并落交付记录——**尚无模型请求**；待用户确认侧栏可见后，同一行加裸旗标 `--visible` 才发出唯一一轮（引擎启动材料原文 + 交付令牌 + 显式技能元素），轮次 id 确认即回执。回执都只是**接单回执**：完成与否以执行侧的交单结算为准；回执不完整保持**待核对**（外部宿主线索在 `.superworker/meta/<host>-dispatch-audit.jsonl`，桌面线索在 `.superworker/meta/desktop-delivery/`，`plan` 的 `last_relay_fault` 各宿主通用），入口绝不自动重发、不重发轮次、不轮询，再次派发永远是新的显式授权。发送后断线、关闭到托盘或退出派发客户端不会主动中断任务。桌面主进程完全退出会回收本次服务，可能中断在途任务。桌面派发节点的收尾是唯一放开的结算：`handoff`/`settle` 只在携带 `delivery` 载荷（`{ "token": "<交付令牌>" }`，被派聊天提示里收到的那个，入口对照交付记录核验哈希）时放行，且只限它自己那个节点；无令牌、错令牌、其他节点一律拒绝，规划端经 `plan`、`cycle show`、`session list`、`dag info` 只读回看，不自行宣布完成、不重复结算。DSH 通道详见 [docs/dsh-dispatch.md](docs/dsh-dispatch.md)。
- **整线授权与受限整线推进（用户明确要求时；与单节点 `authorize` 授权严格分开命名与校验）**：`cycle grant <cycle>` 以 `grant` 载荷签发一条线的唯一整线授权——`dispatcherId`（归属调度方，如本入口的 `codex-planning-entry` 或桌面接力的 `desktop-launcher-relay`）、`nodes`（线内每个未完成节点显式点名 `host`/`model`(/`effort`)）、`maxConcurrent`、可选 `maxDispatches`/`whenShelved`/`expiresAt`；通配节点键、空 `nodes`、任何绕过人工门的字段（`visible`/`autoApprove`/`token`/`proxy` 等）与单节点 `{ node }` 形状一律拒绝，选型与引擎实时解析不一致即整体拒绝签发。授权落在 `.superworker/meta/cycle-advance/grants/<cycle>.json` 并写审计行（[契约说明](docs/cycle-advance-contract.md)）。`advance <cycle> --preview` 只读读回一波授权推进的执行范围、并发、预算、费用归属、codex 人工门、待核对项与全部阻断原因。`advance <cycle>` 在绑定 `codex-planning-entry` 的有效授权下每次调用恰好推进一波：按依赖与并发上限认领/派发，回执只是接单回执，遇回执丢失/`pending-check` 整线停手，绝不自动重发、不轮询——下一波永远是一次新的显式调用。`advance <cycle> --stop` 以 `grant` 载荷点名归属调度方随时撤销授权（桌面授权由启动器运行，本入口可以点名撤销，不能替它推进）。codex 路由的节点在这里也保持两步：一波只建聊天，侧栏可见确认与 `--visible` 唯一一轮仍归你；`DSH_CONDUCT_SPAWN_DRY_RUN` 开启时真实推进拒绝。
- **宿主与模型发现的边界**：发现读各宿主门牌目录（统一目录按字段识别，任何宿主名都可加入；另兼容 DSH 旧门牌目录与 Antigravity sidecar 发现文件），驱动宿主 `codex` 在本机解析得到 Codex 可执行文件时作为无门牌的驱动行出现，其模型目录读本机真实 Codex 环境（`codex app-server` 的 `model/list`，有界、短缓存，不建线程不开会话）。目录读数完整呈现可选清单：`model/list` 的隐藏项逐条带 `hidden` 标记并单列 `hiddenModels`/`selectableModels`（隐藏的模型仍在目录里参与判定，只是不进可选清单），读数还带 `catalogSource`（`default-user-home` 或 `custom-home` 及其配置目录路径），分页按游标读完所有页才报 `complete: true`——页出错或超过页数上限时如实按不完整降级并说明原因；`--json` 输出携带这些字段。宿主门牌自带声明 `antigravity`（AG 门牌约定字）时，`provider/model` 路由按 AG 自己的拆前缀规则识别到它服务的裸名条目（整词精确匹配优先、同名不同供应商不串用、模型与思考档位共用同一解析结果、未声明档位视为未确认）；未作此声明的门牌与驱动宿主一律整词判定。`cycle preflight` 对要求显式模型的宿主逐节点点名缺选型阻断（逐节点 `model-unselected`），预演与真实派发前的只读资格判定同源（随包引擎的 `dispatchReadinessOf`：`ready` 与 `material` 分开，`blocked` 含计划拒绝与已启动两类）。解析不到 Codex 时 `codex` 不列入在线宿主，`hosts --models codex` 会明确拒绝而不是猜一个目录，目录读不出时也如实降级并说明原因。宿主与模型清单只是规划读数：列得出模型不代表已具备执行能力，结果不包含任何门牌凭证。
- **桌面自动接力**需先按[启动器说明](docs/desktop-launcher.md)选择监听工作区和管线。本次共享入口启动后，给 `desktop-launcher-relay` 授权可能立即派单。完全退出后须重新授权。
- **跨宿主边界**。两种整线推进都要求外部目标声明 `execute-only-v1`，以保证只有 Codex 负责推进。现有 DSH、Antigravity 插件尚未提供此能力，遇 `manual-handoff` 会在该宿主开单前停止。用户可单独授权原有的单节点派单及外部原生接力。
- **明确拒绝**：自动起跑、无授权推进、接力与超范围收尾——`init`、`register`、`migrate`、上游引擎自身的无限制 `advance` 与无授权推进（入口的 `advance` 只开放受限三面，且整线授权下的真实推进遇打开的 `DSH_CONDUCT_SPAWN_DRY_RUN` 演练开关同样拒绝）、无 `authorize` 授权载荷的 `dispatch`（真实派发必须带载荷点名一个已认领节点；预演旗标拼错或写成 `--dry-run=true` 也按真实派发拒绝，真实派发行与真实推进行/停止单上的帮助旗标同样拒绝），以及两类伪预演——预演旗标被取值选项吞作值（如 `dispatch demo --model --dry-run`，选项缺值）或出现在选项终止符 `--` 之后（此时它只是位置参数），都在入口按解析结果直接拒绝并说明原因；不带/错带 `delivery` 令牌的 `handoff`、`settle`（桌面派发节点收尾是唯一例外），`clean-temp`、`merge-ledger`、`roster`、`issue`、`doctor --fix`、`config unset` 与 `config set --global`，以及图手术与线维护写入（`dag update/rm/split/status/approve/revive/undepend`、`cycle start/add/pause/resume/rename/close/retry/rm`、`instruction add/resolve/rm/revive`、`spark add/promote/done/drop` 等）同样拒绝。拒绝只看词/子词是否在开放清单，`help:true`、末尾 `--help`/`-h` 或把 `--help` 写在取值选项之后都不会放行；对未开放词/子词请求帮助同样被拒绝。把 `docs` 写载荷混进非 `node docs` 的调用按「夹带写入」拒绝，把 `authorize` 载荷混进非真实派发的调用按「夹带授权」拒绝，把 `delivery` 令牌混进非 `handoff`/`settle` 的调用按「夹带凭据」拒绝，把 `grant` 载荷混进非 `cycle grant`（签发）/`advance --stop`（撤销）的调用按「夹带整线授权」拒绝。拒绝发生在本进程调用引擎之前：不改台账、不占位、不开会话、不排队、不向 Antigravity 或任何后台转发。
- **留给后续**：更多宿主的跨端派发与图分叉；桌面接力的启用见 [docs/desktop-launcher.md](docs/desktop-launcher.md)（启动器 `config.relay` 显式选择加入，随桌面启停、遇停点锁存）；桌面交付的可见性与停止语义等实机验证项见 [docs/desktop-session.md](docs/desktop-session.md)。本阶段不要用命令行、直接调引擎或其他宿主绕过限制。
- 技能里的起跑、接力、派 subagent、执行循环、提交与推送说明已按规划面边界脚本化改写：`sw-route`、`sw-conduct` 的 `SKILL.md` 与其他 15 份直接引用的动作/参考文档中，命中动作规则（起跑/派发/执行循环/提交推送等命令词与祈使句，规则见差异文档）的行就地标记为上游语义；规划面写入（建线、建点、连边、节点规格、选型）在 `sw-route` 文档中改为「经唯一工具执行」的现行说明。两份 `SKILL.md` 另有顶部边界与锚点补丁；其他 15 份文档在标题后带全文限定说明，无论该行是否带标记——sw-route 的三份参考文档写明只有规划面（只读查询与预演 + 规划写入）经唯一工具执行、其余上游指令一律不得执行，其余 12 份仍规定全文所有上游写入（含报告落盘）、建点/改图、派 subagent、执行循环与提交推送一律不得执行；不得用原生 subagent、git 提交或推送代跑。上游只读事实保留，`vendor/` 下的完整激活指南逐字节保留。差异清单见 [docs/host-differences.md](docs/host-differences.md)。

## 安装与在 Codex 中显式引用 `sw-route`

> **完整安装、诊断、升级、回滚与卸载步骤**（含预检、原入口保护、权限与路径约束、实测诊断输出和平台限制）请统一以 [INSTALL.md](INSTALL.md) 为准。下方仅列纯插件注册与显式调用技能的速查。

要求：Node.js 26+（实测 `v26.15.0`）；支持本地插件的 Codex CLI（实测 `codex-cli 0.180.0-alpha.5.1`）。仓库根（或在源码检出里用 `scripts/pack.mjs --out <目录>` 打出的独立目录）本身既是插件根，也是本地 marketplace 根。

```pwsh
# 把 <插件目录> 换成本仓库检出根或打包产物目录的绝对路径
codex plugin marketplace add <插件目录>
codex plugin add codex-superworker@superworker-local
codex plugin list --marketplace superworker-local --json    # installed=true, enabled=true
```

安装后 Codex 把插件技能列为带命名空间的名称 `codex-superworker:<技能名>`（例如 `codex-superworker:sw-route`），`skills/list` 返回的 `name` 与模型可见提示词里的技能清单都是这个名称。

**显式引用 sw-route 的可复现方法**：

1. 在 Codex 对话输入框键入 `$` 调出技能选择器（或 `/skills` 列表），选择 `codex-superworker:sw-route`；它会插入带插件前缀的完整名称 `$codex-superworker:sw-route`。请保留这个限定名；上游 DSH 的 `/sw-route` 斜杠写法在 Codex 里不适用。
2. 后面写规划请求，例如：`$codex-superworker:sw-route 查看当前依赖图，然后把这几件事整理成一条线（先给我方案确认）`。
3. 本阶段 `sw-route` 可以经唯一工具完成规划写入（建线、建点/批量建点、连边、节点意图/规格、宿主与模型选型）、`hold` 认领、用户明确授权的单节点派发（按节点路由宿主词分别走 `dsh`、[Antigravity](docs/antigravity-dispatch.md) 或两步 `codex` 桌面交付，接单回执 ≠ 完成结算，不自动重发）与整线授权 `cycle grant` 下的受限推进 `advance <cycle>`；自动起跑（`cycle start`/`cycle add`）与非交付令牌收尾会被入口明确拒绝并如实告知，这不是技能未加载。

在源码检出根运行 `node tests/codex-isolated-acceptance.mjs` 会把打包产物装进一次性 `CODEX_HOME`，用真实 Codex 的插件目录、技能清单、`mcpServerStatus/list` 与 `mcpServer/tool/call` 验证 `codex-superworker:sw-route` 已识别且唯一工具 `superworker` 可调用，并在隔离工程里走通规划写入（建线、批量建点、连边、节点文档、选型）与读回；`hold` 认领与授权门经真实 Codex 验证——`hold` 写入生效，不带 `authorize` 载荷的真实派发在策略层被拒（不触任何门牌，可证未派单；经真 Codex 的授权派发刻意不跑，以免命中开发者本机真实 DSH 门牌）；对打包件自身的入口在进程内驱动，由隔离 DSH 替身接单并走完替身侧交单、结算与读回。该验收入口只在源码检出里提供；`scripts/pack.mjs` 打出的发布件目录不含 `tests/`。

## 单一 `superworker` 工具

输入字段：`word`（词）、`args`（余下行，字符串数组）、`help`（`true` 查开放索引/开放词或子词的帮助页；对未开放词/子词的帮助请求也会被拒绝）、`cwd`（工作区根绝对路径；`help` 与 `version` 与 `hosts` 可省略）、`authorize`（仅 `word:"dispatch"` 且无 `--dry-run` 时：`{ "node": "<节点 id>" }`，点名恰好一个已认领节点，一次授权只覆盖这一个节点）、`docs`（仅 `word:"node", args:["docs"]` 时必填：节点 id → `{ "intention"?, "spec"? }` 非空 Markdown 正文）、`delivery`（仅 `word:"handoff"` 或 `word:"settle"`：`{ "token": "<交付令牌>" }`，被派聊天提示里收到的交付令牌，入口对照工作区交付记录核验后放行该节点自己的收尾）、`grant`（仅 `word:"cycle", args:["grant", "<cycle>"]` 签发或 `word:"advance", args:["<cycle>", "--stop"]` 撤销：整线授权载荷，与单节点 `authorize` 严格分开）。例如 `{ "help": true }`、`{ "word": "dag", "args": ["list"], "cwd": "C:/path/to/project" }`、`{ "word": "plan", "cwd": "..." }`、`{ "word": "hosts", "args": ["--models", "dsh"], "cwd": "..." }`（先 `hosts` 看可达宿主，再点名查询）、`{ "word": "cycle", "args": ["preflight", "<cycle>"], "cwd": "..." }`（选型校验）、`{ "word": "dispatch", "args": ["<cycle>", "--dry-run"], "cwd": "..." }`（派发预演）、`{ "word": "hold", "args": ["<节点 id>", "--cycle", "<线名>"], "cwd": "..." }`（认领选中任务）、`{ "word": "dispatch", "args": ["<cycle>"], "cwd": "...", "authorize": { "node": "<节点 id>" } }`（授权派发：`dsh` 与 `antigravity` 经各自的本机门牌返回接单回执；`codex` 路由建桌面聊天返回建会话回执，尚无模型请求）、`{ "word": "dispatch", "args": ["<cycle>", "--visible"], "cwd": "...", "authorize": { "node": "<节点 id>" } }`（桌面交付第二步：用户确认侧栏可见后发送唯一一轮，返回轮次回执）、`{ "word": "handoff", "args": ["<线名>", "<节点 id>", "completed", "-s", "<一句话>", "-o", "{...}"], "cwd": "...", "delivery": { "token": "..." } }` 与 `{ "word": "settle", "args": ["<节点 id>", "--json"], "cwd": "...", "delivery": { "token": "..." } }`（桌面派发节点自己的收尾，令牌门放行）、`{ "word": "cycle", "args": ["create", "<线名>"], "cwd": "..." }`（建线）、`{ "word": "dag", "args": ["add", "--from-file", "<工作区内绝对路径>", "--cycle", "<线名>"], "cwd": "..." }`（批量建点并出生染线）、`{ "word": "dag", "args": ["depend", "<id>", "--on", "<上游 id>"], "cwd": "..." }`（连边）、`{ "word": "config", "args": ["set", "model", "<provider/model>", "--node", "<id>", "--host", "<宿主>", "--effort", "<档位>"], "cwd": "..." }`（指定宿主与模型档位）、`{ "word": "node", "args": ["docs"], "cwd": "...", "docs": { "<节点 id>": { "intention": "...", "spec": "..." } } }`（编制节点意图与规格）、`{ "word": "advance", "args": ["<cycle>", "--preview"], "cwd": "..." }`（整线推进只读预览）、`{ "word": "cycle", "args": ["grant", "<cycle>"], "cwd": "...", "grant": { "dispatcherId": "codex-planning-entry", "nodes": { "<节点 id>": { "host": "dsh", "model": "<provider/model>" } }, "maxConcurrent": 2 } }`（签发手动整线授权。撤销后的授权加 `"supersedeRevoked": true` 才签发新 `grantId`）、`{ "word": "advance", "args": ["<cycle>"], "cwd": "..." }`（在绑定 `codex-planning-entry` 的有效授权下推进一波；回执只是接单回执，遇待核对停手）、`{ "word": "advance", "args": ["<cycle>", "--stop"], "cwd": "...", "grant": { "dispatcherId": "codex-planning-entry", "reason": "用户要求停止" } }`（点名归属调度方撤销整线授权）。帮助结果以「Codex 规划入口帮助」声明开头（列明开放的读回/规划写词/授权派发/整线授权与受限推进/交付凭据收尾与一律拒绝的接力动作），随后附上游引擎帮助原文作只读参照（`node docs`、`advance`、`cycle grant` 回各自的插件页）；对无 `authorize` 载荷的真实派发、无 `delivery` 令牌的收尾、无 `grant` 载荷的签发/撤销、`dag update` 等未开放词/子词即使带 `help:true` 或 `--help`/`-h` 也返回拒绝错误（`isError: true`）且不改动任何文件。错误统一以工具错误文本返回（`isError: true`）。

## 同步、校验、打包

> **以下命令仅在源码检出根执行**：`scripts/pack.mjs` 产物只含安装与运行时文件，不含 `scripts/`、`tests/`、`overlays/`、`package.json`。在打包出的独立目录里请只按上面的安装步骤使用 Codex 插件；发布件的加载与调用验证由隔离测试自行打包完成。

只有同步时需要上游 `dsh-superworker` 检出（只读：不构建、不改写上游）。

```pwsh
# 占位符换成实际绝对路径：上游 dsh-superworker 检出（只读）与隔离的发布目录
$upstream = 'C:/path/to/dsh-superworker'
$out = 'C:/path/to/isolated/codex-superworker'
node scripts/sync.mjs --upstream $upstream --lang zh
node scripts/sync.mjs --upstream $upstream --lang zh --check   # 缺件/改动/多余文件检查
node scripts/verify.mjs                                        # 离线核对 sync-manifest.json
node scripts/pack.mjs --out $out                               # 打独立发布目录
```

- `--upstream` 可指定任意含 `packages/superworker-core` 的路径（Windows、空格路径与 linked Git worktree 均可）；缺省为仓库同级 `../dsh-superworker`，也可用 `SW_UPSTREAM_DIR`。`--lang zh|en` 默认 `zh`；`--root <dir>` 可把生成物写到别处做对照。
- 同一上游重复同步的受管文件逐字节一致；`sync-manifest.json` 记录上游版本/commit、每个受管文件的 `origin`、大小、sha256、类型与实际应用的 `adaptations`，以及 overlay 来源哈希。`verify` 缺件/篡改/多余文件会失败并列出路径。
- 生成物（`vendor/superworker-core/`、`skills/`、`sync-manifest.json`）不要手改；差异只改 `scripts/host-adaptation.mjs` 或 `overlays/<lang>/` 后重跑同步。上游锚点文本变化时同步会报出补丁 id 并拒绝写入。
- **文件安全**：`pack.mjs` 绝不整目录递归删除——全新目录才创建，已存在的目录要么为空、要么必须是本插件自己的既有打包产物（有本插件的 `sync-manifest.json`，且盘上每个文件与每个顶层目录都有归属：陌生文件与陌生顶层目录——即使是空目录——都按名拒绝），否则拒绝并原样保留；既有的归属内容只按顶层归属条目清理，软链接/junction 目标目录一律拒绝。`sync.mjs` 在清空目标根下 `vendor/superworker-core/`、`skills/` 前同样校验目标根与受管目录的归属与规范路径：目标根或受管目录本身是软链接，或受管目录里出现不属于本次同步的文件（既不在既有 `sync-manifest.json`、也不在待写清单里）时，同步拒绝并原样保留这些文件；拒绝发生在任何删除之前，正常重复生成不受影响。

## 测试

> **以下命令仅在源码检出根执行**：`npm test` 与 `npm run test:codex` 依赖源码检出里的 `package.json`、`tests/` 与 `scripts/`；`scripts/pack.mjs` 产物只含安装与运行时文件，不含 `scripts/`、`tests/`、`overlays/`、`package.json`，在发布件目录里不能运行这些测试命令。

```pwsh
npm test             # 快档：同步/溯源/缺件、MCP 帮助与查询对照 DSH、错误边界、拒绝副作用、宿主差异、规划面（读图/规划写入/宿主模型发现/选型/预演对照共享引擎）、DSH 适配器专项与授权派发端到端（含四类失败场景）、桌面交付入口专项（进程内假服务，两步门与令牌收尾）
npm run test:installed   # Windows 隔离安装、启动、插件缓存派单和卸载。使用替身桌面与模拟模型
npm run test:codex   # 独立入口：隔离真实 Codex 加载打包件并调用唯一 superworker 工具（含打包件入口的授权派发到隔离替身、桌面交付端到端：隔离共享服务 + 模拟启动记录、模型与桌面，被派聊天经自己的插件 MCP 进程读材料、修失败测试、复跑、留痕并凭交付令牌 handoff+settle）
```

`npm test` 不启动 Codex、不联网、不改用户配置；测试样本都在系统临时目录生成并在结束时清理。上游不在默认同级位置时设 `SW_UPSTREAM_DIR`。`test:codex` 可用 `SW_CODEX_EXE` 指定 Codex 可执行文件、`SW_ISOLATION_ROOT` 指定隔离父目录、`--evidence <file>` 导出完整证据 JSON。验收不依赖本机登录态（插件/技能/MCP 清单与 `mcpServer/tool/call` 均无需登录）；实际模型对话中的技能激活仍属独立桌面/账号验证范围。实测命令、计数与耗时见节点报告。

桌面共享启动器（`launcher/`）、安装器全档（`install/`）与环境诊断（`diagnostics/`）的专项不在 `npm test` 内（安装器快档已纳入 `npm test`），单独复跑命令与实测覆盖见 [docs/desktop-launcher.md](docs/desktop-launcher.md)、[docs/install.md](docs/install.md) 与 [diagnostics/README.md](diagnostics/README.md)。

## 目录

`scripts/pack.mjs` 产物（发布件）目前携带以下安装与运行时文件：

- `plugin.json`、`mcp.json`、`.agents/plugins/marketplace.json`：可移植插件清单、单工具 MCP 声明与本地 marketplace。
- `mcp/superworker-mcp.mjs`：Node stdio MCP 服务器（规划入口：读回与规划写白名单、授权派发按宿主词路由、桌面交付两步门与交付凭据收尾、整线授权与受限整线推进门、拒绝策略）；`mcp/cycle-advance.mjs`：整线授权与原子推进模块（授权签发/撤销、只读预览、单波原子推进、认领与审计台账，见 [docs/cycle-advance-contract.md](docs/cycle-advance-contract.md)）；`mcp/relay-executor.mjs`：整线推进的按宿主词路由执行器；`mcp/dsh/`：DSH 本机派单适配器（门牌记录、环回请求缝、`createDshDispatch`/`createDshExecutor`，见 [docs/dsh-dispatch.md](docs/dsh-dispatch.md)）；`mcp/desktop/`：桌面共享会话库与交付执行器（最小 RFC6455 客户端、stdio/proxy 传输、钉死 codexHome 的会话客户端、派发协议与 guard、`createDesktopExecutor` 两步桌面交付，见 [docs/desktop-session.md](docs/desktop-session.md)）；`mcp/planning-writes.mjs`：`node docs` 辅助词与插件自著帮助页的实现（校验 `docs` 载荷、按节点 id 写节点文档，并为 `advance`/`cycle grant` 提供插件帮助页）；`mcp/hosts-probe.mjs`：宿主门牌扫描、定向模型目录与本机 Codex 目录读取（供 `hosts`、`cycle preflight` 和路由预演使用）。
- `vendor/superworker-core/`、`skills/`、`sync-manifest.json`：同步生成物（随包引擎/插件、整理后的技能、溯源清单）。
- `launcher/`：随桌面启停的共享启动器（单实例锁、私有目录、插件连接层状态门与 `describeLaunch`/`verifySameLaunch`、跨平台公共件与 Windows/macOS/Linux 平台适配；`config.relay` 显式选择加入的桌面生命周期自动接力——订阅台账变化先预览再推进一波，遇停点/待核对/撤销即锁存停机，见 [docs/desktop-launcher.md](docs/desktop-launcher.md)）。
- `install/`：用户级可逆安装器（`preview` / `install` / `upgrade` / `uninstall` / `recover`、Windows 一次性 `--after-exit` / `--reopen-shared` / `--reopen-only` 编排器与三平台入口适配，见 [docs/install.md](docs/install.md)）。
- `diagnostics/`：只读环境诊断 CLI（九态词汇表、活跃轮次保守提示、无安装样例冒烟与 JSON 输出，复跑命令见 [diagnostics/README.md](diagnostics/README.md)）。
- `AGENTS.md`：Agent 入口路标（安装/诊断/升级/卸载 Agent 的最短路径与硬性边界）；`INSTALL.md`：唯一详细安装与恢复指南（预检、权限、安装、启动与诊断、常见情景走读、平台矩阵、升级回滚与卸载）。
- `docs/`：专题工程说明（含 `host-differences.md`、`desktop-session.md`、`dsh-dispatch.md`、`antigravity-dispatch.md`、`desktop-launcher.md`、`install.md`、`diagnostics.md`）；`README.md`：本说明。

以下仅源码检出提供，不随 `scripts/pack.mjs` 发布件分发：

- `scripts/sync.mjs`、`scripts/verify.mjs`、`scripts/pack.mjs`、`scripts/host-adaptation.mjs`、`scripts/lib/sync-core.mjs`：同步、校验、打包与宿主适配规则；`overlays/<lang>/` 是整份宿主动作文档来源。
- `tests/`：可复跑测试；`package.json`：`sync`/`verify`/`pack`/`test`/`test:codex` 脚本。
- `design/`、`experiments/`：工程设计与兼容性探针实验区（含原生工具与审批探测），不随发布件分发。
