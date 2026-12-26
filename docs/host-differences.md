# 技能与上游 DSH 版本的宿主差异

插件里的 `skills/` 不是手改出来的：每次同步从 `dsh-superworker/packages/superworker-core/plugins` 选定同一语言的 9 个技能（本仓以 `zh` 为准，`--lang en` 也可生成），再把引擎和插件原样放进 `vendor/superworker-core/`。下面的差异全部由 `scripts/sync.mjs` 依据 `scripts/host-adaptation.mjs` 与 `overlays/<lang>/` 自动应用；任何生成文件都不应手改，要改差异就改规则或 overlay 后重跑同步。

## 边界：Codex 生产入口是规划面

DSH 的技能默认宿主会派发会话、自动接力、跨宿主路由；Codex 插件的生产入口是唯一 `superworker` 工具构成的**规划面，外加一项授权交付**。读回侧开放：帮助、`version`、`doctor`（不含 `--fix`）、规划查询（`plan` 与 `dag`/`cycle`/`config`/`session`/`instruction`/`spark` 白名单查询）、选型校验（`cycle preflight`）、宿主与模型发现（`hosts`、`hosts --models <host>`，只向点名宿主定向查询）、无副作用的派发预演（`dispatch <cycle> --dry-run`）与整线推进的只读预览（`advance <cycle> --preview`）。规划写入侧开放且只作用于 cwd 选定的工作区：建线 `cycle create`、建点与批量建点 `dag add`（`--from-file` 整批、`--cycle` 出生染线）、连边 `dag depend`、选型写入 `config set`（仅项目 / `--cycle <id>` / `--node <id>` 层，`--global` 写用户主目录一律拒绝）、节点意图与规格 `node docs`（插件辅助词）、认领选中任务 `hold <node> --cycle <线名>` 与整线授权 `cycle grant <cycle>`（`grant` 载荷，与单节点 `authorize` 严格分开命名与校验）。授权交付只在用户明确要求时发生：`dispatch <cycle>` 必须携带 `authorize` 载荷（`{ "node": "<节点 id>" }`，点名恰好一个已认领节点），入口把这单交给本机 DSH、[Antigravity](antigravity-dispatch.md) 或共享 Codex 桌面——一次授权只覆盖这一个节点，默认并行配置与其他就绪节点都不会被捎带派发；接单回执只证明宿主已开聊，完成与否以执行宿主的交单结算为准，回执不完整保持待核对（审计文件与 `plan` 的 `last_relay_fault` 是核对线索），入口绝不自动重发、不轮询。受限整线推进面同样只在整线授权内动作：`advance <cycle>` 在绑定入口调度方 `codex-planning-entry` 的有效授权下每次调用恰好推进一波（按依赖与并发上限认领/派发，回执只是接单回执，遇待核对停手、绝不自动继续），`advance <cycle> --stop` 以 `grant` 载荷点名归属调度方随时撤销授权；本入口可撤销桌面授权，但推进只归正在监听对应工作区和管线的本次 `desktop-launcher-relay`。整线外派缺少 `execute-only-v1` 时，按 `manual-handoff` 停在人工交接点。codex 路由的节点保持两步（一波只建聊天，可见确认与 `--visible` 归用户）。除桌面交付凭据限定的 `handoff` 和 `settle` 外，以下起跑、收尾结算与接力操作——`init`、`register`、`migrate`、`settle`、`handoff`、`clean-temp`、`merge-ledger`、`roster`、`issue`、`doctor --fix`、`config unset`、`config set --global`、`dag update/rm/split/status/approve/revive/undepend`、`cycle start/add/pause/resume/rename/close/retry/rm`、`instruction`/`spark` 写入、无 `authorize` 载荷的 `dispatch`、上游引擎自身的无限制 `advance`（入口 `advance` 只开放上述受限三面）等——在入口即被拒绝；预演旗标按解析结果判定——被取值选项吞作值（选项缺值）或出现在 `--` 终止符之后的旗标都是伪预演，与拼错旗标一起按真实派发拒绝（真实派发行与真实推进行/停止单上的帮助旗标同样拒绝：帮助从不构成授权）。`--from-file` 批量文件必须是选定工作区内的绝对路径；`docs` 载荷混进非 `node docs` 的调用按夹带写入拒绝，`authorize` 载荷混进非真实派发的调用按夹带授权拒绝，`grant` 载荷混进非 `cycle grant`（签发）/`advance --stop`（撤销）的调用按夹带整线授权拒绝。拒绝发生在引擎调用之前：不改记录、不开会话、不排队、不占位，不向其他宿主转发。宿主与模型清单只是规划读数，列得出模型不代表已具备执行能力；要求显式模型的宿主在 `cycle preflight` 里逐节点点名缺选型阻断。技能必须让模型遵守同一限制，不能绕道命令行、原生 subagent、git 提交/推送或别的宿主。

所有帮助请求（`help:true`、`word:"help"`、`help` 子词或 `--help`/`-h`）返回的帮助文本顶部都带**规划入口帮助声明**：先列出当前真正开放的读回/规划写词（含 `hold` 认领、带 `authorize` 载荷的授权派发、`cycle grant` 整线授权与 `advance` 受限三面）与一律拒绝的收尾/接力词，再把随包上游引擎的帮助原文附在下方**仅作只读参照**（插件辅助词 `node`、受限整线面 `advance` 与整线授权词 `cycle grant` 回各自的插件页，无上游参考）。帮助请求同样受开放清单约束：真实派发行上的帮助旗标、真实推进行/停止单上的帮助旗标、`dag update` 等未开放词/子词的 `help:true` 或末尾 `--help`/`-h` 都会被拒绝（`isError: true`），不返回可执行的上游用法；拒绝文案指向的 `help:true` 会给出上述带允许清单的说明。

## 所有技能共同加的一道边界

- `banner:planning-entry`：同步给每个 `skills/<method>/SKILL.md` 的 YAML frontmatter 之后、正文之前插入同一段「Codex 规划入口边界」。上游流程与只读事实保留在下方作参考；凡涉及起跑/派发、派 subagent、执行循环、提交或推送，一律以该边界为准，不得改用原生 subagent、git 提交或推送代跑。

## 中文技能（`--lang zh`）的锚点补丁

锚点必须在上游同一语言文件中恰好出现一次，找不到或出现多次时同步直接失败（上游改版时不会静默漂移）。补丁 id 指示锚点所在的原文位置；替换文本按当前规划面边界书写——`cycle create`、`dag add`（含批量与出生染线）、`dag depend`、`config set`（工作区层）、`node docs`、`hold`（认领）、整线授权 `cycle grant` 与受限整线推进面 `advance`（`--preview`/一波/`--stop`）、授权的单节点 DSH 派发标为「经唯一工具执行」，自动起跑（`cycle start`/`cycle add`）、上游引擎自身的无限制 `advance`、无授权接力、收尾与图手术仍标为上游语义。

| 补丁 id | 目标生成文件 | 改了什么、为什么 |
|---|---|---|
| `zh-route-step5-no-launch` | `skills/sw-route/SKILL.md` | 把第五步「立刻起跑」改为自动起跑不执行：`cycle start`、`cycle add` 与上游引擎自身的无限制 `advance` 被规划入口拒绝；入口的 `advance` 只开放受限整线三面（`--preview` 只读预览、绑定 `codex-planning-entry` 的整线授权下的一波推进、`--stop` 停止，见 cycle-launch 文档）；建线/建点/连边/选型/节点规格等规划写入可经唯一工具完成；单节点交付在用户明确授权时开放，按路由宿主词分通道——`dsh`、`antigravity` 交各自的本机门牌（`hold` 认领 + 带 `authorize` 载荷的 `dispatch`），`codex` 走两步桌面交付（建聊天、确认侧栏可见、`--visible` 发送唯一一轮），一次授权一个节点，接单回执、待核对、不自动重发、不轮询，桌面派发节点凭交付令牌收尾；`cycle preflight`、`dispatch <cycle> --dry-run` 与 `advance <cycle> --preview` 只是无副作用的校验/预演；不得改走命令行/其他宿主/后台服务，结算归执行侧、本入口只读回结果。 |
| `zh-route-boundary-no-launch` | `skills/sw-route/SKILL.md` | 在「边界」角色条就地补齐：规划面写入经唯一工具执行；起跑触发与 `/sw-conduct` 会话开启是上游角色语义，第一阶段不执行也不开放；角色条其余只读事实保留。 |
| `zh-route-flow-phase1` | `skills/sw-route/SKILL.md` | 在流程总表前插入规划入口限定：「纯查图」按只读查询执行，各建图分支里的规划写入可经唯一工具执行；起跑/派发、派 subagent 与提交推送是上游语义。 |
| `zh-route-role-phase1` | `skills/sw-route/SKILL.md` | 「需求落图」角色条就地标注规划写入经唯一工具执行，起跑与派 subagent 按第一阶段边界不执行。 |
| `zh-route-init-not-executed` | `skills/sw-route/SKILL.md` | 第一步「冷启动初始化」标明上游先执行 `init` 是上游语义；第一阶段 `init`/`register`/`migrate` 被规划入口拒绝，缺台账时如实说明未初始化，不得改走命令行或其他宿主。 |
| `zh-route-crosshost-not-executed` | `skills/sw-route/SKILL.md` | 跨宿主/多模型路由条就地标注：宿主探测、`config set` 选型写入（工作区层）与用户明确授权的单节点派发（`dsh`、`antigravity` 门牌 / `codex` 桌面两步交付）可经唯一工具执行；`roster` 花名册写入与派给其他宿主是上游语义。 |
| `zh-route-config-write-not-executed` | `skills/sw-route/SKILL.md` | 「取得用户批准后才能写入配置和创建节点」就地标注：经唯一工具执行，`config set` 工作区层与建点可写；起跑与自动派发仍是上游语义，用户明确授权的单节点派发（DSH、Antigravity 门牌 / Codex 桌面两步交付）指向 cycle-launch 文档。 |
| `zh-route-color-not-executed` | `skills/sw-route/SKILL.md` | 「归线」条就地标注：新开线 `cycle create` 与出生染线 `dag add --cycle` 可经唯一工具执行；把已有节点染入线 `cycle add`、起跑与交钥匙是上游语义。 |
| `zh-route-choose-override` | `skills/sw-route/SKILL.md` | 在「为每项任务选路」前插入限定：选路表与落笔前压缩是上游选路语义，本阶段不派 subagent 执行任务；「进图」的规划写入（建点、出生染线、连边、节点规格）可经唯一工具执行。 |
| `zh-route-landing-override` | `skills/sw-route/SKILL.md` | 在「第四步：落地」前插入覆盖规则：新增节点（`dag add`，含批量与出生染线）、连边（`dag depend`）、节点规格（`node docs`）与选型写入可经唯一工具执行；派 subagent 执行任务、起跑与图手术（`dag rm/update/split/...`）及提交推送是上游语义。 |
| `zh-route-edit-not-executed` | `skills/sw-route/SKILL.md` | 「修改图」条就地标注：删节点/改属性/去边/改状态等图手术是上游语义、第一阶段不执行；新增连边 `dag depend` 与建点 `dag add` 可经唯一工具执行。 |
| `zh-route-query-phase1` | `skills/sw-route/SKILL.md` | 将「查询模式」标题标为 Codex 规划入口可执行，帮助模型区分近处可执行范围。 |
| `zh-conduct-redline-no-relay` | `skills/sw-conduct/SKILL.md` | 第 4 条红线保留上游「交票即止」的语义，同时写明第一阶段自动接力不开放、上游引擎自身的 `advance`（无授权推进）不可达，入口的 `advance` 只开放受限整线三面（见 cycle-launch 文档）且 conduct 不得把它当作自己的接力动作；`dispatch` 只在用户对单个已认领节点明确授权时经唯一工具派发（`dsh` 和 `antigravity` 宿主=各自的本机门牌；`codex` 宿主=当前桌面两步交付；接单回执、待核对、不自动重发），不得把授权派发当作自动接力。 |
| `zh-conduct-duty-no-relay` | `skills/sw-conduct/SKILL.md` | 在文件开头「职责」行就地补「上游语义；Codex 第一阶段不执行/不开放」：把节点带到收尾后「再决定派发下一棒或停手」只是上游职责语义，第一阶段不执行/不开放派发下一棒与接力。 |
| `zh-conduct-mode-auto-no-relay` | `skills/sw-conduct/SKILL.md` | 在「模式」表的 `auto` 行就地补「上游语义；Codex 第一阶段不执行/不开放」：保留上游「自动接力，交票即止；仅卡死或需求冲突时上报用户」的说明，同时标明第一阶段不执行/不开放自动接力。 |
| `zh-conduct-close-override` | `skills/sw-conduct/SKILL.md` | 在收尾 9 步表之前插入「Codex 第一阶段收尾覆盖规则」，声明本入口开放规划面写入、一项授权交付与受限整线推进面；收尾写入只有一条例外——桌面派发的节点由被派聊天出示 `delivery` 令牌经工具先 `handoff` 再 `settle` 自己那个节点；conduct 自己不调用 `advance`（上游引擎的无限制 advance 不可达，入口的 `advance` 只开放受限整线三面，绑定桌面接力的授权归那个调度方），无令牌/其他节点/规划端一律拒绝，只读汇总并告知用户。 |
| `zh-conduct-row6-not-executed` | `skills/sw-conduct/SKILL.md` | 收尾表第 6 步标注 **Codex 第一阶段不执行**（规划入口不开放收尾写入，`handoff`/`settle` 被拒绝），上游关节点语义留在同一行作参考。 |
| `zh-conduct-row9-not-executed` | `skills/sw-conduct/SKILL.md` | 收尾表第 9 步标注 **Codex 第一阶段不执行**：conduct 不调用上游引擎的 `advance`（不可达）；入口的 `advance` 只开放受限整线三面（见 cycle-launch 文档）、宿主不会自动接力，也不得改用命令行或其他宿主。 |
| `zh-conduct-entry-override` | `skills/sw-conduct/SKILL.md` | 在「开局入口」表前插入限定：上游入口方式本阶段只做只读查询汇报，不写 `run.md`/`report.md`、不派 subagent、不提交推送。 |
| `zh-conduct-init-not-executed` | `skills/sw-conduct/SKILL.md` | 「准备」首段标明先执行 `init` 是上游语义；第一阶段 `init`/`register`/`migrate` 被规划入口拒绝，缺台账时不得建台账。 |
| `zh-conduct-readall-override` | `skills/sw-conduct/SKILL.md` | 在「一次读齐」前插入只读限定：查询命令可执行，写 `run.md`/落盘/写报告属于上游语义，本阶段只在对话汇报只读结果。 |
| `zh-conduct-exec-override` | `skills/sw-conduct/SKILL.md` | 在「执行循环」前插入覆盖规则：生产入口不向 conduct 开放写入与派发，不派 Execute/Review/Fix/Doc-sync 等任何 subagent、不跑附加阶段写入/验证/报告落盘，也不得用原生 subagent 代跑；角色卡仅作参考。 |
| `zh-conduct-light-not-executed` | `skills/sw-conduct/SKILL.md` | `light` 节点「自己实施、核验并写 `report.md`」条改为上游语义说明，本阶段只读汇报。 |
| `zh-conduct-attach-not-executed` | `skills/sw-conduct/SKILL.md` | 「附加阶段」条标注不执行其中的写入、派发、验证或报告落盘，指南仅作只读参考。 |
| `zh-conduct-report-override` | `skills/sw-conduct/SKILL.md` | 在「报告规范」前插入限定：不创建或写入 `report.md`/`run.md` 等文件，只在对话汇报只读结果。 |
| `zh-conduct-row1-not-executed` | `skills/sw-conduct/SKILL.md` | 收尾表第 1 步（收尾前指南动作）标注第一阶段不执行写入/清理。 |
| `zh-conduct-row2-not-written` | `skills/sw-conduct/SKILL.md` | 收尾表第 2 步（写 `run.md`）改写为第一阶段不写盘、只在对话汇报只读结果。 |
| `zh-conduct-row3-not-executed` | `skills/sw-conduct/SKILL.md` | 收尾表第 3 步（提交/合回）标注第一阶段不提交、不合回、不写 git 记录，也不得用原生提交动作代跑。 |
| `zh-conduct-row4-readonly` | `skills/sw-conduct/SKILL.md` | 收尾表第 4 步（最终核验）标为第一阶段仅只读核验，不执行上游验证/构建写入。 |
| `zh-conduct-row5-readonly` | `skills/sw-conduct/SKILL.md` | 收尾表第 5 步（自查）标为第一阶段不产生交付物或报告集，只核对只读读数。 |
| `zh-conduct-row7-not-executed` | `skills/sw-conduct/SKILL.md` | 收尾表第 7 步（提交记录）标注第一阶段不提交记录仓库、不改台账。 |
| `zh-conduct-row8-not-executed` | `skills/sw-conduct/SKILL.md` | 收尾表第 8 步（Push）标注第一阶段不推送远端、不改写历史，也不得用原生推送代跑。 |
| `zh-conduct-manual-not-executed` | `skills/sw-conduct/SKILL.md` | 「手动触发」条标注不执行提交、推送或收尾写入。 |
| `zh-conduct-refs-phase1` | `skills/sw-conduct/SKILL.md` | 在「参照与反模式」前插入限定：被引用文档、角色卡与激活指南中的写入/派发/提交推送都是上游参考。 |
| `zh-route-nodespec-debt-limit` | `skills/sw-route/docs/node-spec.md` | 在「清债节点（`method:`）」小节就地插入规划入口限定：`doctor` 查询可用，清债节点建点与 `method:` 规格写入（`node docs`）可经唯一工具执行，`cycle add` 染入已有线是上游语义。 |
| `zh-route-nodespec-landing-limit` | `skills/sw-route/docs/node-spec.md` | 在「节点落地规范」小节就地插入规划入口限定：建点（`dag add` 单点与批量，`--cycle` 出生染线）、连边（`dag depend`）、写 `intention.md`/`spec.md`（`node docs`）可经唯一工具执行；起跑、`cycle add` 与提交推送是上游语义。 |

## 通用就地限定（`qualify:phase1-action-lines`）

对 sw-route/sw-conduct 的 `SKILL.md` 及其直接引用的动作/参考文档，同步在锚点补丁之后再做一次确定性的就地限定（`scripts/host-adaptation.mjs#qualifyPhase1ActionDocs`）：

- 每份非 `SKILL.md` 文档在 H1 后插入一段本地化说明，**无论该行是否带行尾标记**地划定全文边界。sw-route 的三份参考文档（`docs/align.md`、`docs/node-spec.md`、`anti-patterns.md`）带「Codex 规划入口限定（就地适用）」：只有规划面（只读查询与预演 + 建线/建点/连边/节点规格/选型写入）经唯一工具执行，其余上游指令（`init`/`register`/`migrate`、`config unset` 与 `--global`、图手术与线维护子词、花名册与 instruction/spark 写入、任何落盘报告、起跑、派 subagent、执行循环、提交推送）一律不得执行；其余文档带「Codex 第一阶段只读限定（就地适用）」：全文所有上游写入、建点/改图、派 subagent、执行循环、提交或推送一律不得执行；
- 正文中命中动作规则的行——规则见 `scripts/host-adaptation.mjs#ACTION_LINE_PATTERNS`：第一阶段未开放的写入命令词（`init`/`register`/`migrate`、`config unset` 与 `config set ... --global`、`dag update/rm/split/status/approve/revive/undepend`、`cycle start/add/pause/...`、`spark add/promote/...`、`--fix` 等）、`hold`/`handoff`/`settle`/`advance`/`dispatch`、派发/派 subagent、执行循环、提交/推送/合入/拉取、`git commit/push/merge/rebase/worktree/...`，以及「你亲自（完成实施/按角色卡修复并写报告）」「按指南完成前置检查与隔离准备」「合并任务到同一个子 agent」「核对四项/要求补交」「修完回 Review/不再回审」「重跑一次复审」「记入 `run.md` 的自主决策清单/已知未解决项」等执行循环祈使句——都在行尾（表格行在末列内）追加「（上游语义；Codex 第一阶段不执行/不开放）」；已带第一阶段标记的行不重复追加，YAML frontmatter 不改动。规划面已开放的命令词（`dag add`、`dag depend`、`cycle create`、`config set` 工作区层、`hosts`、`cycle preflight`）不再被自动标注，该规则是确定性的自动标注，未命中规则的行仍受上一条全文限定约束；
- `skills/sw-conduct/docs/git-and-worktree.md` 中每个 shell 代码块（`pwsh` 等）在开头插入 `# 上游语义；Codex 第一阶段不执行/不开放（以下代码仅作上游参考，不得执行）` 注释，块内命令保持上游原文但不再呈现为可运行指令。

该规则当前覆盖并记录在 `sync-manifest.json` 的 17 个文件：`skills/sw-route/SKILL.md`、`skills/sw-route/docs/align.md`、`skills/sw-route/docs/node-spec.md`、`skills/sw-route/anti-patterns.md`、`skills/shared/subagents.md`、`skills/shared/talking.md`、`skills/sw-conduct/SKILL.md`、`skills/sw-conduct/anti-patterns.md`、`skills/sw-conduct/docs/conduct-state.md`、`skills/sw-conduct/docs/conduct-node-tags.md`、`skills/sw-conduct/docs/review-fix.md`、`skills/sw-conduct/docs/git-and-worktree.md`、`skills/sw-conduct/subagent-prompts/execute.md`、`skills/sw-conduct/subagent-prompts/review.md`、`skills/sw-conduct/subagent-prompts/fix.md`、`skills/sw-conduct/subagent-anti-patterns/execute.md`、`skills/sw-conduct/subagent-anti-patterns/review.md`。

## 整份替换的宿主动作文档

这些上游文件写的是可执行的起跑/接力/跨宿主操作，必须改写；生成文件来自 `overlays/<lang>/<相对 skills 的路径>`，并保留上游只读语义在「只读参考」小节。

| 生成文件（overlay 目标） | 上游内容 | Codex 规划入口生成内容 |
|---|---|---|
| `skills/sw-route/docs/cycle-launch.md` | 落线 → 校验 → `advance`/`hold`+`dispatch` 起跑 → 交钥匙 | 建线（`cycle create`）、出生染线（`dag add --cycle` / `--from-file --cycle`）、连边、节点规格与选型写入经唯一工具执行；`cycle preflight`、`hosts` 发现、`dispatch --dry-run` 预演与 `advance <cycle> --preview` 只读预览可用；`hold` 认领与带 `authorize` 载荷的 `dispatch` 按宿主词分通道（`dsh`、`antigravity` 单节点、本机门牌；`codex` 两步桌面交付：建聊天回执尚无模型请求 → 确认侧栏可见 → `--visible` 发送唯一一轮；接单回执、待核对、不自动重发、不轮询、结算归执行侧、只读回看；桌面派发凭交付令牌收尾）可用；整线授权 `cycle grant <cycle>`（`grant` 载荷逐节点点名选型，与单节点 `authorize` 严格分开）与受限整线推进 `advance <cycle>`（绑定 `codex-planning-entry` 的授权下一波推进）、`advance <cycle> --stop`（点名归属调度方撤销）可用；`cycle start`/`cycle add`/上游引擎自身的无限制 `advance` 自动起跑与交钥匙不开放，保留上游起跑语义为只读参考，不给可执行 `pwsh` 块。 |
| `skills/sw-route/docs/cross-host.md` | `hosts` 探测、`config set host/model`、跨宿主显式模型与批准红线 | 只读的宿主与模型发现（`hosts`、`hosts --models <host>` 定向查询）、工作区层选型写入（`config set` 项目/线/节点层）与用户明确授权的单节点派发（DSH、Antigravity、Codex）可用；派给其他宿主与 `roster` 写入未开放且不得借道；保留上游路由/计费语义为只读参考。 |
| `skills/sw-conduct/docs/startup.md` | `/sw-conduct` 手动选线、`cycle start`、`advance` 收手规则 | 开局场景只做 `cycle list`/`cycle current`/`plan` 只读查询（含 `advance <cycle> --preview` 只读预览）并如实汇报，不得声称已起跑或等待下一棒；`hold` 认领、带 `authorize` 载荷的单节点授权派发与受限整线推进指回规划入口边界、不经本场景代跑；保留上游语义。 |
| `skills/sw-conduct/docs/close-and-handoff.md` | `handoff`/`settle`/`advance` 收尾动作表、`checkpoint` 续跑 | 收尾默认拒绝、仅可只读 `plan --after` 与 `advance <cycle> --preview`；唯一例外是桌面派发的聊天凭 `delivery` 交付令牌经工具先 `handoff` 再 `settle` 自己那个节点；上游引擎的 `advance` 不可达，入口的 `advance` 只开放受限整线三面（绑定 `codex-planning-entry` 的授权下一波、`--stop` 撤销），conduct 不得把它当作自己的下一棒；保留上游关节点与交接单语义以及「读数未测不填 0」等只读规则。 |
| `skills/sw-conduct/docs/conduct-dsh-dispatch.md` | DSH 宿主派发链、`DSH_CONDUCT_SPAWN_DRY_RUN` 等 | 标注为上游只读参考：conduct 侧的派发链（Sidecar 控制面、宿主接力、演练开关、面板批量推进）不读取、不启用；唯一工具里的单节点授权派发（`dispatch <cycle>` 带 `authorize` 载荷，遇演练开关按拒绝处理）按宿主词分三通道——`dsh` 与 `antigravity` 交各自的本机门牌、`codex` 走两步桌面交付；受限整线推进经 `cycle grant` + `advance <cycle>`（绑定 `codex-planning-entry` 的授权下一波、`--preview` 预览、`--stop` 停止），上游引擎的无授权 `advance` 拒绝；保留 DSH 链路事实。 |
| `skills/sw-conduct/docs/conduct-dispatch-troubleshooting.md` | DSH 派发故障排查、Sidecar/hub 降级 | 标注为上游只读参考：不运行 conduct 侧 DSH 派发链/Sidecar/自动恢复；上游引擎的无授权 `advance` 与无 `authorize` 载荷的真实 `dispatch` 拒绝，`dispatch --dry-run` 预演、`advance <cycle> --preview` 只读预览与 `cycle preflight` 校验可用，唯一启用的 DSH 通道是带 `authorize` 载荷的单节点授权派发，另有受限整线推进面（见 cycle-launch 文档）；保留故障语义。 |

`--lang en` 时有对应的 6 份英文 overlay，以及 5 个英文锚点补丁：`en-route-step5-no-launch`、`en-conduct-redline-no-relay`、`en-conduct-close-override`、`en-conduct-row6-not-executed`、`en-conduct-row9-not-executed`；英文技能同样经过顶部边界 banner、整份 overlay 与 `qualify:phase1-action-lines` 就地限定。当前发布件只包含选定语言的一套技能（`sync-manifest.json` 的 `language` 为 `zh`）。

## 保留不变的只读事实

- `vendor/superworker-core/` 里的引擎 `dist/`、`package.json` 与 `plugins/` 全量逐字节来自上游；`config describe` 的 `guides:` 指向这里的**完整激活指南**（例如 `plugins/code/docs/zh/code.md`、`plugins/code/docs/zh/doc-sync.md`，以及 `pipeline` 声明的 `review-fix.md`、`git-and-worktree.md`），没有被删改。
- `skills/` 下文档保留上游正文与只读事实：同步只在原文行尾追加就地限定标记、在段首插入限定说明或按上表改写明确的祈使句，不删除上游关于状态机、契约、审阅修复与 git/worktree 的事实描述。`sw-conduct` 的 `docs/conduct-state.md`、`docs/review-fix.md`、`docs/git-and-worktree.md`、`docs/conduct-node-tags.md` 与 `subagent-prompts/*.md`、`subagent-anti-patterns/*.md` 均已在原文上带就地限定；`anti-patterns.md` 与 `shared/*.md` 中引用的上游动作词同样带标记。
- 其余技能的 `SKILL.md` 只增加共同边界 banner，正文、引用文档与 `tools/`（如 `sw-split/tools/slice.mjs`）原样交付；所有相对 Markdown 链接在生成后重新指向扁平化后的技能/共享文档并校验可解析。
- 相对链接的扁平化只改 `skills/` 下的 Markdown；`vendor/` 下的激活指南不受链接改写或限定标记影响，保证与上游逐字节一致。技能 Markdown 统一为 LF，因此 CRLF 的 Git worktree 上游也能稳定生成同一结果。

## 上游更新时

1. 由人更新 `dsh-superworker` 的只读上游检出。
2. 跑 `node scripts/sync.mjs --upstream <dsh-superworker 根>`。若上游改了表的锚点文本，同步会报出具体补丁 id/文件并拒绝写入，请更新 `scripts/host-adaptation.mjs` 或 `overlays/` 再同步；通用就地限定会按同一规则处理上游新增的同类动作行。
3. 跑 `node scripts/verify.mjs`（离线核对 `sync-manifest.json`）与 `node scripts/sync.mjs --upstream <根> --check`（对上上游核对缺件/漂移）。
4. 跑 `npm test`；需要隔离加载 Codex 时再跑 `npm run test:codex`。

溯源：`sync-manifest.json` 记录上游包版本、可选 git commit、每个受管文件的 `origin`（相对上游 `packages/superworker-core/`）、大小、sha256、`kind` 与实际应用的 `adaptations`，以及 overlay 脚本/替换文件的 sha256。不记录绝对上游路径或时间戳，因此同一上游与同一语言连续同步的受管文件逐字节一致。
