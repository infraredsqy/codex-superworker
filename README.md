# Codex SuperWorker

SuperWorker 的 Codex 本地插件。它把 DSH 引擎与插件（`vendor/superworker-core/`）、适配后的技能（`skills/`）、单工具 MCP（工具名 `superworker`）、随桌面启停的共享启动器（`launcher/`）、用户级可逆安装器（`install/`）与只读环境诊断（`diagnostics/`）打在一起；运行时不依赖 Python、Antigravity、DSH 服务或开发机上的其他工程。

> **想直接安装、诊断或卸载？** 无需了解开发细节，直接看唯一详细指南 [INSTALL.md](INSTALL.md)（Agent 入口路标见 [AGENTS.md](AGENTS.md)）。

## 用户速览（安装前先看这 5 件事）

1. **可以做什么**　在 Codex 里规划管线，把节点交给 DSH、Antigravity 或 Codex。你可以单独派发一个节点，也可以批准整线运行。每个节点消耗所选宿主的配额。Codex 收到任务后先建聊天，等你确认可见才发送首轮。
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

## 规划与接力

三个宿主各自读写同一份工作区台账。DSH 和 Antigravity 可以直接交接，不要求 Codex 在线。向 Codex 派单时，发送方需要带有 Codex 适配器的版本。

- **规划读回**：帮助、工作区识别（`version` / `doctor`）、规划查询与选型（`plan`、`dag list/info/context/search/open/validate/help`、`cycle list/current/show/preflight`、`config list/get/describe`、`session list/show`、`instruction list`、`spark list`）、宿主与模型发现（`hosts` 先发现可达宿主、`hosts --models <host>` 只向点名宿主定向查询模型，从不群发拉取），以及无副作用的派发预演（`dispatch <cycle> --dry-run`：不认领、不落盘、不开会话）。帮助请求只对这套开放词/子词开放：帮助页顶部先给出当前允许清单与禁用声明，下方随包上游帮助原文仅作只读参照。`cwd` 请传含 `.superworker` 的工作区根目录绝对路径（linked worktree 会解析回主树）。遇到缺失、相对路径、不存在的目录，或当前目录没有 `.superworker` 台账，工具会明确报错，并拒绝改去读用户目录或其他仓库。`--project` 只接受与 `cwd` 相同的路径（或 linked worktree 解析回的主树根）。
- **规划写入（只作用于 cwd 选定的工作区）**：建线 `cycle create <id> [--title]`；建点与批量建点 `dag add`（单点，或 `--from-file <批量.json>` 一次整批：`ref`/`title`/`mode`/`weight`/`depends_on`/`config`，任一行非法整批拒绝；`--cycle <线名>` 出生染线）；连边 `dag depend <id> --on <依赖 id…>`；选型写入 `config set <键> <值>`（仅项目 / `--cycle <id>` / `--node <id>` 层；`--global` 写用户主目录，一律拒绝；`--host` 与 `--effort` 指定宿主与思考档位）；节点意图与规格 `node docs`（插件辅助词：`docs` 载荷按节点 id 写 `.superworker/nodes/<id>/intention.md` 与 `spec.md`，仅未开跑节点，坏 id 整次拒绝）；认领选中任务 `hold <node> --cycle <线名>`（把用户选中的节点钉到线上，不开会话）。`--from-file` 批量文件必须是选定工作区内的绝对路径（`.superworker/meta/batch/` 是上游约定的临时位置）；写在 `docs` 载荷里的内容只落节点文档，不碰台账其他文件。
- **单节点派发**　`dispatch <cycle>` 附 `authorize: {node}`，点名一个已认领节点。Codex 单独接到的本地任务收尾后停下。派给其他宿主时，接收方执行本身的管线规则，可能继续接力。
- **管线推进**　先用 `hosts` 和 `hosts --models <host>` 定向查询。先固定每个节点的宿主、模型与必要的力度，检查 `cycle preflight`，用 `advance <cycle> --preview` 只读看计划。用户同意后，`advance <cycle>` 附 `authorize: {cycle}` 调用一次共享引擎。后续由执行宿主结算并推进，任何一方都可以发起，没有常驻总调度。
- **暂停与恢复**　`cycle pause <cycle>`、`cycle resume <cycle>` 各附本次的管线授权。暂停保留在途任务，恢复后先查 `plan`。接单不能证明任务完成，回执不明要先核对，绝不自动重发。
- **接收其他宿主的工作**　从共享入口打开 Codex，DSH 或 Antigravity 可把已认领的 Codex 节点交给它。用户亲眼看到并确认后，在 Codex 用 `dispatch <cycle> --visible` 附 `authorize: {node}`。普通桌面入口不提供接收服务。
- **失效的待确认聊天**　遇到广播未确认或桌面重连，先暂停，在原工作区用 `release-pending <cycle> <node> --preview` 核对聊天，再按[未发送聊天恢复流程](docs/cycle-advance-contract.md#恢复失效的未发送聊天)处理。不要删记录或自动重发。
详见[平等宿主接力约定](docs/cycle-advance-contract.md)和[技能边界](docs/host-differences.md)。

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
3. `sw-route` 用唯一工具落图和确认范围。任务交给目标宿主后，规划会话即可离开。在途的 Codex 桌面任务仍依赖本次共享服务。

在源码检出根运行 `node tests/codex-isolated-acceptance.mjs` 会把打包产物装进一次性 `CODEX_HOME`，用真实 Codex 的插件目录、技能清单、`mcpServerStatus/list` 与 `mcpServer/tool/call` 验证 `codex-superworker:sw-route` 已识别且唯一工具 `superworker` 可调用，并在隔离工程里走通规划写入（建线、批量建点、连边、节点文档、选型）与读回；`hold` 认领与授权门经真实 Codex 验证——`hold` 写入生效，不带 `authorize` 载荷的真实派发在策略层被拒（不触任何门牌，可证未派单；经真 Codex 的授权派发刻意不跑，以免命中开发者本机真实 DSH 门牌）；对打包件自身的入口在进程内驱动，由隔离 DSH 替身接单并走完替身侧交单、结算与读回。该验收入口只在源码检出里提供；`scripts/pack.mjs` 打出的发布件目录不含 `tests/`。

## 单一 `superworker` 工具

工具传 `word`、字符串数组 `args` 和绝对工作区 `cwd`。用 `help: true` 查看可用范围。`docs` 用于节点规格。`authorize` 每次只接受一个字段，`node` 用于点名派发或确认发送，`cycle` 用于推进、暂停或恢复。`delivery: {token}` 只由收到任务的聊天用于本节点 `handoff`、`settle`。不要记录或转发令牌。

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
npm run test:peers       # 可选跨仓联调，需同级 dsh-superworker 与 antigravity-superworker 及已构建的 Core。六个方向共享临时台账，模型、桌面和外部接收服务使用替身
npm run test:installed   # Windows 隔离安装、启动、插件缓存派单和卸载。使用替身桌面与模拟模型
npm run test:codex   # 独立入口：隔离真实 Codex 加载打包件并调用唯一 superworker 工具（含打包件入口的授权派发到隔离替身、桌面交付端到端：隔离共享服务 + 模拟启动记录、模型与桌面，被派聊天经自己的插件 MCP 进程读材料、修失败测试、复跑、留痕并凭交付令牌 handoff+settle）
```

`npm test` 不启动 Codex、不联网、不改用户配置；测试样本都在系统临时目录生成并在结束时清理。上游不在默认同级位置时设 `SW_UPSTREAM_DIR`。`test:codex` 可用 `SW_CODEX_EXE` 指定 Codex 可执行文件、`SW_ISOLATION_ROOT` 指定隔离父目录、`--evidence <file>` 导出完整证据 JSON。验收不依赖本机登录态（插件/技能/MCP 清单与 `mcpServer/tool/call` 均无需登录）；实际模型对话中的技能激活仍属独立桌面/账号验证范围。实测命令、计数与耗时见节点报告。

桌面共享启动器（`launcher/`）、安装器全档（`install/`）与环境诊断（`diagnostics/`）的专项不在 `npm test` 内（安装器快档已纳入 `npm test`），单独复跑命令与实测覆盖见 [docs/desktop-launcher.md](docs/desktop-launcher.md)、[docs/install.md](docs/install.md) 与 [diagnostics/README.md](diagnostics/README.md)。

## 目录

`scripts/pack.mjs` 产物（发布件）目前携带以下安装与运行时文件：

- `plugin.json`、`mcp.json`、`.agents/plugins/marketplace.json`：可移植插件清单、单工具 MCP 声明与本地 marketplace。
- `mcp/superworker-mcp.mjs`：Node stdio MCP 服务器（规划入口：读回与规划写白名单、授权派发按宿主词路由、桌面交付两步门与交付凭据收尾、拒绝策略）；`mcp/dsh/`：DSH 本机派单适配器（门牌记录、环回请求缝、`createDshDispatch`/`createDshExecutor`，见 [docs/dsh-dispatch.md](docs/dsh-dispatch.md)）；`mcp/desktop/`：桌面共享会话库与交付执行器（最小 RFC6455 客户端、stdio/proxy 传输、钉死 codexHome 的会话客户端、派发协议与 guard、`createDesktopExecutor` 两步桌面交付，见 [docs/desktop-session.md](docs/desktop-session.md)）；`mcp/planning-writes.mjs`：`node docs` 辅助词的实现（校验 `docs` 载荷、按节点 id 写节点文档并提供插件帮助页）；`mcp/hosts-probe.mjs`：宿主门牌扫描、定向模型目录与本机 Codex 目录读取（供 `hosts`、`cycle preflight` 和路由预演使用）。
- `vendor/superworker-core/`、`skills/`、`sync-manifest.json`：同步生成物（随包引擎/插件、整理后的技能、溯源清单）。
- `launcher/`：随桌面启停的共享启动器（单实例锁、私有目录、插件连接层状态门与 `describeLaunch`/`verifySameLaunch`、跨平台公共件与 Windows/macOS/Linux 平台适配，见 [docs/desktop-launcher.md](docs/desktop-launcher.md)）。
- `install/`：用户级可逆安装器（`preview` / `install` / `upgrade` / `uninstall` / `recover`、Windows 一次性 `--after-exit` / `--reopen-shared` / `--reopen-only` 编排器与三平台入口适配，见 [docs/install.md](docs/install.md)）。
- `diagnostics/`：只读环境诊断 CLI（九态词汇表、活跃轮次保守提示、无安装样例冒烟与 JSON 输出，复跑命令见 [diagnostics/README.md](diagnostics/README.md)）。
- `AGENTS.md`：Agent 入口路标（安装/诊断/升级/卸载 Agent 的最短路径与硬性边界）；`INSTALL.md`：唯一详细安装与恢复指南（预检、权限、安装、启动与诊断、常见情景走读、平台矩阵、升级回滚与卸载）。
- `docs/`：专题工程说明（含 `host-differences.md`、`desktop-session.md`、`dsh-dispatch.md`、`antigravity-dispatch.md`、`desktop-launcher.md`、`install.md`、`diagnostics.md`）；`README.md`：本说明。

以下仅源码检出提供，不随 `scripts/pack.mjs` 发布件分发：

- `scripts/sync.mjs`、`scripts/verify.mjs`、`scripts/pack.mjs`、`scripts/host-adaptation.mjs`、`scripts/lib/sync-core.mjs`：同步、校验、打包与宿主适配规则；`overlays/<lang>/` 是整份宿主动作文档来源。
- `tests/`：可复跑测试；`package.json`：`sync`/`verify`/`pack`/`test`/`test:codex` 脚本。
- `design/`、`experiments/`：工程设计与兼容性探针实验区（含原生工具与审批探测），不随发布件分发。
