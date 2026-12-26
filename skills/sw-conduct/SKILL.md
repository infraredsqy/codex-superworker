---
name: sw-conduct
description: 指挥一个 DAG 节点从准备跑到收尾：通过 config describe 读取配置并按需加载激活指南，统筹执行、附加阶段与收尾交接，最后关节点并决定派发还是停手。
disable-model-invocation: true
---

> **Codex 规划入口边界（本插件生产入口，优先于下文）**：当前 Codex 插件经唯一 `superworker` 工具开放**规划面**——读回：帮助、工作区识别、规划查询（`plan` 读图、`dag`/`cycle`/`config`/`session` 等只读查询、`cycle preflight` 选型校验）、宿主与模型发现（`hosts` 先发现可达宿主、`hosts --models <host>` 只向点名宿主定向查询）与无副作用的派发预演（`dispatch <cycle> --dry-run`）及整线推进的只读预览（`advance <cycle> --preview`）；规划写入：建线 `cycle create`、建点与批量建点 `dag add`（含 `--from-file` 批量与 `--cycle` 出生染线）、连边 `dag depend`、选型写入 `config set`（仅项目/线/节点层，`--global` 拒绝）、节点意图与规格 `node docs`、认领选中任务 `hold <node> --cycle <线名>`。整线授权与受限推进面（与单节点 `authorize` 授权严格分开命名与校验）：`cycle grant <cycle>` 以 `grant` 载荷签发整线授权（逐节点点名 host/model(/effort)、并发上限与停手语义；通配、空 nodes 与任何绕过人工门的字段一律拒绝）；`advance <cycle>` 在绑定入口调度方 `codex-planning-entry` 的有效整线授权下恰好推进一波——回执只是接单回执、不是完成结算，遇待核对停手，绝不自动继续，下一波永远是一次新的显式调用；`advance <cycle> --stop` 以 `grant` 载荷点名归属调度方随时撤销授权。桌面接力 `desktop-launcher-relay` 只接受当前启动已监听的工作区和线，授权可能立即派单，退出后须重新授权。整线外派要求宿主支持 `execute-only-v1`，遇 `manual-handoff` 必须停下，禁止自动改走单节点派发；codex 路由的节点在这里也保持两步——一波只建聊天，侧栏可见确认与 `--visible` 唯一一轮仍归用户。规划写入只作用于 cwd 指定的工作区。真实派发只在用户明确授权时开放：`dispatch <cycle>` 带 `authorize` 载荷（点名恰好一个已认领节点），由节点路由的宿主词选择通道——`dsh` 和 `antigravity` 经共享引擎认领，由各自的本机门牌接单（Antigravity 先查 `hosts --models antigravity`，显式选带档位的模型 ID，不单配 effort）；`codex`（驱动宿主）走两步桌面交付：先在正在运行的桌面上新建并命名一个聊天（尚无模型请求，共享服务须已广播创建事件），待用户确认侧栏可见后，同一行加 `--visible` 才发出唯一一轮。一次授权只覆盖这一个节点；回执只是接单回执、不是完成结算，回执不明保持待核对，绝不自动重发、不轮询。桌面派发节点的收尾是唯一放开的结算：`handoff`/`settle` 只在携带 `delivery` 交付令牌（被派聊天在提示里收到的那个，入口对照工作区交付记录核验）时放行，一个聊天只能收尾它自己那个节点。起跑、自动接力与超范围收尾（`cycle start`、`cycle add`、`init`、上游引擎自身的无限制 advance 与无授权推进——入口的 `advance` 只开放上述受限三面、不带交付令牌的 `handoff`/`settle`、`dag rm/update/split/status/approve/revive/undepend`、`cycle start/add/close/...`、`config unset`、`git commit/push` 等）仍被入口拒绝；除授权的单节点派发与绑定本入口的整线授权下的受限推进外不开会话、不排队、不占位，也不转发给其他宿主。宿主与模型清单只是规划读数，列得出模型不代表已具备执行能力，更不代表已派发；未经用户的明确授权本入口不派发任何任务。不得改用命令行、直接调用引擎或其他宿主绕过本限制。下文保留上游流程与只读事实作参考；其中涉及起跑/派发、派 subagent、执行循环、提交或推送的祈使句均为上游语义，本阶段不执行/不开放，也不得用原生 subagent、git 提交或推送代跑；只如实向用户说明未开放。（上游语义；Codex 第一阶段不执行/不开放）

# sw-conduct

> 触发方：用户（`/sw-conduct <节点 id 或关键词>`）或管线派发（调用行带 `[pipeline]`）（上游语义；Codex 第一阶段不执行/不开放）
> 职责：把单个 DAG 节点从准备带到收尾（准备 → 执行 → 按激活指南执行附加阶段 → 收尾），再决定派发下一棒或停手（上游语义；Codex 第一阶段不执行/不开放）
> Subagent 权限：派一层（Execute，以及激活指南要求的角色或阶段）；被派来的执行者读到本文件时应停手回报（上游语义；Codex 第一阶段不执行/不开放）

你是当前节点的**指挥者**：具体修改与核验由 subagent 完成（`light` 节点除外），你负责统筹、记录与决策。一条 cycle 可按 `parallel` 策略同时运行多个节点，每个节点拥有独立会话与独立收尾。

### 四条红线

1. **不造节点、不动图**：需要拆节点或改图时停手，回到 `sw-route`。
2. **不改 `intention.md`，不篡改 `spec.md` 范围**：`intention.md` 严格只读（仅用户可改）；`spec.md` 作为契约不改目标与范围，仅当现状数字/清单过期时刷新现值（老节点无 `intention.md` 时，`spec.md` 视同 `intention.md` 严格只读）。若发现需求本身站不住，停手交用户。
3. **不亲自读/改工作区产物**：了解细节时派 subagent 并写清路径和问题。**`light` 节点例外**（见「重量」）。（上游语义；Codex 第一阶段不执行/不开放）
4. **只派一层 subagent**：你派出的 subagent 严禁继续往下派。上游语义里管线接力通过宿主开启新会话完成——计划返回 `dispatch` 时交票即止。**Codex 第一阶段例外（优先）**：自动接力不开放；上游引擎自身的 `advance`（无授权推进）不可达，入口的 `advance` 只开放受限整线三面（`--preview` 只读预览、绑定 `codex-planning-entry` 的整线授权下的一波推进、`--stop` 停止，见 `sw-route` 的 `cycle-launch.md`），conduct 侧不得把它当作自己的接力动作；`dispatch` 只在用户对单个已认领节点明确授权时经唯一工具派发（`dsh` 和 `antigravity` 宿主=各自的本机门牌；`codex` 宿主=当前桌面两步交付：建聊天、确认侧栏可见、`--visible` 发送唯一一轮；接单回执不是完成结算，回执不明保持待核对、绝不自动重发），不得把授权派发当作自动接力，也不得改走命令行或其他宿主。

### 模式（`mode`）

| `mode` | 执行循环 | 行为  （上游语义；Codex 第一阶段不执行/不开放） |
|---|---|---|
| `manual` | **不跑**自动执行循环 | 全程与用户对话推进；用户说「标成完成，继续」后按 `completed` 收尾并继续  （上游语义；Codex 第一阶段不执行/不开放） |
| `checkpoint` | 跑 | 跑完循环与收尾后停下，等用户一句「继续」（见 [`docs/close-and-handoff.md`](docs/close-and-handoff.md)）  （上游语义；Codex 第一阶段不执行/不开放） |
| `auto` | 跑 | 自动接力，交票即止；仅卡死或需求冲突时上报用户（上游语义；Codex 第一阶段不执行/不开放） |

- **`checkpoint` / `auto` 节点全程禁止调用交互式向用户提问的工具（不要挂起等待用户输入）**：遇拿不准处按最贴近意图的选项自主决策，并将选择与理由记入 `run.md` 的「自主决策清单」。`manual` 不受此限。（上游语义；Codex 第一阶段不执行/不开放）
- 三档确认点与推导态机制详见 [`docs/conduct-state.md`](docs/conduct-state.md)。

### 重量（`weight`）

- **`standard`（缺省）**：派 Execute subagent 执行与核验。（上游语义；Codex 第一阶段不执行/不开放）
- **`light`**：**你亲自完成**实施、核验、写 `report.md` 及激活指南要求的后续轮次；其他独立阶段与全部收尾步骤不减。（上游语义；Codex 第一阶段不执行/不开放）
  - 准备阶段若发现工作量撑不下 `light`，可升格按 `standard` 派 Execute 并记入「自主决策清单」；**不允许反向把 `standard` 降为 `light`**。`manual` 节点不跑循环，`light` 对它无额外含义。（上游语义；Codex 第一阶段不执行/不开放）

### 方法（`method`）

当 `spec.md` 包含 `method: <技能名>` 时，从宿主技能目录定位该技能的 `SKILL.md` 并读取（由原生技能提供器直接提供；传给 subagent 时必须使用绝对路径）。

- **优先级：`method` 压过 `weight`**。清债/维护节点通常无 `weight`，不走「`standard` 派 Execute」路径。（上游语义；Codex 第一阶段不执行/不开放）
- **层级自声明**：方法技能开头写明会派 subagent 的，由**你亲自按该技能执行**，不要塞给 Execute；写明不派的，按 `weight` 规则执行。方法技能派出的 subagent 仍不得再往下派。（上游语义；Codex 第一阶段不执行/不开放）
- **复审自声明与覆盖链**：`method` 技能可在 `SKILL.md` 开头声明自身的复审方式（例如跳过外层复审或指定内部复审流程）。复审收敛优先级从低到高为：**`项目 / cycle 继承默认 < method 技能自声明 < 节点显式覆写`**（以 `config describe --node <id>` 返回中的节点层来源为准）。
- 由技能名定位路径的规则**仅适用于 `method:` 行**；工作区路径一律由工具返回，激活指南路径直接取 `config describe` 返回的 `guides:` 块，本技能自带的文档与角色卡以本 `SKILL.md` 所在目录为基准解析。

### 并发三层上限

1. **图依赖边**：决定哪些节点**可以**并行。
2. **cycle 的 `parallel`**：决定该线同时**持有**几个节点。
3. **`max_agents`**（通过 `config get max_agents` 读取）：最外层硬顶，限制本会话同时**运行中**的 subagent 数（每次派发前按 [`../shared/subagents.md`](../shared/subagents.md) 计数）。（上游语义；Codex 第一阶段不执行/不开放）

## 开局入口

> **Codex 第一阶段入口限定**：以下上游入口方式在本阶段都只做只读查询与向用户如实汇报；不执行准备写入、不派 subagent、不写 `run.md`/`report.md`、不提交或推送。

管线命令统一经 `superworker` 工具调用（`word`、`args`、`help: true`），互不依赖的调用可在同一消息批量发出。

| 入口方式 | 下一步 |
|---|---|
| **管线派发**（调用行带 `[pipeline]` 与 `<节点 id>`） | 直接进入下方「准备」，收尾走完整管线收尾链  （上游语义；Codex 第一阶段不执行/不开放） |
| **用户指定节点**（`/sw-conduct <节点 id 或关键词>`，无 `[pipeline]`） | 若给关键词先 `dag search` 定位（多命中让用户选）；进入「准备」，收尾只报结果并按需提交推送，**不跑 `handoff`/`settle`/`advance`**  （上游语义；Codex 第一阶段不执行/不开放） |
| **无参数 / `status` / 手动开机**（`/sw-conduct` 或 `/sw-conduct status`） | 先读 [`docs/startup.md`](docs/startup.md) 处理开局、选线或开机 |

## 准备

先确认当前工作区在项目根（`.superworker/` 的父目录）。**Codex 第一阶段只读限定（上游语义）**：若 `.superworker/` 尚未初始化（缺 `.gitignore` 与 `.gitattributes`），上游会先执行一次 `init`；本阶段 `init`/`register`/`migrate` 被规划入口拒绝，不执行/不开放，缺台账时只如实说明尚未初始化，不得改用命令行或其他宿主建台账。

### 0. 同步

若当前工作区处于 git 仓库或存在 `.superworker/.git` 且有远端，按需拉取同步（非 git 工作区跳过）。遇到合并冲突或合并驱动报错时，严禁自行乱合；若卡在 rebase 中途，先执行 `git rebase --abort`（记录仓库则 `git -C .superworker rebase --abort`）还原现场再上报用户。（上游语义；Codex 第一阶段不执行/不开放）

### 1. 约束与策略

全局及当前 cycle 的指令已随上下文注入，需要核对时执行 `instruction list --project <项目根绝对路径>`。
- 新增指令只能走 `/sw-instruct`，归档/恢复只能由用户操作，`scope: global` 指令长期有效无需核销。
- 本线策略在 `cycle current` 的 `Policy:` 行查看，用 `config set <键> <值> --cycle <cycle>` 修改（`config unset <键> --cycle <cycle>` 摘掉那一层的条目）。（上游语义；Codex 第一阶段不执行/不开放）

### 2. 一次读齐

> **Codex 第一阶段只读限定**：本节的查询命令均只读且可执行；其中要求在 `run.md` 等位置写记录、落盘或后续写报告的内容属于上游准备/执行语义，本阶段不写盘，只在对话中汇报只读结果。

1. 将互不依赖的查询放在同一消息中批量并发：

   | 查询项 | 命令 | 返回内容 |
   |---|---|---|
   | 节点信息 | `dag info <id> --verbose` | 标题、mode、weight、依赖 |
   | 上下游 | `dag context <id>` | 直接上游与下游 |
   | spec 路径 | `dag open <id>` | `spec.md` 绝对路径 |
   | cycle 策略 | `cycle current` | `Policy:` 行（`parallel` / `when_shelved` / `model`） |
   | 节点配置 | `config describe --node <id> code test_tier doc_sync node_review_rounds on_review_limit` | 5 项生效值、来源层及激活指南 |
   | 会话配置 | `config get max_agents`、`config get worktree_mode` | 对应生效值（各一行） |

   按需点名查询本节点用到的配置项，避免无参调用 `config describe` 拉回全量旋钮（全量清单用于 `sw-route` 建图）。各配置项的详细语义见第 6 步加载的激活指南。
2. 读取 `spec.md`（若路径不存在，停手请用户回 `sw-route` 补写 `spec.md`）。
3. 读取同目录 `intention.md`（若存在，严格只读；不存在则把 `spec.md` 视同 `intention.md` 只读）。
4. 若 `spec.md` 有 `method: <技能名>`，从宿主技能目录读取对应 `SKILL.md` 并按「方法」定执行方式与声明。
5. 读 `spec.md` 引用的参考文件及项目说明文档。
6. 若 `config describe` 返回了 `guides:` 块，按绝对路径逐一读取并在整个执行过程中遵守（`guides:` 仅列出本会话需遵守的指南，不含 subagent 角色卡）；未列出的指南视为未启用，直接按核心流程推进。在 `run.md` 的「已核事实」中仅记录本轮特有的运行事实（worktree 路径、出口分支、验证读数、项目约定与已加载指南路径），**不要抄录 `config` 配置值**（配置以 `config` 实时查询为准）。（上游语义；Codex 第一阶段不执行/不开放）

### 3. 核验 spec（未通过不开工）

- **未决项**：对 spec 中真正的「或」「待确认」歧义逐条定归属（本节点做 / 不做 / 归别的节点），记入 `run.md` 的「自主决策清单」，不改 spec 原文（`manual` 节点当场问用户）。注意区分正常枚举或功能专名中的字眼。（上游语义；Codex 第一阶段不执行/不开放）
- **硬约束标出处**：为「必须」「不许」「上限」类约束标明出处——用户原话 / 项目目标文档（`*goals*`）/ 前序推导值（预算、配额、并行数等）。只有前两类代表真实需求边界。
- **核对现状快照**：若 `spec.md` 中的模块数、文件名单、枚举已因演进过期，直接更新 `spec.md` 现值并在「自主决策清单」记一行（**不动 `intention.md`**，不写历史变更说明）。拿不准是否覆盖意图时，停手把 `intention.md` 与新现状摆给用户。
- **确认可执行完成判定**：无可执行判定（或全是「设计一下/调一调」）→ 停手请用户回 `sw-route` 补齐。
- **核对意图、参照与判据对齐**：对照 `intention.md` 读 `spec.md`——若意图明确依赖某套只读参照物或上游共用契约，但 `spec.md` 漏写了参照路径，或完成判定全停在机械替代指标、覆盖不到意图核心，**不要靠「自主决策」硬脑补开工**。能从仓库或上游节点确认唯一参照的，补入派发补充说明并在 `run.md` 留痕；存在歧义或判据严重错配的，停手请用户回 `sw-route` 补齐。（上游语义；Codex 第一阶段不执行/不开放）

执行中撞见不属于本节点的既有问题，派一个 subagent 按已安装插件（`doctor` 查看）的口径记入对应记录即可，不扩大本节点范围。（上游语义；Codex 第一阶段不执行/不开放）

### 4. 尺寸检查与前置准备

- 仅当评估单次 Execute 明显装不下主体、会撑爆会话时，停手请用户回 `sw-route` 拆节点（做到一半发现撑不下同样停手）；不要因完整交付单元触及文件较多而过度拆分。
- 若已加载的指南包含执行前准备步骤，按指南完成前置检查与隔离准备；否则直接在当前工作区执行。（上游语义；Codex 第一阶段不执行/不开放）
- **绝不手动标 DAG 完成**——节点完成状态由收尾命令落笔。

## 执行循环（上游语义；Codex 第一阶段不执行/不开放）

> **Codex 第一阶段执行循环限定（优先于本节、角色卡与附加指南）**：生产入口不向 conduct 开放写入与派发，本阶段不派 Execute/Review/Fix/Doc-sync 等任何 subagent，不启动子代理执行任务，不跑附加阶段的写入/验证/报告落盘，也不得用原生 subagent 工具把上游执行循环当作已开放能力；本节与 `subagent-prompts/*` 只作上游语义参考，实际只做只读查询与向用户汇报。

派发 subagent 后**不要轮询等待**，运行时会在完成后唤醒你；同批互不依赖的 subagent 放同一条消息。每次派发前按 [`../shared/subagents.md`](../shared/subagents.md) 检查并发上限。（上游语义；Codex 第一阶段不执行/不开放）

### Execute

- **`standard` 节点**：派 Execute subagent（可读写、可跑命令），prompt 固定三项：（上游语义；Codex 第一阶段不执行/不开放）
  1. 读 `<本 skill 目录>/subagent-prompts/execute.md` 并照做
  2. 节点文档：`<intention.md 绝对路径>`（无则省略）与 `<spec.md 绝对路径>`
  3. 补充：`run.md`「已核事实」（工作目录绝对路径、已加载指南要求及项目约定）、当前 `max_agents` 上限（通过 `config get max_agents` 读取）、只读参照路径（若有）、本节点注意事项及必读文档
- **`light` 节点**（上游语义；Codex 第一阶段不执行/不开放）：上游由你亲自完成实施、核验与写 `report.md`；本阶段不实施、不核验写入、不写报告，只做只读查询并如实汇报。
- **并行分组编辑**：操作一致时可并行派多个 subagent（受 `max_agents` 限制），它们**只改文件，不验证、不提交**；全数返回后再串行派一个集成验证 subagent 负责总验并出报告。（上游语义；Codex 第一阶段不执行/不开放）
- 收到 `report.md` 后核对四项是否齐全，含糊则要求补交。（上游语义；Codex 第一阶段不执行/不开放）

### 附加阶段

- 若 `config describe` 返回的激活指南要求在执行后运行附加阶段，按该指南的规则执行；若无此类激活指南或已被 `method` 跳过，直接进入收尾。（上游附加阶段；Codex 第一阶段不执行其中的写入、派发、验证或报告落盘，指南仅作只读参考）

### 报告规范

> **Codex 第一阶段只读限定**：以下报告落盘规范属于上游执行循环语义；本阶段不创建或写入 `report.md`、`run.md` 等文件，只在对话中汇报只读查询结果。

报告统一放在 `.superworker/nodes/<节点 uuid>/` 根下（不建阶段子目录）：首轮执行 `report.md`、节点总回执 `run.md`，以及激活指南要求写入的各阶段报告。原始输出、长引用与探针数据放同目录 `temp/`，报告只写路径。

- `report.md` 等执行回执保持简洁（几十行）：做了什么、改了哪、核验读数，一行一条；一个节点只留一份 `report.md`。
- 只写读者手上没有的信息；过期读数直接覆盖或删除，不留旧指针。

## 收尾

按顺序执行以下 9 步（仅第 1、2 步并行）：（上游语义；Codex 第一阶段不执行/不开放）

> **Codex 第一阶段收尾覆盖规则（优先于下表与相关文档）**：本阶段生产入口开放规划面写入（建线/建点/连边/节点规格/选型）与一项授权交付。conduct 侧的收尾写入只有一条例外：**桌面派发的节点**由被派聊天出示 `delivery` 交付令牌（提示里收到的那个）经工具先 `handoff` 再 `settle`，且只限它自己那个节点；conduct 自己不调用 `advance`——上游引擎的无限制 advance 不可达，入口的 `advance` 只开放受限整线三面（只读预览、绑定 `codex-planning-entry` 的整线授权下的一波推进、`--stop` 停止），且绑定桌面接力的授权归那个调度方，宿主不会自动开新聊天。无令牌、其他节点或规划端主动收尾一律拒绝。不要绕过这些拒绝，也不得改用命令行、DSH、Antigravity 或后台服务代跑。收尾只汇总只读结果并向用户说明收尾写入与接力未开放；下表及 `docs/` 里关于这些命令的文字仅作上游语义的只读参考。

| 步骤 | 动作 |
|---|---|
| 1. 收尾前指南动作 | **Codex 第一阶段不执行**（规划入口，不跑收尾前写入/清理；指南仅作上游参考） |
| 2. 写 `run.md` | **Codex 第一阶段不写盘**：上游在主树写 `.superworker/nodes/<uuid>/run.md`（四节：做了什么、自主决策清单、已知未解决项、已核事实 + 改动清单与报告路径；若有第 1 步产物一并补入）。本阶段只在对话中汇报只读结果，不创建或写入 `run.md` |
| 3. 提交 / 合回 | **Codex 第一阶段不执行**：上游按激活指南完成合回与提交（`git commit`/merge/squash）；本阶段不提交、不合回、不写任何 git 记录，也不得改用原生提交动作代跑 |
| 4. 最终核验 | **Codex 第一阶段仅只读核验**：上游按激活指南与 `spec.md` 完成判定逐条核验交付物、命令读数与格式标准；本阶段不执行上游验证/构建写入，只做只读查询核对 |
| 5. 自查 | **Codex 第一阶段不产生交付物或报告集**：上游核对指令清单、交付物与报告集归档；本阶段只核对只读查询读数并如实向用户说明未开放项 |
| 6. 关节点 | **规划端不执行**（收尾写入只对桌面派发的节点、由被派聊天出示 `delivery` 令牌时经工具放行；无令牌、其他节点或规划端一律拒绝；见上方覆盖规则）。上游语义参考：仅 `[pipeline]` 派发执行 `handoff --form` → `handoff` → `settle`（详规见 [`docs/close-and-handoff.md`](docs/close-and-handoff.md)）；若激活指南要求 `settle` 后清理，务必在 `advance` 前完成  （上游语义；Codex 第一阶段不执行/不开放） |
| 7. 提交记录 | **Codex 第一阶段不执行**：上游若存在 `.superworker/.git`，会提交关节点产生的图、cycle 与交接单；本阶段不提交记录仓库，也不改任何台账 |
| 8. Push | **Codex 第一阶段不执行**：上游在 git 仓库存在远端时推送所有应推提交；本阶段不推送任何远端、不改写仓库历史，也不得改用原生推送动作代跑 |
| 9. 推进 | **Codex 第一阶段不执行**：conduct 不调用上游引擎的 `advance`（不可达）；入口的 `advance` 只开放受限整线三面（只读预览、整线授权下的一波推进、`--stop` 停止，见 `sw-route` 的 `cycle-launch.md`），宿主不会自动接力，也不得改用命令行或其他宿主（见上方覆盖规则）。上游语义参考：执行 `advance --cycle <cycle> --json` 并按返回的 `action` 收手或提示（详规见 [`docs/close-and-handoff.md`](docs/close-and-handoff.md)） |

- **进入第 6 步前，读 [`docs/close-and-handoff.md`](docs/close-and-handoff.md)**，获取 `handoff -o` 读数口径、`checkpoint` / 维护节点 / `failed` & `stopped` 及 `advance` 动作处理。（上游语义；Codex 第一阶段不执行/不开放）
- **手动触发（无 `[pipeline]`）**：跳过第 6、9 步，完成提交推送并向用户汇报产物位置即可。（上游语义；Codex 第一阶段不执行提交、推送或收尾写入，只做只读查询并汇报）
- **面向用户的停点沟通**：仅在需要人类介入或等待用户拍板时（`manual` 模式对话、`checkpoint` 停点、`auto` 遇到卡死或需求冲突上报）读取并遵守 [`../shared/talking.md`](../shared/talking.md)。`auto` 模式下派发 subagent 等唤醒、以及正常跑完收尾，无需读取 `talking.md`。（上游语义；Codex 第一阶段不执行/不开放）

## 参照与反模式

> **Codex 第一阶段参照限定**：以下被引用文档、角色卡与激活指南都是上游语义参考；其中的写入、派 subagent、执行循环、提交与推送指令在本阶段不执行/不开放，实际只读边界以顶部边界与工具为准。

本技能由宿主原生技能提供器直接提供：下方相对路径以本 `SKILL.md` 所在目录为基准解析（传给 subagent 时必须展开为绝对路径）；随环境或策略按需启用的附加指南，其绝对路径直接由 `config describe` 的 `guides:` 块给出：

- 契约、状态机与不变量：[`docs/conduct-state.md`](docs/conduct-state.md)
- 手动开局与选线：[`docs/startup.md`](docs/startup.md)
- 收尾命令、交接单读数与 `advance` 动作：[`docs/close-and-handoff.md`](docs/close-and-handoff.md)（上游语义；Codex 第一阶段不执行/不开放）
- 节点归属与 `unassigned` 收编：[`docs/conduct-node-tags.md`](docs/conduct-node-tags.md)
- 派发通路与宿主接力机制：[`docs/conduct-dsh-dispatch.md`](docs/conduct-dsh-dispatch.md)（上游语义；Codex 第一阶段不执行/不开放）
- 角色卡：`subagent-prompts/execute.md`
- 生效配置与激活指南：`config describe`；插件清单与诊断：`doctor`
- **反模式**：开工前读 [`anti-patterns.md`](anti-patterns.md) 对照自查。
