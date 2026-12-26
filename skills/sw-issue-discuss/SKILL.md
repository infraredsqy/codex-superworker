---
name: sw-issue-discuss
description: issue 池的人机交互入口：记录新条目、查看现状、复核并逐批裁定 external 条目。
disable-model-invocation: true
---

> **Codex 规划入口边界（本插件生产入口，优先于下文）**：当前 Codex 插件经唯一 `superworker` 工具开放**规划面**——读回：帮助、工作区识别、规划查询（`plan` 读图、`dag`/`cycle`/`config`/`session` 等只读查询、`cycle preflight` 选型校验）、宿主与模型发现（`hosts` 先发现可达宿主、`hosts --models <host>` 只向点名宿主定向查询）与无副作用的派发预演（`dispatch <cycle> --dry-run`）及整线推进的只读预览（`advance <cycle> --preview`）；规划写入：建线 `cycle create`、建点与批量建点 `dag add`（含 `--from-file` 批量与 `--cycle` 出生染线）、连边 `dag depend`、选型写入 `config set`（仅项目/线/节点层，`--global` 拒绝）、节点意图与规格 `node docs`、认领选中任务 `hold <node> --cycle <线名>`。整线授权与受限推进面（与单节点 `authorize` 授权严格分开命名与校验）：`cycle grant <cycle>` 以 `grant` 载荷签发整线授权（逐节点点名 host/model(/effort)、并发上限与停手语义；通配、空 nodes 与任何绕过人工门的字段一律拒绝）；`advance <cycle>` 在绑定入口调度方 `codex-planning-entry` 的有效整线授权下恰好推进一波——回执只是接单回执、不是完成结算，遇待核对停手，绝不自动继续，下一波永远是一次新的显式调用；`advance <cycle> --stop` 以 `grant` 载荷点名归属调度方随时撤销授权。桌面接力 `desktop-launcher-relay` 只接受当前启动已监听的工作区和线，授权可能立即派单，退出后须重新授权。整线外派要求宿主支持 `execute-only-v1`，遇 `manual-handoff` 必须停下，禁止自动改走单节点派发；codex 路由的节点在这里也保持两步——一波只建聊天，侧栏可见确认与 `--visible` 唯一一轮仍归用户。规划写入只作用于 cwd 指定的工作区。真实派发只在用户明确授权时开放：`dispatch <cycle>` 带 `authorize` 载荷（点名恰好一个已认领节点），由节点路由的宿主词选择通道——`dsh` 和 `antigravity` 经共享引擎认领，由各自的本机门牌接单（Antigravity 先查 `hosts --models antigravity`，显式选带档位的模型 ID，不单配 effort）；`codex`（驱动宿主）走两步桌面交付：先在正在运行的桌面上新建并命名一个聊天（尚无模型请求，共享服务须已广播创建事件），待用户确认侧栏可见后，同一行加 `--visible` 才发出唯一一轮。一次授权只覆盖这一个节点；回执只是接单回执、不是完成结算，回执不明保持待核对，绝不自动重发、不轮询。桌面派发节点的收尾是唯一放开的结算：`handoff`/`settle` 只在携带 `delivery` 交付令牌（被派聊天在提示里收到的那个，入口对照工作区交付记录核验）时放行，一个聊天只能收尾它自己那个节点。起跑、自动接力与超范围收尾（`cycle start`、`cycle add`、`init`、上游引擎自身的无限制 advance 与无授权推进——入口的 `advance` 只开放上述受限三面、不带交付令牌的 `handoff`/`settle`、`dag rm/update/split/status/approve/revive/undepend`、`cycle start/add/close/...`、`config unset`、`git commit/push` 等）仍被入口拒绝；除授权的单节点派发与绑定本入口的整线授权下的受限推进外不开会话、不排队、不占位，也不转发给其他宿主。宿主与模型清单只是规划读数，列得出模型不代表已具备执行能力，更不代表已派发；未经用户的明确授权本入口不派发任何任务。不得改用命令行、直接调用引擎或其他宿主绕过本限制。下文保留上游流程与只读事实作参考；其中涉及起跑/派发、派 subagent、执行循环、提交或推送的祈使句均为上游语义，本阶段不执行/不开放，也不得用原生 subagent、git 提交或推送代跑；只如实向用户说明未开放。

# sw-issue-discuss

> 所属插件：`issue`（随插件安装/卸载）。
> 调用方：用户（`/sw-issue-discuss`）。
> 职责：读写 issue 池并做裁定——录入条目、报告现状、复核并逐批敲定 `autofix` / `external`。
> 是否派发 subagent：否。批量修复走 `/sw-issue-repair`，代码扫描走 `/sw-issue-scan`。

池子的工具用法与字段口径见 [`../sw-issue-repair/pool.md`](../sw-issue-repair/pool.md)。所有管线命令均通过 `superworker` 工具调用（传 `word` 与 `args`，加 `help` 查看用法）。

## 识别用户意图

| 用户输入示例 | 处理方式 |
|---|---|
| 「hover 时高亮盖住了展开箭头」 | **记录**：生成 kebab-case id，执行 `add --id <kebab-case-id> --severity P3 --decision unknown --source manual --title "<原话>"`，回复「已记：`<id>`」 |
| 「池子里现在有多少」 | **看现状**：执行 `status` + `top --limit 10`，报告总数及按严重度、`source` 的分布 |
| 「那条修好了」 | **关闭**：用 `search` 定位后执行 `resolve <id>`；存在歧义时列出候选项请用户确认 |
| 「陪我过一遍 external」 | **裁定**：先复核过滤，再逐批讨论 |
| 「把这条 bug 修了」 | 单条调试在当前会话直接处理；同域批量清债转 `/sw-issue-repair` |

记录新条目时不追问，一句话即可入库；若用户顺带提到了文件或模块，一并填入 `--module` / `--files` / `--description`。

## 裁定流程

### 1. 先复核，过滤伪 `external`

逐条检查 `decision=external` 的条目：若 `suggestion` 已明确到无需人工权衡，直接将改判结果写入批量行文件（`id` + `decision` + `reason`），通过一次 `update --from-file` 收掉。只把真正需要用户拍板的条目留到下一步。

### 2. 逐批讨论（每批 ≤4 个决策）

超出 4 个决策会消耗判断力，其余留到下一批。

- **呈现方式**：遵循 [`../shared/talking.md`](../shared/talking.md)——一次只呈现一个取舍点，交代清要定的分叉、影响、选项与建议，语言层级按 `config get answer` 输出。内部坐标（函数名、变量名、行号、调用链）留在条目本身供执行者读取，不直接堆给用户。
- **落定方式**：用户定案后逐条落定；同批共享同一 `reason` 的用 `update <id…>` / `reject <id…>` 一次提交，每条 `reason` 不同的走 `update --from-file`：
  - **简单问题**（单一函数提取、常量替换，约 5 行改动）→ `update <id> --decision autofix --status open --reason "<用户裁定结论>"`
  - **复杂问题**（跨多文件、需设计新接口）→ 先将设计写入 `.superworker/issues/specs/<id>.md`，再执行 `update <id> --decision autofix --status open --plan-path <path> --reason "<用户裁定结论>"`
  - **不修** → `reject <id> --reason "<原因>"`
  - **暂缓** → `acknowledge <id> --reason "<等待条件>"`
- **`--reason` 必须写清结论本身**（如「统一报错」），禁止只写「已讨论」——后续执行者只能看到这一句。
- 每批结束时报告剩余 `external` 条数。

## 边界

| 场景 | 处理方式 |
|---|---|
| 深入讨论单条实现细节 | 建议转 `/sw-conduct`（在准备阶段对齐需求与代码） |
| 大规模重构信号 | 单独立条（阈值与口径见 [`../sw-issue-repair/pool.md`](../sw-issue-repair/pool.md)），建议转 `/sw-route` 建节点进图 |
| 批量修复 | `/sw-issue-repair` |
| 刷新 issue 池 | `/sw-issue-scan` |
| 需要进图的新功能 | `/sw-route` |

## 反模式

开始前对照 [`anti-patterns.md`](anti-patterns.md) 自查。
