---
name: sw-issue-scan
description: 扫描项目代码发现尚未入池的质量债并入库，同时核对已有条目是否仍然存在。
disable-model-invocation: true
---

> **Codex 规划入口边界（本插件生产入口，优先于下文）**：当前 Codex 插件经唯一 `superworker` 工具开放**规划面**——读回：帮助、工作区识别、规划查询（`plan` 读图、`dag`/`cycle`/`config`/`session` 等只读查询、`cycle preflight` 选型校验）、宿主与模型发现（`hosts` 先发现可达宿主、`hosts --models <host>` 只向点名宿主定向查询）与无副作用的派发预演（`dispatch <cycle> --dry-run`）及整线推进的只读预览（`advance <cycle> --preview`）；规划写入：建线 `cycle create`、建点与批量建点 `dag add`（含 `--from-file` 批量与 `--cycle` 出生染线）、连边 `dag depend`、选型写入 `config set`（仅项目/线/节点层，`--global` 拒绝）、节点意图与规格 `node docs`、认领选中任务 `hold <node> --cycle <线名>`。整线授权与受限推进面（与单节点 `authorize` 授权严格分开命名与校验）：`cycle grant <cycle>` 以 `grant` 载荷签发整线授权（逐节点点名 host/model(/effort)、并发上限与停手语义；通配、空 nodes 与任何绕过人工门的字段一律拒绝）；`advance <cycle>` 在绑定入口调度方 `codex-planning-entry` 的有效整线授权下恰好推进一波——回执只是接单回执、不是完成结算，遇待核对停手，绝不自动继续，下一波永远是一次新的显式调用；`advance <cycle> --stop` 以 `grant` 载荷点名归属调度方随时撤销授权。桌面接力 `desktop-launcher-relay` 只接受当前启动已监听的工作区和线，授权可能立即派单，退出后须重新授权。整线外派要求宿主支持 `execute-only-v1`，遇 `manual-handoff` 必须停下，禁止自动改走单节点派发；codex 路由的节点在这里也保持两步——一波只建聊天，侧栏可见确认与 `--visible` 唯一一轮仍归用户。规划写入只作用于 cwd 指定的工作区。真实派发只在用户明确授权时开放：`dispatch <cycle>` 带 `authorize` 载荷（点名恰好一个已认领节点），由节点路由的宿主词选择通道——`dsh` 和 `antigravity` 经共享引擎认领，由各自的本机门牌接单（Antigravity 先查 `hosts --models antigravity`，显式选带档位的模型 ID，不单配 effort）；`codex`（驱动宿主）走两步桌面交付：先在正在运行的桌面上新建并命名一个聊天（尚无模型请求，共享服务须已广播创建事件），待用户确认侧栏可见后，同一行加 `--visible` 才发出唯一一轮。一次授权只覆盖这一个节点；回执只是接单回执、不是完成结算，回执不明保持待核对，绝不自动重发、不轮询。桌面派发节点的收尾是唯一放开的结算：`handoff`/`settle` 只在携带 `delivery` 交付令牌（被派聊天在提示里收到的那个，入口对照工作区交付记录核验）时放行，一个聊天只能收尾它自己那个节点。起跑、自动接力与超范围收尾（`cycle start`、`cycle add`、`init`、上游引擎自身的无限制 advance 与无授权推进——入口的 `advance` 只开放上述受限三面、不带交付令牌的 `handoff`/`settle`、`dag rm/update/split/status/approve/revive/undepend`、`cycle start/add/close/...`、`config unset`、`git commit/push` 等）仍被入口拒绝；除授权的单节点派发与绑定本入口的整线授权下的受限推进外不开会话、不排队、不占位，也不转发给其他宿主。宿主与模型清单只是规划读数，列得出模型不代表已具备执行能力，更不代表已派发；未经用户的明确授权本入口不派发任何任务。不得改用命令行、直接调用引擎或其他宿主绕过本限制。下文保留上游流程与只读事实作参考；其中涉及起跑/派发、派 subagent、执行循环、提交或推送的祈使句均为上游语义，本阶段不执行/不开放，也不得用原生 subagent、git 提交或推送代跑；只如实向用户说明未开放。

# sw-issue-scan

> 所属插件：`issue`（随插件安装/卸载）。
> 调用方：用户（`/sw-issue-scan`）或指挥者（管线节点 `spec.md` 的 `method: ` 行点名）。
> 职责：扫描新债并入池，同时核对在位条目是否存活。
> 是否派发 subagent：是，仅一层（scan）；被派发的执行者若读到此文件，停手回报。

扫描阶段**不修代码、不与用户讨论、不裁定 `decision`**——新条目一律保持默认 `unknown`，裁定留给后续 `/sw-issue-discuss`（扫描时做的裁定等到动手时容易过期）。

池子工具与口径见 [`../sw-issue-repair/pool.md`](../sw-issue-repair/pool.md)。所有管线命令均通过 `superworker` 工具调用（传 `word` 与 `args`，加 `help` 查看用法）。

## 派发前输入

派发 scan subagent 前，先理清项目模块划分、架构约定与代码范围，并通过 `issue status` 拿计数、`issue list` 拿**在位条目清单**（默认只列未结的），供本轮存活核对使用。

## 派发扫描

按 **模块 × 维度** 拆分扫描面（使用带写工具的 subagent，发现需落盘），每个扫描面只覆盖一份目标。维度为：重复代码、职责越界、结构问题；模块仅有一两个时可自行合并维度。

按 `config get max_agents` 的并发上限控制批次：**单个 subagent 可承担多个扫描面**，据此决定合并与分批。

每个 prompt 必须包含：

- 角色卡绝对路径：`<本技能目录>/scan.md`（角色、输出格式与禁令均在其中）
- 项目架构约定与分配的文件清单（承担几份就列几份）
- 在位条目清单（用于存活核对）
- 输出路径：`.superworker/meta/scan/<module-slug>.json`（承担几份就写几个文件，每份对应一个文件）

等整批 subagent 全部返回后再进入合并。

## 合并入库

1. 读取所有 `.superworker/meta/scan/*.json`
2. **去重合并**：若两条发现的 `files` 有交集，且（`functions` 有交集或 `description` 语义相近），合并为一条——保留描述更详细的一份，吸收另一份的 `files` 与 `functions`；检查 `description` 与 `suggestion`，**删去易漂移的行号**（只留文件、函数/符号名与语义定位）
3. **批量入池**：执行 `add --from-file <合并后的>.json --auto-id`（行格式见 [`../sw-issue-repair/pool.md`](../sw-issue-repair/pool.md)「批量操作」一节，禁止逐条 `add`）；跨多文件且需设计新组件的条目在行文件的对应行写入 `plan_path` 字段
4. **存活核对**：汇总各 scan 返回的 `alive_ids` → 执行 `mark <ids>`（仅累加 `check_count` 并报告 `candidates`，**绝不改状态**）。关闭条目只能逐条 `resolve <id> --reason`，且仅在该条目有 scan 明确的「三层定位均找不到」报告时执行；刚入库的新条目不在名单中属正常现象
5. 清理 `.superworker/meta/scan/` 下的临时文件
6. 汇报：新增 N 条（按严重度分布）、存活核对结果、`candidates` 名单

## 边界

- **仅用户或指挥者可运行**：本技能会派发 subagent
- 不修代码、不改 spec、不建 DAG 节点——任务排序属于 DAG
- 遇到「应进图的新功能」在汇报中记一句提示用户，由 `/sw-route` 建节点
- 大规模重构信号单独立条，阈值与口径见 [`../sw-issue-repair/pool.md`](../sw-issue-repair/pool.md)

## 反模式

开始前对照 [`anti-patterns.md`](anti-patterns.md) 自查。
