---
name: sw-instruct
description: 向项目指令清单追加一条约束，供后续管线会话遵循（仅限管线会话内使用）。
disable-model-invocation: true
---

> **Codex 规划入口边界（本插件生产入口，优先于下文）**：当前 Codex 插件经唯一 `superworker` 工具开放**规划面**——读回：帮助、工作区识别、规划查询（`plan` 读图、`dag`/`cycle`/`config`/`session` 等只读查询、`cycle preflight` 选型校验）、宿主与模型发现（`hosts` 先发现可达宿主、`hosts --models <host>` 只向点名宿主定向查询）与无副作用的派发预演（`dispatch <cycle> --dry-run`）；规划写入：建线 `cycle create`、建点与批量建点 `dag add`（含 `--from-file` 批量与 `--cycle` 出生染线）、连边 `dag depend`、选型写入 `config set`（仅项目/线/节点层，`--global` 拒绝）、节点意图与规格 `node docs`、认领选中任务 `hold <node> --cycle <线名>`。规划写入只作用于 cwd 指定的工作区。真实派发只在用户明确授权时开放：`dispatch <cycle>` 带 `authorize` 载荷（点名恰好一个已认领节点），由节点路由的宿主词选择通道——`dsh` 和 `antigravity` 经共享引擎认领，由各自的本机门牌接单（Antigravity 先查 `hosts --models antigravity`，显式选带档位的模型 ID，不单配 effort）；`codex`（驱动宿主）走两步桌面交付：先在正在运行的桌面上新建并命名一个聊天（尚无模型请求，共享服务须已广播创建事件），待用户确认侧栏可见后，同一行加 `--visible` 才发出唯一一轮。一次授权只覆盖这一个节点；回执只是接单回执、不是完成结算，回执不明保持待核对，绝不自动重发、不轮询。桌面派发节点的收尾是唯一放开的结算：`handoff`/`settle` 只在携带 `delivery` 交付令牌（被派聊天在提示里收到的那个，入口对照工作区交付记录核验）时放行，一个聊天只能收尾它自己那个节点。起跑、自动接力与超范围收尾（`cycle start`、`cycle add`、`init`、`advance`、不带交付令牌的 `handoff`/`settle`、`dag rm/update/split/status/approve/revive/undepend`、`cycle start/add/close/...`、`config unset`、`git commit/push` 等）仍被入口拒绝；除授权的单节点派发外不开会话、不排队、不占位，也不转发给其他宿主。宿主与模型清单只是规划读数，列得出模型不代表已具备执行能力，更不代表已派发；未经用户的明确授权本入口不派发任何任务。不得改用命令行、直接调用引擎或其他宿主绕过本限制。下文保留上游流程与只读事实作参考；其中涉及起跑/派发、派 subagent、执行循环、提交或推送的祈使句均为上游语义，本阶段不执行/不开放，也不得用原生 subagent、git 提交或推送代跑；只如实向用户说明未开放。

# sw-instruct

> 适用对象：用户，仅限 `sw-route` / `sw-conduct` 会话内（宿主每轮自动注入指令清单；关闭 `injectInstructions` 时不注入）。
> 职责：将用户的一句话**原话**记入项目指令清单。
> 是否派发 subagent：否。

若在非管线会话中调用，直接提示调用位置不对，不写入清单。

所有管线命令均通过 `superworker` 工具调用（传 `word` 与 `args`，加 `help` 查看该词用法）。

将调用行中的约束**原话照抄**写入清单，`--scope` 为必填项，决定该条指令的可见范围：

```pwsh
# global：后续所有读取清单的会话均可见，持续生效
instruction add --text "<用户原话>" --scope global

# cycle：仅当前 cycle 内的会话可见，cycle 结束后失效
instruction add --text "<用户原话>" --scope cycle --cycle <id>
```

- **仅两级作用域**：`global` 与 `cycle`。只针对单个节点的约束不入清单，写入该节点的 `spec.md`。
- **多 cycle 并行**：必须显式指定 `--cycle <id>`，无法绑定时工具会拒绝写入。
- **即时生效**：写入后立即生效，后续读取清单的轮次会自动看到。
- **停机条件不入清单**：想在中途收手，把那个节点画成 `mode=checkpoint`——停点长在图里，看起来就是一个待批准的人闸。指令清单的条目不控制停机。
- **回执**：写入完成后，向用户报出条目的 `id` 与 `scope`。
