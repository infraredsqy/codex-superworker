/**
 * Scripted host adaptations for the skills synced from DSH `superworker-core`.
 *
 * Nothing here edits upstream. The sync script copies the chosen upstream-language skills,
 * applies the planning-entry banner to every SKILL.md, anchors each patch below to exact
 * upstream text (a missing anchor fails the sync rather than silently drifting), and overlays
 * the wholly rewritten host-action documents under `overlays/<lang>/`. The read-only upstream
 * facts stay in the generated skills; only the Codex planning boundary (planning writes open,
 * launch/dispatch/relay closed) and the start/relay instructions differ.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
export const SUPPORTED_LANGS = ['en', 'zh']

const ZH_BANNER = [
  '> **Codex 规划入口边界（本插件生产入口，优先于下文）**：当前 Codex 插件经唯一 `superworker` 工具开放**规划面**——读回：帮助、工作区识别、规划查询（`plan` 读图、`dag`/`cycle`/`config`/`session` 等只读查询、`cycle preflight` 选型校验）、宿主与模型发现（`hosts` 先发现可达宿主、`hosts --models <host>` 只向点名宿主定向查询）与无副作用的派发预演（`dispatch <cycle> --dry-run`）及整线推进的只读预览（`advance <cycle> --preview`）；规划写入：建线 `cycle create`、建点与批量建点 `dag add`（含 `--from-file` 批量与 `--cycle` 出生染线）、连边 `dag depend`、选型写入 `config set`（仅项目/线/节点层，`--global` 拒绝）、节点意图与规格 `node docs`、认领选中任务 `hold <node> --cycle <线名>`。整线授权与受限推进面（与单节点 `authorize` 授权严格分开命名与校验）：`cycle grant <cycle>` 以 `grant` 载荷签发整线授权（逐节点点名 host/model(/effort)、并发上限与停手语义；通配、空 nodes 与任何绕过人工门的字段一律拒绝）；`advance <cycle>` 在绑定入口调度方 `codex-planning-entry` 的有效整线授权下恰好推进一波——回执只是接单回执、不是完成结算，遇待核对停手，绝不自动继续，下一波永远是一次新的显式调用；`advance <cycle> --stop` 以 `grant` 载荷点名归属调度方随时撤销授权。桌面接力 `desktop-launcher-relay` 只接受当前启动已监听的工作区和线，授权可能立即派单，退出后须重新授权。整线外派要求宿主支持 `execute-only-v1`，遇 `manual-handoff` 必须停下，禁止自动改走单节点派发；codex 路由的节点在这里也保持两步——一波只建聊天，侧栏可见确认与 `--visible` 唯一一轮仍归用户。规划写入只作用于 cwd 指定的工作区。真实派发只在用户明确授权时开放：`dispatch <cycle>` 带 `authorize` 载荷（点名恰好一个已认领节点），由节点路由的宿主词选择通道——`dsh` 和 `antigravity` 经共享引擎认领，由各自的本机门牌接单（Antigravity 先查 `hosts --models antigravity`，显式选带档位的模型 ID，不单配 effort）；`codex`（驱动宿主）走两步桌面交付：先在正在运行的桌面上新建并命名一个聊天（尚无模型请求，共享服务须已广播创建事件），待用户确认侧栏可见后，同一行加 `--visible` 才发出唯一一轮。一次授权只覆盖这一个节点；回执只是接单回执、不是完成结算，回执不明保持待核对，绝不自动重发、不轮询。桌面派发节点的收尾是唯一放开的结算：`handoff`/`settle` 只在携带 `delivery` 交付令牌（被派聊天在提示里收到的那个，入口对照工作区交付记录核验）时放行，一个聊天只能收尾它自己那个节点。起跑、自动接力与超范围收尾（`cycle start`、`cycle add`、`init`、上游引擎自身的无限制 advance 与无授权推进——入口的 `advance` 只开放上述受限三面、不带交付令牌的 `handoff`/`settle`、`dag rm/update/split/status/approve/revive/undepend`、`cycle start/add/close/...`、`config unset`、`git commit/push` 等）仍被入口拒绝；除授权的单节点派发与绑定本入口的整线授权下的受限推进外不开会话、不排队、不占位，也不转发给其他宿主。宿主与模型清单只是规划读数，列得出模型不代表已具备执行能力，更不代表已派发；未经用户的明确授权本入口不派发任何任务。不得改用命令行、直接调用引擎或其他宿主绕过本限制。下文保留上游流程与只读事实作参考；其中涉及起跑/派发、派 subagent、执行循环、提交或推送的祈使句均为上游语义，本阶段不执行/不开放，也不得用原生 subagent、git 提交或推送代跑；只如实向用户说明未开放。',
].join('\n')

const EN_BANNER = [
  '> **Codex planning-entry boundary (this plugin production entry overrides anything below)**: the single `superworker` tool exposes a planning surface — read-back: help, workspace identification, planning queries (`plan` graph reading, the `dag`/`cycle`/`config`/`session` read-only queries, `cycle preflight` selection checks), host and model discovery (`hosts` discovers reachable hosts first, `hosts --models <host>` asks one named host only) and the no-side-effect dispatch rehearsal (`dispatch <cycle> --dry-run`) plus the read-only preview (`advance <cycle> --preview`) of one authorized whole-line wave; planning writes: `cycle create` (create a line), `dag add` (one node or a `--from-file` batch, birth coloring with `--cycle`), `dag depend` (wire edges), `config set` (selection knobs at the project/cycle/node layers of this workspace, never `--global`), `node docs` (node `intention.md`/`spec.md`) and `hold` (pin the selected task onto a line). The whole-line authorization and its restricted advance faces — strictly separate in name and validation from the single-node `authorize` payload: `cycle grant <cycle>` issues the one whole-line authorization with the `grant` payload (every unfinished node\u0027s explicit host/model(/effort), a concurrency ceiling, stop semantics; wildcards, empty node maps and any human-bypass field are refused); `advance <cycle>` runs exactly one wave under an active grant bound to this entry\u0027s own dispatcher `codex-planning-entry` — receipts are acceptance only, a pending-check stops the line, and nothing auto-continues (each wave is one explicit call); `advance <cycle> --stop` revokes the grant its `grant` payload names by owning dispatcher. The `desktop-launcher-relay` grant requires this launch to be listening for the exact workspace and cycle. Work may begin immediately. After exit, revoke the old grant and authorize again on the new launch. External waves require `execute-only-v1`. Stop on `manual-handoff` and never switch automatically to single-node dispatch. Codex nodes still use two steps — a wave only creates the chat, leaving the visible confirmation and the `--visible` single turn to the user. Planning writes act only on the workspace passed in cwd. Real dispatch opens only on the user\u0027s explicit authorization: `dispatch <cycle>` with the `authorize` payload naming exactly one held node, and the node\u0027s own host word picks the channel — `dsh` and `antigravity` use the same engine claim and their own local doors (select an explicit graded ID from `hosts --models antigravity` without separate effort), while `codex` (the driving host) runs a two-step desktop delivery: the first call creates and names one new chat on the running desktop with no model request (the shared service must have broadcast the creation), then, after the user confirms the chat is visible in the sidebar, the same line plus the bare `--visible` flag starts the single turn. One authorization covers that one node; receipts are acceptance receipts, never settlements, an unclear receipt stays pending check, and nothing is ever re-dispatched automatically or polled. The close-out of a desktop-delivered node is the one scoped settlement: `handoff`/`settle` answer only behind the `delivery` credential (the token the dispatched chat received in its prompt, verified against the workspace\u0027s delivery record), so one chat closes out exactly its own node. Launch, automatic relay and out-of-scope close-out (`cycle start`, `cycle add`, `init`, the upstream engine\u0027s unlimited advance and any unauthorized advance — the entry\u0027s `advance` opens only the three restricted faces above, `handoff`/`settle` without the delivery credential, `dag rm/update/split/status/approve/revive/undepend`, `cycle start/add/close/...`, `config unset`, `git commit/push`, ...) are refused by the entry; outside the authorized single-node dispatch and the restricted waves of a whole-line grant bound to this entry no session is opened, queued, parked or forwarded to another host. Host and model listings are planning readings only: listing a model never means execution capability exists, and without an explicit user authorization nothing is dispatched. Never bypass this boundary via the command line, the engine directly, or another host. Everything below keeps the upstream flow and read-only facts as reference; imperative lines about launching/dispatching, subagents, execution loops, commits or pushes are upstream semantics this phase does not execute, and native subagent tools, git commits or pushes must not be used instead; tell the user honestly what is not exposed.',
].join('\n')

const ZH_ROUTE_STEP5_FIND = [
  '先看是否立刻起跑（默认起跑，除非用户说明「先别跑」）：',
  '- **立刻起跑（默认）**：**读 [`docs/cycle-launch.md`](docs/cycle-launch.md)**，严格按「落线 → 提交 → `plan` / `preflight` 校验 → 起跑 / 交钥匙」执行。',
  '- **暂不起跑**：跳过落线与起跑，完成下方提交并回报拓扑与提交 SHA。',
].join('\n')

const ZH_ROUTE_STEP5_REPLACE = [
  '看用户是否要求立刻起跑。**Codex 本入口只做规划与授权派发，不自动起跑（第一阶段边界）**：',
  '- **立刻起跑（上游默认）**：**自动起跑在第一阶段不执行**。`cycle start`、`cycle add` 与上游引擎自身的无限制 `advance` 都会被规划入口拒绝，宿主不会自动开新会话；入口的 `advance` 只开放受限整线三面——`--preview` 只读预览、绑定 `codex-planning-entry` 的整线授权下的一波推进、`--stop` 停止（见 [`docs/cycle-launch.md`](docs/cycle-launch.md)）。建线（`cycle create`）、建点与出生染线（`dag add --cycle`）、连边（`dag depend`）、选型（`config set` 工作区层）与节点规格（`node docs`）这些规划写入可以经唯一工具完成。单节点交付在第一阶段由用户明确授权开放：先用 `hold <node> --cycle <线名>` 认领选中的任务，再以 `dispatch <cycle>` 带 `authorize` 载荷（点名恰好这一个节点）派发——路由在 `dsh` 或 `antigravity` 宿主时经共享引擎交给对应的本机门牌；路由在 `codex` 宿主（驱动宿主）时走两步桌面交付：先建聊天并确认侧栏可见，再加 `--visible` 发送唯一一轮。一次授权只覆盖一个节点，接单回执不是完成结算，回执不明保持待核对、绝不自动重发、不轮询；桌面派发节点的收尾（`handoff`/`settle`）只在该聊天出示交付令牌时经工具放行。`cycle preflight`、`dispatch <cycle> --dry-run` 与 `advance <cycle> --preview` 只是无副作用的只读校验/预演，不起跑。不得改用命令行、其他宿主或后台服务代跑；结算归执行宿主，本入口只读回结果。[`docs/cycle-launch.md`](docs/cycle-launch.md) 已按 Codex 规划入口适配：建线、校验、认领、授权派发与受限整线推进面可执行，自动起跑与无授权接力仍是上游语义参考。',
  '- **暂不起跑**：完成规划写入（建线、建点、连边、节点规格、选型）后收在只读汇报：用 `plan` / `cycle preflight` 读回就绪计划并向用户确认，不执行任何起跑动作。',
].join('\n')

const ZH_ROUTE_BOUNDARY_FIND = '- **sw-route（你）**：维护依赖图、编写 `intention.md` / `spec.md`、`config set`，以及经确认后的落线与起跑触发（只开出 `/sw-conduct` 会话）。不亲自执行节点或改工程代码。'

const ZH_ROUTE_BOUNDARY_REPLACE = '- **sw-route（你）**：维护依赖图、编写 `intention.md` / `spec.md`、`config set`，以及经确认后的落线与起跑触发（只开出 `/sw-conduct` 会话）。规划面写入（建线、建点/批量建点、连边、节点规格、选型）可经唯一 `superworker` 工具执行；起跑触发与 `/sw-conduct` 会话开启是上游语义（上游语义；Codex 第一阶段不执行/不开放）。不亲自执行节点或改工程代码。'

const ZH_CONDUCT_REDLINE_FIND = '4. **只派一层 subagent**：你派出的 subagent 严禁继续往下派。管线接力通过宿主开启新会话完成——计划返回 `dispatch` 时你交票即止，由宿主开启下一棒。'

const ZH_CONDUCT_REDLINE_REPLACE = '4. **只派一层 subagent**：你派出的 subagent 严禁继续往下派。上游语义里管线接力通过宿主开启新会话完成——计划返回 `dispatch` 时交票即止。**Codex 第一阶段例外（优先）**：自动接力不开放；上游引擎自身的 `advance`（无授权推进）不可达，入口的 `advance` 只开放受限整线三面（`--preview` 只读预览、绑定 `codex-planning-entry` 的整线授权下的一波推进、`--stop` 停止，见 `sw-route` 的 `cycle-launch.md`），conduct 侧不得把它当作自己的接力动作；`dispatch` 只在用户对单个已认领节点明确授权时经唯一工具派发（`dsh` 和 `antigravity` 宿主=各自的本机门牌；`codex` 宿主=当前桌面两步交付：建聊天、确认侧栏可见、`--visible` 发送唯一一轮；接单回执不是完成结算，回执不明保持待核对、绝不自动重发），不得把授权派发当作自动接力，也不得改走命令行或其他宿主。'

const ZH_CONDUCT_DUTY_FIND = '> 职责：把单个 DAG 节点从准备带到收尾（准备 → 执行 → 按激活指南执行附加阶段 → 收尾），再决定派发下一棒或停手'

const ZH_CONDUCT_DUTY_REPLACE = '> 职责：把单个 DAG 节点从准备带到收尾（准备 → 执行 → 按激活指南执行附加阶段 → 收尾），再决定派发下一棒或停手（上游语义；Codex 第一阶段不执行/不开放）'

const ZH_CONDUCT_MODE_AUTO_FIND = '| `auto` | 跑 | 自动接力，交票即止；仅卡死或需求冲突时上报用户 |'

const ZH_CONDUCT_MODE_AUTO_REPLACE = '| `auto` | 跑 | 自动接力，交票即止；仅卡死或需求冲突时上报用户（上游语义；Codex 第一阶段不执行/不开放） |'

const ZH_CONDUCT_CLOSE_ANCHOR = '按顺序执行以下 9 步（仅第 1、2 步并行）：'

const ZH_CONDUCT_CLOSE_OVERRIDE = [
  ZH_CONDUCT_CLOSE_ANCHOR,
  '',
  '> **Codex 第一阶段收尾覆盖规则（优先于下表与相关文档）**：本阶段生产入口开放规划面写入（建线/建点/连边/节点规格/选型）与一项授权交付。conduct 侧的收尾写入只有一条例外：**桌面派发的节点**由被派聊天出示 `delivery` 交付令牌（提示里收到的那个）经工具先 `handoff` 再 `settle`，且只限它自己那个节点；conduct 自己不调用 `advance`——上游引擎的无限制 advance 不可达，入口的 `advance` 只开放受限整线三面（只读预览、绑定 `codex-planning-entry` 的整线授权下的一波推进、`--stop` 停止），且绑定桌面接力的授权归那个调度方，宿主不会自动开新聊天。无令牌、其他节点或规划端主动收尾一律拒绝。不要绕过这些拒绝，也不得改用命令行、DSH、Antigravity 或后台服务代跑。收尾只汇总只读结果并向用户说明收尾写入与接力未开放；下表及 `docs/` 里关于这些命令的文字仅作上游语义的只读参考。',
].join('\n')

const ZH_CONDUCT_ROW6_FIND = '| 6. 关节点 | 仅 `[pipeline]` 派发执行：`handoff --form` → `handoff` → `settle`（详规见 [`docs/close-and-handoff.md`](docs/close-and-handoff.md)）；若激活指南要求 `settle` 后清理，务必在 `advance` 前完成 |'

const ZH_CONDUCT_ROW6_REPLACE = '| 6. 关节点 | **规划端不执行**（收尾写入只对桌面派发的节点、由被派聊天出示 `delivery` 令牌时经工具放行；无令牌、其他节点或规划端一律拒绝；见上方覆盖规则）。上游语义参考：仅 `[pipeline]` 派发执行 `handoff --form` → `handoff` → `settle`（详规见 [`docs/close-and-handoff.md`](docs/close-and-handoff.md)）；若激活指南要求 `settle` 后清理，务必在 `advance` 前完成 |'

const ZH_CONDUCT_ROW9_FIND = '| 9. 推进 | 执行 `advance --cycle <cycle> --json` 并按返回的 `action` 收手或提示（详规见 [`docs/close-and-handoff.md`](docs/close-and-handoff.md)） |'

const ZH_CONDUCT_ROW9_REPLACE = '| 9. 推进 | **Codex 第一阶段不执行**：conduct 不调用上游引擎的 `advance`（不可达）；入口的 `advance` 只开放受限整线三面（只读预览、整线授权下的一波推进、`--stop` 停止，见 `sw-route` 的 `cycle-launch.md`），宿主不会自动接力，也不得改用命令行或其他宿主（见上方覆盖规则）。上游语义参考：执行 `advance --cycle <cycle> --json` 并按返回的 `action` 收手或提示（详规见 [`docs/close-and-handoff.md`](docs/close-and-handoff.md)） |'

const EN_ROUTE_STEP5_FIND = [
  'Check whether to run immediately (default unless the user says "not yet"):',
  '- **Run immediately (default)**: **read [`docs/cycle-launch.md`](docs/cycle-launch.md)** and follow its exact order—land cycle → commit → verify `plan` / `preflight` → start / hand over keys.',
  '- **Not running now**: skip landing and launching; make the commit below and report the SHA and topology.',
].join('\n')

const EN_ROUTE_STEP5_REPLACE = [
  'Check whether the user asked to run now. **In Codex this entry plans and, on an explicit user authorization, delivers one node to its selected host — it never auto-launches (phase-1 boundary)**:',
  '- **Run immediately (upstream default)**: **automatic launching is not executed in phase 1**. `cycle start`, `cycle add` and the upstream engine\'s unlimited `advance` are refused by the planning entry, and no host auto-opens a session; the entry\'s `advance` opens only its three restricted whole-line faces — `--preview` (read-only), one wave under a whole-line grant bound to `codex-planning-entry`, and `--stop` (see [`docs/cycle-launch.md`](docs/cycle-launch.md)). The planning writes are available through the single tool — `cycle create`, `dag add` (with `--from-file` batches and `--cycle` birth coloring), `dag depend`, `config set` (workspace layers) and `node docs`. The single-node delivery opens in phase 1 only on the user\u0027s explicit authorization: pin the selected task with `hold <node> --cycle <line>`, then fire `dispatch <cycle>` with the `authorize` payload naming exactly that one node — a `dsh` or `antigravity` route uses the shared engine and the corresponding local door, while a route at the `codex` host (the driving host) runs a two-step desktop delivery: create the chat, confirm it is visible in the sidebar, then re-send the same line with `--visible` to start the single turn. One authorization covers one node, the receipt is acceptance only, an unclear receipt stays pending check, and nothing is re-dispatched automatically or polled; the close-out (`handoff`/`settle`) of a desktop-delivered node answers only for the chat that presents its delivery token. `cycle preflight`, `dispatch <cycle> --dry-run` and `advance <cycle> --preview` are only side-effect-free read-only checks/rehearsals and launch nothing. Do not bypass with the command line, another host or a background service; read the result back from the ledger instead. [`docs/cycle-launch.md`](docs/cycle-launch.md) is overlaid for the Codex planning entry: line creation, checks, the claim, the authorized dispatch and the restricted whole-line faces are executable, automatic launching and unauthorized relay remain upstream reference.',
  '- **Not running now**: finish the planning writes (line, nodes, edges, node documents, selection) and stop at a read-only report: read the ready plan back with `plan` / `cycle preflight` and confirm with the user; run nothing.',
].join('\n')

const EN_CONDUCT_REDLINE_FIND = '4. **One layer of subagents only**: subagents you dispatch must never dispatch further subagents. Pipeline continuation happens via new sessions opened by the host—when the plan returns `dispatch`, hand off and stop.'

const EN_CONDUCT_REDLINE_REPLACE = '4. **One layer of subagents only**: subagents you dispatch must never dispatch further subagents. Upstream, pipeline continuation happens via new sessions opened by the host—when the plan returns `dispatch`, hand off and stop. **Codex phase-1 exception (takes precedence)**: automatic relay is not exposed; the upstream engine\'s `advance` (unauthorized advance) is unreachable and the entry\'s `advance` opens only its three restricted whole-line faces (`--preview` read-only, one wave under a whole-line grant bound to `codex-planning-entry`, `--stop` — see the `cycle-launch.md` document of `sw-route`), which conduct never reads as its own relay action; `dispatch` runs only when the user explicitly authorizes one pinned node through the single tool — a `dsh` or `antigravity` route reaches its own local door, a `codex` route runs the two-step desktop delivery (create the chat, confirm sidebar visibility, `--visible` sends the single turn; the receipt is acceptance, never settlement; an unclear receipt stays pending check and nothing re-dispatches automatically). Never read that authorized dispatch as automatic relay, and never route around this via the command line or another host.'

const EN_CONDUCT_CLOSE_ANCHOR = 'Execute these 9 steps in order (only Steps 1 and 2 run in parallel):'

const EN_CONDUCT_CLOSE_OVERRIDE = [
  EN_CONDUCT_CLOSE_ANCHOR,
  '',
  '> **Codex phase-1 close-out override (takes precedence over the table and related docs)**: the production entry exposes the planning writes (line/node/edge/node-document/selection) and one authorized delivery. Conduct-side close-out has exactly one exception: a **desktop-delivered node** is closed out by its dispatched chat presenting the `delivery` token (the one its prompt carried) through the tool — `handoff` first, then `settle`, and only for its own node; conduct never calls `advance` itself — the upstream engine\'s unlimited advance is unreachable and the entry\'s `advance` opens only its three restricted whole-line faces (read-only preview, one wave under a whole-line grant bound to `codex-planning-entry`, `--stop`), while a grant bound to the desktop relay belongs to that scheduler; the host never relays automatically. Calls without the token, for another node, or from the planning side are refused. Never route around these refusals via the command line, DSH, Antigravity or a background service. Close out by summarizing only read-only results and telling the user that closing and relay are not exposed; the table and `docs/` text about those commands remain only as upstream semantic reference.',
].join('\n')

const EN_CONDUCT_ROW6_FIND = '| 6. Close node | Pipeline (`[pipeline]`) only: `handoff --form` → `handoff` → `settle` (see [`docs/close-and-handoff.md`](docs/close-and-handoff.md)); complete any post-`settle` cleanup required by active guides before running `advance` |'

const EN_CONDUCT_ROW6_REPLACE = '| 6. Close node | **Not executed by the planning side** (close-out writes answer only for a desktop-delivered node whose chat presents the `delivery` token; without it, for another node, or from the planning side they are refused; see the override above). Upstream reference: Pipeline (`[pipeline]`) only: `handoff --form` → `handoff` → `settle` (see [`docs/close-and-handoff.md`](docs/close-and-handoff.md)); complete any post-`settle` cleanup required by active guides before running `advance` |'

const EN_CONDUCT_ROW9_FIND = '| 9. Advance | Run `advance --cycle <cycle> --json` and follow its `action` (see [`docs/close-and-handoff.md`](docs/close-and-handoff.md)) |'

const EN_CONDUCT_ROW9_REPLACE = '| 9. Advance | **Not executed in Codex phase 1**: conduct never calls the upstream engine\'s `advance` (unreachable); the entry\'s `advance` opens only its three restricted whole-line faces (read-only preview, one wave under a whole-line grant, `--stop` — see the `cycle-launch.md` document of `sw-route`), the host will not relay automatically, and the command line or another host must not be used instead (see the override above). Upstream reference: run `advance --cycle <cycle> --json` and follow its `action` (see [`docs/close-and-handoff.md`](docs/close-and-handoff.md)) |'

// Phase-1 in-place qualifiers for the remaining actionable lines of sw-route/sw-conduct
// (review-2 m3): every write/execution-loop/commit/push instruction below is either rewritten to
// a read-only summary or explicitly marked as upstream semantics that phase 1 does not execute.
const ZH_ROUTE_FLOW_NOTE_FIND = '先判别用户请求属于哪种场景，只走对应分支、只读需要的模块：'

const ZH_ROUTE_FLOW_NOTE_REPLACE = [
  ZH_ROUTE_FLOW_NOTE_FIND,
  '',
  '> **Codex 规划入口流程限定**：以下流程中「纯查图」按只读查询执行；「改图」「已收敛建图」「需求未收敛」分支里的规划写入（建线、建点、连边、节点规格、选型）可经唯一 `superworker` 工具执行；起跑/派发、派 subagent 执行任务与提交推送是上游语义，本阶段不执行/不开放，遇到这类请求只如实向用户说明未开放。',
].join('\n')

const ZH_ROUTE_ROLE_FIND = '- **需求落图**：对齐目标、分析价值与依赖，确认后落成节点'

const ZH_ROUTE_ROLE_REPLACE = '- **需求落图**（规划写入经唯一 `superworker` 工具执行；起跑与派 subagent 按第一阶段边界不执行）：对齐目标、分析价值与依赖，确认后落成节点'

const ZH_ROUTE_INIT_FIND = '2. **冷启动初始化**：若当前工作区无 `.superworker/` 台账，先执行 `init`（工作区根目录有歧义时先向用户确认）。'

const ZH_ROUTE_INIT_REPLACE = '2. **冷启动初始化**（上游语义；Codex 第一阶段不执行/不开放）：若当前工作区无 `.superworker/` 台账，上游会先执行 `init`（工作区根目录有歧义时先向用户确认）。本阶段 `init`/`register`/`migrate` 均被规划入口拒绝，缺台账时只如实说明尚未初始化、无法建图或查询，不得改用命令行或其他宿主建台账。'

const ZH_ROUTE_CROSSHOST_FIND = '- **涉及跨宿主 / 多模型路由时**：先读 [`docs/cross-host.md`](docs/cross-host.md) 再探测宿主与配置模型。若 `config describe` 返回了 `roster:` 块，按其中保存的 `(host, model)` 偏好选型（常规规划期间不要顺手改写花名册）。'

const ZH_ROUTE_CROSSHOST_REPLACE = `${ZH_ROUTE_CROSSHOST_FIND}（宿主探测与 \`config set\` 选型写入（工作区层）可经唯一工具执行；经用户明确授权向本机 DSH、Antigravity 门牌或当前 Codex 桌面（两步交付）派单个节点也可执行；\`roster\` 花名册写入与派给其他宿主是上游语义，Codex 第一阶段不执行/不开放）`

const ZH_ROUTE_CONFIG_WRITE_FIND = '**取得用户明确批准后才能写入配置和创建节点**。'

const ZH_ROUTE_CONFIG_WRITE_REPLACE = '**取得用户明确批准后才能写入配置和创建节点**（经唯一工具执行：`config set` 工作区层与建点可写；起跑与自动派发仍是上游语义，Codex 第一阶段不执行/不开放；用户明确授权的单节点派发（DSH、Antigravity 门牌 / Codex 桌面两步交付）见 [`docs/cycle-launch.md`](docs/cycle-launch.md)）。'

const ZH_ROUTE_COLOR_FIND = '请用户二选一——**并入已有线**或**新开一条线**（具体命令见 [`docs/cycle-launch.md`](docs/cycle-launch.md)），并一并拍板第一步查出的 `unassigned` 节点去向。'

const ZH_ROUTE_COLOR_REPLACE = `${ZH_ROUTE_COLOR_FIND}（新开线 \`cycle create\` 与出生染线 \`dag add --cycle\` 可经唯一工具执行；把已有节点染入线 \`cycle add\`、起跑与交钥匙是上游语义，Codex 第一阶段不执行/不开放）`

const ZH_ROUTE_CHOOSE_HEADING = '#### 为每项任务选路'

const ZH_ROUTE_CHOOSE_REPLACE = [
  ZH_ROUTE_CHOOSE_HEADING,
  '',
  '> **Codex 第一阶段选路限定**：下表与「落笔前压缩」是上游选路语义；本阶段不派 subagent 执行任务；「进图」的规划写入（建点、出生染线、连边、节点规格）可经唯一 `superworker` 工具执行，台账写入只走工具。',
].join('\n')

const ZH_ROUTE_LANDING_HEADING = '### 第四步：落地'

const ZH_ROUTE_LANDING_REPLACE = [
  ZH_ROUTE_LANDING_HEADING,
  '',
  '> **Codex 规划入口落地限定（优先于本小节全部条目）**：本小节的规划写入——新增节点（`dag add`，含 `--from-file` 批量与 `--cycle` 出生染线）、连边（`dag depend`）、写节点 `intention.md`/`spec.md`（`node docs`）、选型写入（`config set` 工作区层）——都可经唯一 `superworker` 工具执行；「执行『现在就做』」派 subagent 执行任务、起跑、删节点/改属性/去边/改状态等图手术（`dag rm/update/split/status/approve/revive/undepend`）与提交推送是上游语义，Codex 第一阶段不执行/不开放，遇到这类请求只如实向用户说明。',
].join('\n')

const ZH_ROUTE_EDIT_FIND = '- **修改图**：标题、`mode`、`weight` 均可改。连边、去边、删节点前先查上下游并告知用户受影响连接，改完复核拓扑。删节点会连带删除 spec，存在下游依赖时工具会拒绝，仅用户明确要求「连边一起断」才绕过。节点自身状态仅 `todo` / `shelved` / `completed`，禁止替 `sw-conduct` 手动标 `completed`。'

const ZH_ROUTE_EDIT_REPLACE = `${ZH_ROUTE_EDIT_FIND}（其中删节点、改属性、去边、改状态等图手术是上游语义，Codex 第一阶段不执行；新增连边 \`dag depend\` 与建点 \`dag add\` 可经唯一工具执行）`

const ZH_ROUTE_QUERY_HEADING_FIND = '## 查询模式\n'

const ZH_ROUTE_QUERY_HEADING_REPLACE = '## 查询模式（Codex 第一阶段可执行）\n'

const ZH_CONDUCT_ENTRY_ANCHOR = '## 开局入口\n\n管线命令统一经 `superworker` 工具调用'

const ZH_CONDUCT_ENTRY_REPLACE = [
  '## 开局入口',
  '',
  '> **Codex 第一阶段入口限定**：以下上游入口方式在本阶段都只做只读查询与向用户如实汇报；不执行准备写入、不派 subagent、不写 `run.md`/`report.md`、不提交或推送。',
  '',
  '管线命令统一经 `superworker` 工具调用',
].join('\n')

const ZH_CONDUCT_INIT_FIND = '先确认当前工作区在项目根（`.superworker/` 的父目录）；若 `.superworker/` 尚未初始化（缺 `.gitignore` 与 `.gitattributes`），先执行一次 `init`。'

const ZH_CONDUCT_INIT_REPLACE = '先确认当前工作区在项目根（`.superworker/` 的父目录）。**Codex 第一阶段只读限定（上游语义）**：若 `.superworker/` 尚未初始化（缺 `.gitignore` 与 `.gitattributes`），上游会先执行一次 `init`；本阶段 `init`/`register`/`migrate` 被规划入口拒绝，不执行/不开放，缺台账时只如实说明尚未初始化，不得改用命令行或其他宿主建台账。'

const ZH_CONDUCT_READALL_HEADING = '### 2. 一次读齐'

const ZH_CONDUCT_READALL_REPLACE = [
  ZH_CONDUCT_READALL_HEADING,
  '',
  '> **Codex 第一阶段只读限定**：本节的查询命令均只读且可执行；其中要求在 `run.md` 等位置写记录、落盘或后续写报告的内容属于上游准备/执行语义，本阶段不写盘，只在对话中汇报只读结果。',
].join('\n')

const ZH_CONDUCT_EXEC_ANCHOR = '## 执行循环\n\n派发 subagent 后**不要轮询等待**'

const ZH_CONDUCT_EXEC_REPLACE = [
  '## 执行循环',
  '',
  '> **Codex 第一阶段执行循环限定（优先于本节、角色卡与附加指南）**：生产入口不向 conduct 开放写入与派发，本阶段不派 Execute/Review/Fix/Doc-sync 等任何 subagent，不启动子代理执行任务，不跑附加阶段的写入/验证/报告落盘，也不得用原生 subagent 工具把上游执行循环当作已开放能力；本节与 `subagent-prompts/*` 只作上游语义参考，实际只做只读查询与向用户汇报。',
  '',
  '派发 subagent 后**不要轮询等待**',
].join('\n')

const ZH_CONDUCT_LIGHT_FIND = '- **`light` 节点**：你自己完成实施、核验与写 `report.md`。'

const ZH_CONDUCT_LIGHT_REPLACE = '- **`light` 节点**（上游语义；Codex 第一阶段不执行/不开放）：上游由你亲自完成实施、核验与写 `report.md`；本阶段不实施、不核验写入、不写报告，只做只读查询并如实汇报。'

const ZH_CONDUCT_ATTACH_FIND = '- 若 `config describe` 返回的激活指南要求在执行后运行附加阶段，按该指南的规则执行；若无此类激活指南或已被 `method` 跳过，直接进入收尾。'

const ZH_CONDUCT_ATTACH_REPLACE = `${ZH_CONDUCT_ATTACH_FIND}（上游附加阶段；Codex 第一阶段不执行其中的写入、派发、验证或报告落盘，指南仅作只读参考）`

const ZH_CONDUCT_REPORT_HEADING = '### 报告规范'

const ZH_CONDUCT_REPORT_REPLACE = [
  ZH_CONDUCT_REPORT_HEADING,
  '',
  '> **Codex 第一阶段只读限定**：以下报告落盘规范属于上游执行循环语义；本阶段不创建或写入 `report.md`、`run.md` 等文件，只在对话中汇报只读查询结果。',
].join('\n')

const ZH_CONDUCT_ROW1_FIND = '| 1. 收尾前指南动作 | 若已加载的指南声明了收尾前动作，按指南执行；否则跳过 |'

const ZH_CONDUCT_ROW1_REPLACE = '| 1. 收尾前指南动作 | **Codex 第一阶段不执行**（规划入口，不跑收尾前写入/清理；指南仅作上游参考） |'

const ZH_CONDUCT_ROW2_FIND = '| 2. 写 `run.md` | 在主树写 `.superworker/nodes/<uuid>/run.md`（四节：做了什么、自主决策清单、已知未解决项、已核事实 + 改动清单与报告路径；若有第 1 步产物一并补入）。「已核事实」仅记录本轮运行事实（工作树路径、出口分支、验证读数、项目约定、已加载指南路径），不抄录 `config` 配置值 |'

const ZH_CONDUCT_ROW2_REPLACE = '| 2. 写 `run.md` | **Codex 第一阶段不写盘**：上游在主树写 `.superworker/nodes/<uuid>/run.md`（四节：做了什么、自主决策清单、已知未解决项、已核事实 + 改动清单与报告路径；若有第 1 步产物一并补入）。本阶段只在对话中汇报只读结果，不创建或写入 `run.md` |'

const ZH_CONDUCT_ROW3_FIND = '| 3. 提交 / 合回 | 按激活指南完成合回与提交；若无隔离分支要求且处于 git 仓库，直接提交（非 git 工作区跳过） |'

const ZH_CONDUCT_ROW3_REPLACE = '| 3. 提交 / 合回 | **Codex 第一阶段不执行**：上游按激活指南完成合回与提交（`git commit`/merge/squash）；本阶段不提交、不合回、不写任何 git 记录，也不得改用原生提交动作代跑 |'

const ZH_CONDUCT_ROW4_FIND = '| 4. 最终核验 | 按激活指南与 `spec.md` 完成判定逐条核验交付物、命令读数与格式标准 |'

const ZH_CONDUCT_ROW4_REPLACE = '| 4. 最终核验 | **Codex 第一阶段仅只读核验**：上游按激活指南与 `spec.md` 完成判定逐条核验交付物、命令读数与格式标准；本阶段不执行上游验证/构建写入，只做只读查询核对 |'

const ZH_CONDUCT_ROW5_FIND = '| 5. 自查 | 核对指令清单无遗漏；交付物、报告集、`.superworker/nodes/<uuid>/temp/` 各归其位（`temp/` 永不进版本库） |'

const ZH_CONDUCT_ROW5_REPLACE = '| 5. 自查 | **Codex 第一阶段不产生交付物或报告集**：上游核对指令清单、交付物与报告集归档；本阶段只核对只读查询读数并如实向用户说明未开放项 |'

const ZH_CONDUCT_ROW7_FIND = '| 7. 提交记录 | 若存在 `.superworker/.git`，提交关节点产生的图、cycle 与交接单（否则记录留在本机） |'

const ZH_CONDUCT_ROW7_REPLACE = '| 7. 提交记录 | **Codex 第一阶段不执行**：上游若存在 `.superworker/.git`，会提交关节点产生的图、cycle 与交接单；本阶段不提交记录仓库，也不改任何台账 |'

const ZH_CONDUCT_ROW8_FIND = '| 8. Push | 若当前处于 git 仓库且存在远端，推送所有应推提交（遇冲突先还原现场再上报）；**全部推成功后才进入第 9 步** |'

const ZH_CONDUCT_ROW8_REPLACE = '| 8. Push | **Codex 第一阶段不执行**：上游在 git 仓库存在远端时推送所有应推提交；本阶段不推送任何远端、不改写仓库历史，也不得改用原生推送动作代跑 |'

const ZH_CONDUCT_MANUAL_FIND = '- **手动触发（无 `[pipeline]`）**：跳过第 6、9 步，完成提交推送并向用户汇报产物位置即可。'

const ZH_CONDUCT_MANUAL_REPLACE = `${ZH_CONDUCT_MANUAL_FIND}（上游语义；Codex 第一阶段不执行提交、推送或收尾写入，只做只读查询并汇报）`

const ZH_CONDUCT_REFS_HEADING = '## 参照与反模式'

const ZH_CONDUCT_REFS_REPLACE = [
  ZH_CONDUCT_REFS_HEADING,
  '',
  '> **Codex 第一阶段参照限定**：以下被引用文档、角色卡与激活指南都是上游语义参考；其中的写入、派 subagent、执行循环、提交与推送指令在本阶段不执行/不开放，实际只读边界以顶部边界与工具为准。',
].join('\n')

const ZH_ROUTE_NODESPEC_TAIL_NOTE = [
  '> **Codex 第一阶段清债节点限定**：`doctor` 查询可用；清债节点的建点与 `method:` 规格写入（`node docs`）可经唯一 `superworker` 工具执行；`cycle add` 把它染入已有线是上游语义，本阶段不执行/不开放。',
].join('\n')

const ZH_ROUTE_NODESPEC_TAIL_HEADING = '## 清债节点（`method:`）'

const ZH_ROUTE_NODESPEC_TAIL_REPLACE = `${ZH_ROUTE_NODESPEC_TAIL_HEADING}\n\n${ZH_ROUTE_NODESPEC_TAIL_NOTE}`

const ZH_ROUTE_NODESPEC_LANDING_HEADING = '## 节点落地规范（标题、建点与连边）'

const ZH_ROUTE_NODESPEC_LANDING_REPLACE = [
  ZH_ROUTE_NODESPEC_LANDING_HEADING,
  '',
  '> **Codex 规划入口落地限定**：建点（`dag add` 单点与 `--from-file` 批量，`--cycle` 出生染线）、连边（`dag depend`）、写 `intention.md`/`spec.md`（`node docs`：`dag add` 返回各节点 ID 后，用工具的 `docs` 载荷按 id 写入各自文档）都可经唯一 `superworker` 工具执行；起跑、把节点染入已有线（`cycle add`）与提交推送是上游语义，本阶段不执行/不开放。标题与规格写法按本节规范执行。',
].join('\n')

/** Anchor patches (each `find` must occur exactly once in the target generated file). */
export const PATCHES = {
  zh: [
    { id: 'zh-route-step5-no-launch', file: 'skills/sw-route/SKILL.md', find: ZH_ROUTE_STEP5_FIND, replace: ZH_ROUTE_STEP5_REPLACE },
    { id: 'zh-route-boundary-no-launch', file: 'skills/sw-route/SKILL.md', find: ZH_ROUTE_BOUNDARY_FIND, replace: ZH_ROUTE_BOUNDARY_REPLACE },
    { id: 'zh-conduct-redline-no-relay', file: 'skills/sw-conduct/SKILL.md', find: ZH_CONDUCT_REDLINE_FIND, replace: ZH_CONDUCT_REDLINE_REPLACE },
    { id: 'zh-conduct-duty-no-relay', file: 'skills/sw-conduct/SKILL.md', find: ZH_CONDUCT_DUTY_FIND, replace: ZH_CONDUCT_DUTY_REPLACE },
    { id: 'zh-conduct-mode-auto-no-relay', file: 'skills/sw-conduct/SKILL.md', find: ZH_CONDUCT_MODE_AUTO_FIND, replace: ZH_CONDUCT_MODE_AUTO_REPLACE },
    { id: 'zh-conduct-close-override', file: 'skills/sw-conduct/SKILL.md', find: ZH_CONDUCT_CLOSE_ANCHOR, replace: ZH_CONDUCT_CLOSE_OVERRIDE },
    { id: 'zh-conduct-row6-not-executed', file: 'skills/sw-conduct/SKILL.md', find: ZH_CONDUCT_ROW6_FIND, replace: ZH_CONDUCT_ROW6_REPLACE },
    { id: 'zh-conduct-row9-not-executed', file: 'skills/sw-conduct/SKILL.md', find: ZH_CONDUCT_ROW9_FIND, replace: ZH_CONDUCT_ROW9_REPLACE },
    { id: 'zh-route-flow-phase1', file: 'skills/sw-route/SKILL.md', find: ZH_ROUTE_FLOW_NOTE_FIND, replace: ZH_ROUTE_FLOW_NOTE_REPLACE },
    { id: 'zh-route-role-phase1', file: 'skills/sw-route/SKILL.md', find: ZH_ROUTE_ROLE_FIND, replace: ZH_ROUTE_ROLE_REPLACE },
    { id: 'zh-route-init-not-executed', file: 'skills/sw-route/SKILL.md', find: ZH_ROUTE_INIT_FIND, replace: ZH_ROUTE_INIT_REPLACE },
    { id: 'zh-route-crosshost-not-executed', file: 'skills/sw-route/SKILL.md', find: ZH_ROUTE_CROSSHOST_FIND, replace: ZH_ROUTE_CROSSHOST_REPLACE },
    { id: 'zh-route-config-write-not-executed', file: 'skills/sw-route/SKILL.md', find: ZH_ROUTE_CONFIG_WRITE_FIND, replace: ZH_ROUTE_CONFIG_WRITE_REPLACE },
    { id: 'zh-route-color-not-executed', file: 'skills/sw-route/SKILL.md', find: ZH_ROUTE_COLOR_FIND, replace: ZH_ROUTE_COLOR_REPLACE },
    { id: 'zh-route-choose-override', file: 'skills/sw-route/SKILL.md', find: ZH_ROUTE_CHOOSE_HEADING, replace: ZH_ROUTE_CHOOSE_REPLACE },
    { id: 'zh-route-landing-override', file: 'skills/sw-route/SKILL.md', find: ZH_ROUTE_LANDING_HEADING, replace: ZH_ROUTE_LANDING_REPLACE },
    { id: 'zh-route-edit-not-executed', file: 'skills/sw-route/SKILL.md', find: ZH_ROUTE_EDIT_FIND, replace: ZH_ROUTE_EDIT_REPLACE },
    { id: 'zh-route-query-phase1', file: 'skills/sw-route/SKILL.md', find: ZH_ROUTE_QUERY_HEADING_FIND, replace: ZH_ROUTE_QUERY_HEADING_REPLACE },
    { id: 'zh-conduct-entry-override', file: 'skills/sw-conduct/SKILL.md', find: ZH_CONDUCT_ENTRY_ANCHOR, replace: ZH_CONDUCT_ENTRY_REPLACE },
    { id: 'zh-conduct-init-not-executed', file: 'skills/sw-conduct/SKILL.md', find: ZH_CONDUCT_INIT_FIND, replace: ZH_CONDUCT_INIT_REPLACE },
    { id: 'zh-conduct-readall-override', file: 'skills/sw-conduct/SKILL.md', find: ZH_CONDUCT_READALL_HEADING, replace: ZH_CONDUCT_READALL_REPLACE },
    { id: 'zh-conduct-exec-override', file: 'skills/sw-conduct/SKILL.md', find: ZH_CONDUCT_EXEC_ANCHOR, replace: ZH_CONDUCT_EXEC_REPLACE },
    { id: 'zh-conduct-light-not-executed', file: 'skills/sw-conduct/SKILL.md', find: ZH_CONDUCT_LIGHT_FIND, replace: ZH_CONDUCT_LIGHT_REPLACE },
    { id: 'zh-conduct-attach-not-executed', file: 'skills/sw-conduct/SKILL.md', find: ZH_CONDUCT_ATTACH_FIND, replace: ZH_CONDUCT_ATTACH_REPLACE },
    { id: 'zh-conduct-report-override', file: 'skills/sw-conduct/SKILL.md', find: ZH_CONDUCT_REPORT_HEADING, replace: ZH_CONDUCT_REPORT_REPLACE },
    { id: 'zh-conduct-row1-not-executed', file: 'skills/sw-conduct/SKILL.md', find: ZH_CONDUCT_ROW1_FIND, replace: ZH_CONDUCT_ROW1_REPLACE },
    { id: 'zh-conduct-row2-not-written', file: 'skills/sw-conduct/SKILL.md', find: ZH_CONDUCT_ROW2_FIND, replace: ZH_CONDUCT_ROW2_REPLACE },
    { id: 'zh-conduct-row3-not-executed', file: 'skills/sw-conduct/SKILL.md', find: ZH_CONDUCT_ROW3_FIND, replace: ZH_CONDUCT_ROW3_REPLACE },
    { id: 'zh-conduct-row4-readonly', file: 'skills/sw-conduct/SKILL.md', find: ZH_CONDUCT_ROW4_FIND, replace: ZH_CONDUCT_ROW4_REPLACE },
    { id: 'zh-conduct-row5-readonly', file: 'skills/sw-conduct/SKILL.md', find: ZH_CONDUCT_ROW5_FIND, replace: ZH_CONDUCT_ROW5_REPLACE },
    { id: 'zh-conduct-row7-not-executed', file: 'skills/sw-conduct/SKILL.md', find: ZH_CONDUCT_ROW7_FIND, replace: ZH_CONDUCT_ROW7_REPLACE },
    { id: 'zh-conduct-row8-not-executed', file: 'skills/sw-conduct/SKILL.md', find: ZH_CONDUCT_ROW8_FIND, replace: ZH_CONDUCT_ROW8_REPLACE },
    { id: 'zh-conduct-manual-not-executed', file: 'skills/sw-conduct/SKILL.md', find: ZH_CONDUCT_MANUAL_FIND, replace: ZH_CONDUCT_MANUAL_REPLACE },
    { id: 'zh-conduct-refs-phase1', file: 'skills/sw-conduct/SKILL.md', find: ZH_CONDUCT_REFS_HEADING, replace: ZH_CONDUCT_REFS_REPLACE },
    { id: 'zh-route-nodespec-debt-limit', file: 'skills/sw-route/docs/node-spec.md', find: ZH_ROUTE_NODESPEC_TAIL_HEADING, replace: ZH_ROUTE_NODESPEC_TAIL_REPLACE },
    { id: 'zh-route-nodespec-landing-limit', file: 'skills/sw-route/docs/node-spec.md', find: ZH_ROUTE_NODESPEC_LANDING_HEADING, replace: ZH_ROUTE_NODESPEC_LANDING_REPLACE },
  ],
  en: [
    { id: 'en-route-step5-no-launch', file: 'skills/sw-route/SKILL.md', find: EN_ROUTE_STEP5_FIND, replace: EN_ROUTE_STEP5_REPLACE },
    { id: 'en-conduct-redline-no-relay', file: 'skills/sw-conduct/SKILL.md', find: EN_CONDUCT_REDLINE_FIND, replace: EN_CONDUCT_REDLINE_REPLACE },
    { id: 'en-conduct-close-override', file: 'skills/sw-conduct/SKILL.md', find: EN_CONDUCT_CLOSE_ANCHOR, replace: EN_CONDUCT_CLOSE_OVERRIDE },
    { id: 'en-conduct-row6-not-executed', file: 'skills/sw-conduct/SKILL.md', find: EN_CONDUCT_ROW6_FIND, replace: EN_CONDUCT_ROW6_REPLACE },
    { id: 'en-conduct-row9-not-executed', file: 'skills/sw-conduct/SKILL.md', find: EN_CONDUCT_ROW9_FIND, replace: EN_CONDUCT_ROW9_REPLACE },
  ],
}

/**
 * Companion action documents directly referenced by sw-route/sw-conduct. Their upstream text is
 * kept as the read-only reference. Every line matching the phase-1 action rule (plus the anchored
 * rewrites) gets an in-place marker, and each non-SKILL document gets a localized phase-1 note
 * after its H1 stating that EVERY upstream write, dispatch, execution-loop, commit or push
 * instruction in the document is excluded in this phase, whether or not its line carries the
 * marker. Shell code blocks in `git-and-worktree.md` also get an in-block comment so the fenced
 * commands cannot be mistaken for runnable instructions.
 */
export const PHASE1_ACTION_DOCS = Object.freeze([
  'skills/sw-route/SKILL.md',
  'skills/sw-route/docs/align.md',
  'skills/sw-route/docs/node-spec.md',
  'skills/sw-route/anti-patterns.md',
  'skills/shared/subagents.md',
  'skills/shared/talking.md',
  'skills/sw-conduct/SKILL.md',
  'skills/sw-conduct/anti-patterns.md',
  'skills/sw-conduct/docs/conduct-state.md',
  'skills/sw-conduct/docs/conduct-node-tags.md',
  'skills/sw-conduct/docs/review-fix.md',
  'skills/sw-conduct/docs/git-and-worktree.md',
  'skills/sw-conduct/subagent-prompts/execute.md',
  'skills/sw-conduct/subagent-prompts/review.md',
  'skills/sw-conduct/subagent-prompts/fix.md',
  'skills/sw-conduct/subagent-anti-patterns/execute.md',
  'skills/sw-conduct/subagent-anti-patterns/review.md',
])

const ACTION_LINE_PATTERNS = [
  // `hosts` is an exposed read-only planning query in this phase, so lines naming it are no
  // longer marked as unexecutable upstream semantics; the entry decides availability.
  /\b(?:init|register|migrate|hold|settle|advance|dispatch|handoff|clean-temp|merge-ledger|roster)\b/i,
  // `config set` (project/cycle/node layer) is an open planning write now; `unset` and the
  // `--global` home layer stay refused, so lines naming them keep the upstream marker.
  /config\s+unset\b/,
  /config\s+set[^\n]*--global/,
  // `dag add` and `dag depend` are open planning writes; the graph-surgery sub-verbs and edge
  // removal stay refused.
  /\bdag\s+(?:update|rm|split|status|approve|revive|undepend)\b/,
  // `cycle preflight` and `cycle create` are exposed (check / planning write); the launch and
  // maintenance sub-verbs stay refused.
  /\bcycle\s+(?:start|add|pause|resume|rename|close|retry|rm)\b/,
  /\b(?:spark|instruction|issue)\s+(?:add|update|promote|done|drop|resolve|reject|acknowledge|remove|mark|revive|rm)\b/,
  /\bdoctor\b[^\n]*--fix/,
  /\bgit(?: -C \S+)?\s+(?:add|commit|push|pull|rebase|merge|rm|worktree|branch|reset|checkout|clean|fetch|clone)\b/i,
  /\b(?:commit|push|pull|rebase|merge|squash|worktree)\b/i,
  /派/,
  /提交|推送|合回|合入|拉取|执行循环/,
  // Chinese imperatives that hand the conductor/reviewer an execution-loop or dispatch step
  // without naming a CLI verb (review-3 m2): self-execution of a light node, pre-execution
  // preparation, merging subagent work, checking a subagent report, and review/fix continuation.
  /你亲自|亲自执行/,
  /完成前置检查|隔离准备|执行前准备/,
  /合并任务[^\n]*子\s*agent/,
  /核对四项|要求补交/,
  /按顺序执行以下/,
  /修完(?:回|不再)|不再回审/,
  /执行最后一轮 Fix|持续执行 Review/,
  /重跑一次复审/,
  /跑完循环与收尾/,
  /记入[^\n]*自主决策清单/,
  /记入[^\n]*已知未解决项/,
]

function phase1ActionMarker(lang) {
  return lang === 'en'
    ? ' (upstream semantics; Codex phase 1 does not execute or expose this)'
    : '（上游语义；Codex 第一阶段不执行/不开放）'
}

/** The sw-route documents whose in-place note states the planning-write surface (see below). */
const ROUTE_PLANNING_DOCS = new Set([
  'skills/sw-route/SKILL.md',
  'skills/sw-route/docs/align.md',
  'skills/sw-route/docs/node-spec.md',
  'skills/sw-route/anti-patterns.md',
])

function planningDocNote(lang) {
  return lang === 'en'
    ? '> **Codex planning-entry qualification (applies in place)**: this document is upstream action/flow reference. Only the planning surface is open through the single `superworker` tool — the read-only queries and rehearsals, the planning writes `cycle create` (create a line), `dag add` (single or `--from-file` batch, `--cycle` birth coloring), `dag depend` (edges), `config set` (project/cycle/node layers of this workspace), `node docs` (node `intention.md`/`spec.md`), `hold` (pin the selected task), `cycle grant <cycle>` (the whole-line authorization with the `grant` payload, strictly distinct from the single-node `authorize` payload) and the restricted whole-line faces `advance <cycle> [--preview|--stop]` (read-only preview, one wave under a whole-line grant bound to `codex-planning-entry`, stop) — plus the one authorized delivery: `dispatch <cycle>` with the `authorize` payload naming exactly one held node hands that node to its selected DSH, Antigravity or Codex host (acceptance receipt only; settlement is the execution host close-out; an unclear receipt stays pending check and nothing re-dispatches automatically or polls). EVERY other upstream instruction in the full text — `init`/`register`/`migrate`, `config unset` and `config set --global`, `dag update/rm/split/status/approve/revive/undepend`, `cycle start/add/pause/resume/rename/close/retry/rm`, `roster` and instruction/spark writes, any `run.md`/report output, launching (including the upstream engine\'s unlimited `advance`), dispatching subagents, running the execution loop (implementation, verification, repair, review or fix rounds), committing or pushing — must not be executed in this phase, whether or not its line carries the trailing marker "upstream semantics; Codex phase 1 does not execute or expose this"; a marked line only repeats that same limit in place. Never replace such instructions with the command line, another host, native subagent tools, git commit or git push. Read-only queries, planning writes, the authorized single-node dispatch, the restricted whole-line faces and honest reporting to the user apply.'
    : '> **Codex 规划入口限定（就地适用）**：本文是上游动作/流程参考。全文中只有规划面经唯一 `superworker` 工具开放——只读查询与预演，规划写入 `cycle create`（建线）、`dag add`（单点与 `--from-file` 批量，`--cycle` 出生染线）、`dag depend`（连边）、`config set`（本工作区项目/线/节点层）、`node docs`（节点 `intention.md`/`spec.md`）、`hold`（认领选中任务）、`cycle grant <cycle>`（整线授权，`grant` 载荷，与单节点 `authorize` 严格分开）与受限整线推进面 `advance <cycle> [--preview|--stop]`（只读预览、绑定 `codex-planning-entry` 的整线授权下的一波推进、停止），外加唯一一项授权交付：`dispatch <cycle>` 带 `authorize` 载荷点名恰好一个已认领节点，交所选的 DSH、Antigravity 或 Codex 宿主接单（只开一单；接单回执不是完成结算，结算归执行宿主；回执不明保持待核对，绝不自动重发、不轮询）。其余全部上游指令——`init`/`register`/`migrate`、`config unset` 与 `config set --global`、`dag update/rm/split/status/approve/revive/undepend`、`cycle start/add/pause/resume/rename/close/retry/rm`、`roster` 与 instruction/spark 写入、任何 `run.md`/报告落盘、起跑（含上游引擎自身的无限制 `advance`）、派 subagent、执行循环（实施、核验、修复、复审或修复轮次）、提交或推送——无论是否带行尾标记「上游语义；Codex 第一阶段不执行/不开放」，在本阶段均不得执行；带标记的行只是就地重复同一限制。不得改用命令行、其他宿主、原生 subagent 工具、`git commit` 或 `git push` 代跑；只读查询、规划写入、授权的单节点派发、受限整线推进面与如实向用户汇报仍可用。'
}

function phase1DocNote(lang) {
  return lang === 'en'
    ? '> **Codex phase-1 read-only qualification (applies in place)**: this document is upstream action/flow reference. EVERY upstream instruction in the full text about writing (config, ledger, review/fix/run/report files or any other disk output), creating or editing nodes/graphs, dispatching subagents, running the execution loop (implementation, verification, repair, review or fix rounds), committing or pushing must not be executed in this phase, whether or not its line carries the trailing marker "upstream semantics; Codex phase 1 does not execute or expose this"; a marked line only repeats that same limit in place. Never replace such instructions with the command line, another host, native subagent tools, git commit or git push. Only read-only queries and honest reporting to the user apply.'
    : '> **Codex 第一阶段只读限定（就地适用）**：本文是上游动作/流程参考。全文所有上游写入（配置、台账、review/fix/run/report 等任何落盘）、建点/改图、派 subagent、执行循环（实施、核验、修复、复审或修复轮次）、提交或推送指令，无论是否带行尾标记「上游语义；Codex 第一阶段不执行/不开放」，在本阶段均不得执行；带标记的行只是就地重复同一限制。不得改用命令行、其他宿主、原生 subagent 工具、`git commit` 或 `git push` 代跑；只读查询与如实向用户汇报仍可用。'
}

/** The note a qualified document carries: sw-route's set states the planning surface, the rest stay read-only. */
function docNoteFor(rel, lang) {
  return ROUTE_PLANNING_DOCS.has(rel) ? planningDocNote(lang) : phase1DocNote(lang)
}

function isActionLine(line) {
  // “派生态” and “派生” are state-machine adjectives, not dispatch instructions.
  // Markdown links and `.md` filenames are references, not commands to run.
  const probe = line
    .replace(/\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/[\w./\\:-]+\.md\b/g, '')
    .replace(/派生态|派生/g, '')
  return ACTION_LINE_PATTERNS.some((pattern) => pattern.test(probe))
}

function qualifyActionText(text, lang, { insertNote, rel }) {
  const marker = phase1ActionMarker(lang)
  const lines = text.split('\n')
  const out = []
  let inFrontmatter = lines[0] !== undefined && lines[0].trim() === '---'
  let inCode = false
  let insertedNote = !insertNote
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]
    const trimmed = line.trim()
    if (inFrontmatter) {
      out.push(line)
      if (index > 0 && trimmed === '---') inFrontmatter = false
      continue
    }
    if (trimmed.startsWith('```')) {
      if (!inCode) {
        inCode = true
        out.push(line)
        const langTag = trimmed.slice(3).trim().toLowerCase()
        if (['pwsh', 'powershell', 'sh', 'bash', 'console'].includes(langTag)) {
          out.push(lang === 'en'
            ? '# upstream semantics only; Codex phase 1 does not execute these commands'
            : '# 上游语义；Codex 第一阶段不执行/不开放（以下代码仅作上游参考，不得执行）')
        }
      } else {
        inCode = false
        out.push(line)
      }
      continue
    }
    if (inCode) {
      out.push(line)
      continue
    }
    if (!insertedNote && line.startsWith('# ')) {
      out.push(line, '', docNoteFor(rel, lang), '')
      insertedNote = true
      continue
    }
    if (trimmed === '' || line.includes('第一阶段') || /phase[- ]?1/i.test(line)) {
      out.push(line)
      continue
    }
    if (isActionLine(line)) {
      if (/^\s*\|.*\|\s*$/.test(line)) out.push(line.replace(/\|\s*$/, ` ${marker} |`))
      else out.push(`${line}${marker}`)
    } else {
      out.push(line)
    }
  }
  return out.join('\n')
}

export function qualifyPhase1ActionDocs(files, lang) {
  const notes = new Set(PHASE1_ACTION_DOCS.filter((rel) => !/\/SKILL\.md$/.test(rel)))
  for (const rel of PHASE1_ACTION_DOCS) {
    const bytes = files.get(rel)
    if (bytes === undefined) throw new Error(`phase-1 action document missing from generated skills: ${rel}`)
    const qualified = qualifyActionText(bytes.toString('utf8'), lang, { insertNote: notes.has(rel), rel })
    files.set(rel, Buffer.from(qualified, 'utf8'))
  }
}

export function bannerFor(lang) {
  if (lang === 'zh') return ZH_BANNER
  if (lang === 'en') return EN_BANNER
  throw new Error(`unsupported skill language: ${lang} (expected en or zh)`)
}

export function patchesFor(lang) {
  const patches = PATCHES[lang]
  if (patches === undefined) throw new Error(`unsupported skill language: ${lang} (expected en or zh)`)
  return patches
}

/** Every file under `overlays/<lang>/`, keyed by its slash-separated path relative to that dir. */
export function readReplacements(lang, repoRoot = REPO_ROOT) {
  if (!SUPPORTED_LANGS.includes(lang)) throw new Error(`unsupported skill language: ${lang} (expected ${SUPPORTED_LANGS.join(' or ')})`)
  const root = join(repoRoot, 'overlays', lang)
  if (!existsSync(root) || !statSync(root).isDirectory()) {
    throw new Error(`overlay directory not found for language ${lang}: ${root}`)
  }
  const out = new Map()
  const walk = (dir) => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const entry of entries) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.isFile()) {
        const rel = relative(root, full).split(sep).join('/')
        out.set(rel, { sourcePath: full, relativeSource: `overlays/${lang}/${rel}`, bytes: readFileSync(full) })
      }
    }
  }
  walk(root)
  return out
}

/** Insert a banner right after the SKILL.md YAML frontmatter closes. */
export function insertAfterFrontmatter(text, banner, label = 'SKILL.md') {
  if (!text.startsWith('---\n')) throw new Error(`${label}: missing opening frontmatter fence`)
  const close = text.indexOf('\n---\n', 4)
  if (close < 0) throw new Error(`${label}: missing closing frontmatter fence`)
  const insertAt = close + '\n---\n'.length
  return `${text.slice(0, insertAt)}\n${banner}\n${text.slice(insertAt)}`
}
