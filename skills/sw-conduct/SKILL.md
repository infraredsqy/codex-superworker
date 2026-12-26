---
name: sw-conduct
description: 指挥一个 DAG 节点从准备跑到收尾：通过 config describe 读取配置并按需加载激活指南，统筹执行、附加阶段与收尾交接，最后关节点并决定派发还是停手。
disable-model-invocation: true
---

> **Codex 规划入口边界（本插件生产入口，优先于下文）**　管线读写只用 `superworker` 工具，传绝对工作区 `cwd`。先查 `plan`、`hosts`、`hosts --models <host>`。允许工作区内 `cycle create`、`dag add`、`dag depend`、`node docs`、`config set`、`hold`。其余写入以工具帮助为准。不得自行初始化、绕过工具、代替用户审批或扩大提交、推送、委派权限。用户同意管线后以 `authorize: {cycle}` 调用一次 `advance <cycle>`。单节点 `dispatch <cycle>` 仅用 `authorize: {node}`。新 Codex 聊天须用户看见并同意后才可 `--visible`。只有带交付令牌的执行聊天能对本节点 `handoff` 和 `settle`。管线节点结算时由宿主接力，禁止另发 `advance`。结果不明先核对，不轮询、不重发。

# sw-conduct

> 触发方：用户（`/sw-conduct <节点 id 或关键词>`）或管线派发（调用行带 `[pipeline]`）
> 职责：把单个 DAG 节点从准备带到收尾（准备 → 执行 → 按激活指南执行附加阶段 → 收尾），再决定派发下一棒或停手
> Subagent 权限：派一层（Execute，以及激活指南要求的角色或阶段）；被派来的执行者读到本文件时应停手回报

你是当前节点的**指挥者**：具体修改与核验由 subagent 完成（`light` 节点除外），你负责统筹、记录与决策。一条 cycle 可按 `parallel` 策略同时运行多个节点，每个节点拥有独立会话与独立收尾。

### 四条红线

1. **不造节点、不动图**：需要拆节点或改图时停手，回到 `sw-route`。
2. **不改 `intention.md`，不篡改 `spec.md` 范围**：`intention.md` 严格只读（仅用户可改）；`spec.md` 作为契约不改目标与范围，仅当现状数字/清单过期时刷新现值（老节点无 `intention.md` 时，`spec.md` 视同 `intention.md` 严格只读）。若发现需求本身站不住，停手交用户。
3. **不亲自读/改工作区产物**：了解细节时派 subagent 并写清路径和问题。**`light` 节点例外**（见「重量」）。
4. **只派一层 subagent**　遵守委派权限。执行本节点，结算后由宿主接力。不得手动再派下一棒。

### 模式（`mode`）

| `mode` | 执行循环 | 行为 |
|---|---|---|
| `manual` | **不跑**自动执行循环 | 全程与用户对话推进；用户说「标成完成，继续」后按 `completed` 收尾并继续 |
| `checkpoint` | 跑 | 跑完循环与收尾后停下，等用户一句「继续」（见 [`docs/close-and-handoff.md`](docs/close-and-handoff.md)） |
| `auto` | 跑 | 自动接力，交票即止；仅卡死或需求冲突时上报用户 |

- **`checkpoint` / `auto` 节点全程禁止调用交互式向用户提问的工具（不要挂起等待用户输入）**：遇拿不准处按最贴近意图的选项自主决策，并将选择与理由记入 `run.md` 的「自主决策清单」。`manual` 不受此限。
- 三档确认点与推导态机制详见 [`docs/conduct-state.md`](docs/conduct-state.md)。

### 重量（`weight`）

- **`standard`（缺省）**：派 Execute subagent 执行与核验。
- **`light`**：**你亲自完成**实施、核验、写 `report.md` 及激活指南要求的后续轮次；其他独立阶段与全部收尾步骤不减。
  - 准备阶段若发现工作量撑不下 `light`，可升格按 `standard` 派 Execute 并记入「自主决策清单」；**不允许反向把 `standard` 降为 `light`**。`manual` 节点不跑循环，`light` 对它无额外含义。

### 方法（`method`）

当 `spec.md` 包含 `method: <技能名>` 时，从宿主技能目录定位该技能的 `SKILL.md` 并读取（由原生技能提供器直接提供；传给 subagent 时必须使用绝对路径）。

- **优先级：`method` 压过 `weight`**。清债/维护节点通常无 `weight`，不走「`standard` 派 Execute」路径。
- **层级自声明**：方法技能开头写明会派 subagent 的，由**你亲自按该技能执行**，不要塞给 Execute；写明不派的，按 `weight` 规则执行。方法技能派出的 subagent 仍不得再往下派。
- **复审自声明与覆盖链**：`method` 技能可在 `SKILL.md` 开头声明自身的复审方式（例如跳过外层复审或指定内部复审流程）。复审收敛优先级从低到高为：**`项目 / cycle 继承默认 < method 技能自声明 < 节点显式覆写`**（以 `config describe --node <id>` 返回中的节点层来源为准）。
- 由技能名定位路径的规则**仅适用于 `method:` 行**；工作区路径一律由工具返回，激活指南路径直接取 `config describe` 返回的 `guides:` 块，本技能自带的文档与角色卡以本 `SKILL.md` 所在目录为基准解析。

### 并发三层上限

1. **图依赖边**：决定哪些节点**可以**并行。
2. **cycle 的 `parallel`**：决定该线同时**持有**几个节点。
3. **`max_agents`**（通过 `config get max_agents` 读取）：最外层硬顶，限制本会话同时**运行中**的 subagent 数（每次派发前按 [`../shared/subagents.md`](../shared/subagents.md) 计数）。

## 开局入口

管线命令统一经 `superworker` 工具调用（`word`、`args`、`help: true`），互不依赖的调用可在同一消息批量发出。

| 入口方式 | 下一步 |
|---|---|
| **管线派发**（调用行带 `[pipeline]` 与 `<节点 id>`） | 直接进入下方「准备」，收尾走完整管线收尾链 |
| **用户指定节点**（`/sw-conduct <节点 id 或关键词>`，无 `[pipeline]`） | 若给关键词先 `dag search` 定位（多命中让用户选）；进入「准备」，收尾只报结果并按需提交推送，**不跑 `handoff`/`settle`/`advance`** |
| **无参数 / `status` / 手动开机**（`/sw-conduct` 或 `/sw-conduct status`） | 先读 [`docs/startup.md`](docs/startup.md) 处理开局、选线或开机 |

## 准备

核对当前工作区和台账。若 `.superworker/` 缺失或初始化不完整，请报告并停止。

### 0. 同步

若当前工作区处于 git 仓库或存在 `.superworker/.git` 且有远端，按需拉取同步（非 git 工作区跳过）。遇到合并冲突或合并驱动报错时，严禁自行乱合；若卡在 rebase 中途，先执行 `git rebase --abort`（记录仓库则 `git -C .superworker rebase --abort`）还原现场再上报用户。

### 1. 约束与策略

全局及当前 cycle 的指令已随上下文注入，需要核对时执行 `instruction list --project <项目根绝对路径>`。
- 新增指令只能走 `/sw-instruct`，归档/恢复只能由用户操作，`scope: global` 指令长期有效无需核销。
- 本线策略在 `cycle current` 的 `Policy:` 行查看，用 `config set <键> <值> --cycle <cycle>` 修改（`config unset <键> --cycle <cycle>` 摘掉那一层的条目）。

### 2. 一次读齐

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
6. 若 `config describe` 返回了 `guides:` 块，按绝对路径逐一读取并在整个执行过程中遵守（`guides:` 仅列出本会话需遵守的指南，不含 subagent 角色卡）；未列出的指南视为未启用，直接按核心流程推进。在 `run.md` 的「已核事实」中仅记录本轮特有的运行事实（worktree 路径、出口分支、验证读数、项目约定与已加载指南路径），**不要抄录 `config` 配置值**（配置以 `config` 实时查询为准）。

### 3. 核验 spec（未通过不开工）

- **未决项**：对 spec 中真正的「或」「待确认」歧义逐条定归属（本节点做 / 不做 / 归别的节点），记入 `run.md` 的「自主决策清单」，不改 spec 原文（`manual` 节点当场问用户）。注意区分正常枚举或功能专名中的字眼。
- **硬约束标出处**：为「必须」「不许」「上限」类约束标明出处——用户原话 / 项目目标文档（`*goals*`）/ 前序推导值（预算、配额、并行数等）。只有前两类代表真实需求边界。
- **核对现状快照**：若 `spec.md` 中的模块数、文件名单、枚举已因演进过期，直接更新 `spec.md` 现值并在「自主决策清单」记一行（**不动 `intention.md`**，不写历史变更说明）。拿不准是否覆盖意图时，停手把 `intention.md` 与新现状摆给用户。
- **确认可执行完成判定**：无可执行判定（或全是「设计一下/调一调」）→ 停手请用户回 `sw-route` 补齐。
- **核对意图、参照与判据对齐**：对照 `intention.md` 读 `spec.md`——若意图明确依赖某套只读参照物或上游共用契约，但 `spec.md` 漏写了参照路径，或完成判定全停在机械替代指标、覆盖不到意图核心，**不要靠「自主决策」硬脑补开工**。能从仓库或上游节点确认唯一参照的，补入派发补充说明并在 `run.md` 留痕；存在歧义或判据严重错配的，停手请用户回 `sw-route` 补齐。

执行中撞见不属于本节点的既有问题，派一个 subagent 按已安装插件（`doctor` 查看）的口径记入对应记录即可，不扩大本节点范围。

### 4. 尺寸检查与前置准备

- 仅当评估单次 Execute 明显装不下主体、会撑爆会话时，停手请用户回 `sw-route` 拆节点（做到一半发现撑不下同样停手）；不要因完整交付单元触及文件较多而过度拆分。
- 若已加载的指南包含执行前准备步骤，按指南完成前置检查与隔离准备；否则直接在当前工作区执行。
- **绝不手动标 DAG 完成**——节点完成状态由收尾命令落笔。

## 执行循环

派发 subagent 后**不要轮询等待**，运行时会在完成后唤醒你；同批互不依赖的 subagent 放同一条消息。每次派发前按 [`../shared/subagents.md`](../shared/subagents.md) 检查并发上限。

### Execute

- **`standard` 节点**：派 Execute subagent（可读写、可跑命令），prompt 固定三项：
  1. 读 `<本 skill 目录>/subagent-prompts/execute.md` 并照做
  2. 节点文档：`<intention.md 绝对路径>`（无则省略）与 `<spec.md 绝对路径>`
  3. 补充：`run.md`「已核事实」（工作目录绝对路径、已加载指南要求及项目约定）、当前 `max_agents` 上限（通过 `config get max_agents` 读取）、只读参照路径（若有）、本节点注意事项及必读文档
- **`light` 节点**：你自己完成实施、核验与写 `report.md`。
- **并行分组编辑**：操作一致时可并行派多个 subagent（受 `max_agents` 限制），它们**只改文件，不验证、不提交**；全数返回后再串行派一个集成验证 subagent 负责总验并出报告。
- 收到 `report.md` 后核对四项是否齐全，含糊则要求补交。

### 附加阶段

- 若 `config describe` 返回的激活指南要求在执行后运行附加阶段，按该指南的规则执行；若无此类激活指南或已被 `method` 跳过，直接进入收尾。

### 报告规范

报告统一放在 `.superworker/nodes/<节点 uuid>/` 根下（不建阶段子目录）：首轮执行 `report.md`、节点总回执 `run.md`，以及激活指南要求写入的各阶段报告。原始输出、长引用与探针数据放同目录 `temp/`，报告只写路径。

- `report.md` 等执行回执保持简洁（几十行）：做了什么、改了哪、核验读数，一行一条；一个节点只留一份 `report.md`。
- 只写读者手上没有的信息；过期读数直接覆盖或删除，不留旧指针。

## 收尾

按顺序执行以下 9 步（仅第 1、2 步并行）：

> Codex 交付消息指定节点与工作区。先完成核验及所需清理，再交票。第 6 步可能立即启动依赖节点。无法完成必要前置工作时说明阻塞，勿报告成功。

| 步骤 | 动作 |
|---|---|
| 1. 收尾前指南动作 | 若已加载的指南声明了收尾前动作，按指南执行；否则跳过 |
| 2. 写 `run.md` | 在主树写 `.superworker/nodes/<uuid>/run.md`（四节：做了什么、自主决策清单、已知未解决项、已核事实 + 改动清单与报告路径；若有第 1 步产物一并补入）。「已核事实」仅记录本轮运行事实（工作树路径、出口分支、验证读数、项目约定、已加载指南路径），不抄录 `config` 配置值 |
| 3. 提交 / 合回 | 仅在用户许可和项目规则内操作，必要变更在交票前完成 |
| 4. 最终核验 | 按激活指南与 `spec.md` 完成判定逐条核验交付物、命令读数与格式标准 |
| 5. 自查 | 核对指令清单无遗漏；交付物、报告集、`.superworker/nodes/<uuid>/temp/` 各归其位（`temp/` 永不进版本库） |
| 6. 关节点 | 执行聊天按[收尾指南](docs/close-and-handoff.md)带 `delivery` 先 `handoff`，再 `settle`。管线节点成功结算后由工具调用一次 Core |
| 7. 提交记录 | 只按明确授权处理本节点记录，不纳入并发节点的修改 |
| 8. Push | 不自动推送，涉及发布或远端写入须另有授权 |
| 9. 推进 | 读取结算回执和下一步，禁止重复调用 `advance`。不明回执交人工核对 |

- **进入第 6 步前，读 [`docs/close-and-handoff.md`](docs/close-and-handoff.md)**，获取 `handoff -o` 读数口径、`checkpoint` / 维护节点 / `failed` & `stopped` 及 `advance` 动作处理。
- **手动触发**　没有交付令牌时只汇报本次任务结果，跳过第 6、9 步。
- **面向用户的停点沟通**：仅在需要人类介入或等待用户拍板时（`manual` 模式对话、`checkpoint` 停点、`auto` 遇到卡死或需求冲突上报）读取并遵守 [`../shared/talking.md`](../shared/talking.md)。`auto` 模式下派发 subagent 等唤醒、以及正常跑完收尾，无需读取 `talking.md`。

## 参照与反模式

本技能由宿主原生技能提供器直接提供：下方相对路径以本 `SKILL.md` 所在目录为基准解析（传给 subagent 时必须展开为绝对路径）；随环境或策略按需启用的附加指南，其绝对路径直接由 `config describe` 的 `guides:` 块给出：

- 契约、状态机与不变量：[`docs/conduct-state.md`](docs/conduct-state.md)
- 手动开局与选线：[`docs/startup.md`](docs/startup.md)
- 收尾命令、交接单读数与 `advance` 动作：[`docs/close-and-handoff.md`](docs/close-and-handoff.md)
- 节点归属与 `unassigned` 收编：[`docs/conduct-node-tags.md`](docs/conduct-node-tags.md)
- 派发通路与宿主接力机制：[`docs/conduct-dsh-dispatch.md`](docs/conduct-dsh-dispatch.md)
- 角色卡：`subagent-prompts/execute.md`
- 生效配置与激活指南：`config describe`；插件清单与诊断：`doctor`
- **反模式**：开工前读 [`anti-patterns.md`](anti-patterns.md) 对照自查。
