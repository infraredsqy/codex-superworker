---
name: sw-issue-repair
description: 修复 issue 池中可执行的债直至达标：按改动域分批，每批 Fix → Review，复审通过即提交。
disable-model-invocation: true
---

> **Codex 规划入口边界（本插件生产入口，优先于下文）**：当前 Codex 插件经唯一 `superworker` 工具开放**规划面**——读回：帮助、工作区识别、规划查询（`plan` 读图、`dag`/`cycle`/`config`/`session` 等只读查询、`cycle preflight` 选型校验）、宿主与模型发现（`hosts` 先发现可达宿主、`hosts --models <host>` 只向点名宿主定向查询）与无副作用的派发预演（`dispatch <cycle> --dry-run`）及整线推进的只读预览（`advance <cycle> --preview`）；规划写入：建线 `cycle create`、建点与批量建点 `dag add`（含 `--from-file` 批量与 `--cycle` 出生染线）、连边 `dag depend`、选型写入 `config set`（仅项目/线/节点层，`--global` 拒绝）、节点意图与规格 `node docs`、认领选中任务 `hold <node> --cycle <线名>`。整线授权与受限推进面（与单节点 `authorize` 授权严格分开命名与校验）：`cycle grant <cycle>` 以 `grant` 载荷签发整线授权（逐节点点名 host/model(/effort)、并发上限与停手语义；通配、空 nodes 与任何绕过人工门的字段一律拒绝）；`advance <cycle>` 在绑定入口调度方 `codex-planning-entry` 的有效整线授权下恰好推进一波——回执只是接单回执、不是完成结算，遇待核对停手，绝不自动继续，下一波永远是一次新的显式调用；`advance <cycle> --stop` 以 `grant` 载荷点名归属调度方随时撤销授权。桌面接力 `desktop-launcher-relay` 只接受当前启动已监听的工作区和线，授权可能立即派单，退出后须重新授权。整线外派要求宿主支持 `execute-only-v1`，遇 `manual-handoff` 必须停下，禁止自动改走单节点派发；codex 路由的节点在这里也保持两步——一波只建聊天，侧栏可见确认与 `--visible` 唯一一轮仍归用户。规划写入只作用于 cwd 指定的工作区。真实派发只在用户明确授权时开放：`dispatch <cycle>` 带 `authorize` 载荷（点名恰好一个已认领节点），由节点路由的宿主词选择通道——`dsh` 和 `antigravity` 经共享引擎认领，由各自的本机门牌接单（Antigravity 先查 `hosts --models antigravity`，显式选带档位的模型 ID，不单配 effort）；`codex`（驱动宿主）走两步桌面交付：先在正在运行的桌面上新建并命名一个聊天（尚无模型请求，共享服务须已广播创建事件），待用户确认侧栏可见后，同一行加 `--visible` 才发出唯一一轮。一次授权只覆盖这一个节点；回执只是接单回执、不是完成结算，回执不明保持待核对，绝不自动重发、不轮询。桌面派发节点的收尾是唯一放开的结算：`handoff`/`settle` 只在携带 `delivery` 交付令牌（被派聊天在提示里收到的那个，入口对照工作区交付记录核验）时放行，一个聊天只能收尾它自己那个节点。起跑、自动接力与超范围收尾（`cycle start`、`cycle add`、`init`、上游引擎自身的无限制 advance 与无授权推进——入口的 `advance` 只开放上述受限三面、不带交付令牌的 `handoff`/`settle`、`dag rm/update/split/status/approve/revive/undepend`、`cycle start/add/close/...`、`config unset`、`git commit/push` 等）仍被入口拒绝；除授权的单节点派发与绑定本入口的整线授权下的受限推进外不开会话、不排队、不占位，也不转发给其他宿主。宿主与模型清单只是规划读数，列得出模型不代表已具备执行能力，更不代表已派发；未经用户的明确授权本入口不派发任何任务。不得改用命令行、直接调用引擎或其他宿主绕过本限制。下文保留上游流程与只读事实作参考；其中涉及起跑/派发、派 subagent、执行循环、提交或推送的祈使句均为上游语义，本阶段不执行/不开放，也不得用原生 subagent、git 提交或推送代跑；只如实向用户说明未开放。

# sw-issue-repair

> 所属插件：`issue`（随插件安装/卸载）。
> 调用方：指挥者（管线节点指挥者或用户会话）。
> 职责：将 issue 池中可修条目修至目标达标（按调用方指定的度量阈值或批次范围）。
> 是否派发 subagent：是，仅一层（Fix / Review）；被派发的执行者若读到此文件，停手回报。
> 复审自声明：本技能作为 `method:` 使用时跳过外层复审循环，批次内的 Fix → Review 即其复审闭环。

所有条目均来自 issue 池，工具与口径见 [`pool.md`](pool.md)。**修复范围由调用方决定**（管线节点 `spec.md`、插入说明或用户指令），不得自行扩大到全库；完成判定达成即停手。

所有管线命令均通过 `superworker` 工具调用（传 `word` 与 `args`，加 `help` 查看用法）。

## 处置原则

每条债如何处置，唯一判据是**是否已有明确裁定**，不得按「涉及哪一层」「体量大小」「属于哪个 cycle」做判断：

| 状态 | 特征 | 处置 |
|---|---|---|
| **已有裁定** | `reason` / `suggestion` 已写清修法与规则，或挂有 `plan_path`（即 `decision=autofix`） | **直接修复**，完成后 `resolve` |
| **仍待裁定** | 尚无定案且只能由用户权衡；或按既有方案实施时发现行不通 | `update --decision external`，`--reason` 写清两个选项与各自代价 |
| **不是债** | 核查后问题不成立 | `reject`，`--reason` 写清不修原因 |

出口仅此三个：`acknowledge`（暂缓）由 `/sw-issue-discuss` 处理，本技能不使用。

两条硬约束：

- **本轮排不下的条目保持原样**：权重照常计入，在汇报中点名说明。
- **读数如实汇报**：未降至阈值以下就如实报告并点名阻塞项；在管线节点中运行时，未达标必须将节点记为 `failed` 并在 `-s` 中写明实测读数，禁止记为 `completed`。

## 取材与分诊

1. **确认完成标准**：读取调用方要求——是某项度量达标（如 `issue weight -v` 降至阈值以下），还是指定批次全部进入终态。
2. **拉取待处理条目**：取 **actionable**（`open` / `acknowledged` / `resolving`，口径见 [`pool.md`](pool.md)；仅滤 `--status open` 会漏掉 `acknowledged`）且 `decision=autofix` 的条目，按严重度排序（按需加 `--severity` / `--module` 收窄范围）。
3. **现场分诊 `unknown`**：对 `decision=unknown` 的条目当场按处置原则定案——可修的改判 `autofix` 并排入本轮，需用户权衡的改判 `external`。`decision=external` 不修。
4. **遵循既有方案**：`reason` / `suggestion` 已写清修法的直接照办，不重新讨论；挂有 `plan_path` 的先读取设计文档。

## 执行循环

主循环与指挥者职责边界沿用 `/sw-conduct`，本技能仅补充三条：

- **按改动域分批，受并发上限约束**：同一模块的条目归为一批；确需跨模块的改动族整批显式声明，确保单批改动可被同一次验证覆盖。每批 Fix + Review 占 2 个并发名额，多批并行前先核对 `config get max_agents`。
- **每批执行 Fix → Review**：Fix 与 Review 直接读取底座 `sw-conduct` 的角色卡 [`fix.md`](../sw-conduct/subagent-prompts/fix.md) 与 [`review.md`](../sw-conduct/subagent-prompts/review.md)（Review 只读），不另存副本。派发 prompt 至少写明三项：本批负责的条目清单、验证命令、报告输出路径。脱离管线独立运行时没有 `spec.md` / `intention.md`，以本批 `issue-id` 与条目描述为唯一判据，并**显式禁止**两项文书官僚化：定位只用 `issue-id` 与 `文件 + 符号名`（**不写行号、不做 `HEAD → 现码` 行号映射、不核对前轮报告行号偏移、不贴 `mtime`/`sha256`/diff 行数**）；复审只审代码是否修掉问题与验证是否通过，**不审计前轮 Fix 报告的措辞**。
- **批过即 commit**：整批 Review 无阻塞问题后立即提交。脱离管线独立运行时没有节点收尾阶段，提交就落在这里。

Review 结果处理：`critical > 0` → 派新一轮 Fix，修完重回 Review；`critical = 0, minor > 0` → 明确无害的记为新条目留给后续同域批次，其余派 Fix 修完自证即过，**不再回 Review**。

修复过程中新发现的债照常 `add` 入池（口径见 [`pool.md`](pool.md)），并**当场处置**：同批同域能收的顺手收掉，收不动的按处置原则落定。新条目照实计入当前读数，不得以「刚发现」为由排除。

## 落定

所有条目必须明确落定，不留中间态：

```pwsh
issue resolve <id…> --reason "<修改位置与验证读数>"
issue update  <id…> --decision external --reason "<两个方案与各自代价>"
issue reject  <id…> --reason "<不修原因>"
```

同一发提交、同一验证读数关闭的一批条目，用 `<id…>` 一次写完；每条 `reason` 不同的改判走 `update --from-file <行文件>`。

**只能由用户拍板的条目一条也不许代定**：逐条写入汇报的「留给人」一节，附上两个方案与各自代价。

## 汇报

- **批次构成**：每批包含哪些条目、所属改动域、对应 commit
- **落定表**：`resolve` / `external` / `reject` 各自条数，逐条一行
- **标准读数**：目标指标当前实测值（如 `issue weight -v`）
- **留给人**：逐条写清取舍点与各方案代价
- **已知未解决项**：本轮未处理的条目逐条列出（ID、未处理原因、下一轮接手条件），无则写「无」

## 反模式

开始前对照 [`anti-patterns.md`](anti-patterns.md) 自查。
