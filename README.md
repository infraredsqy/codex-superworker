# Codex SuperWorker

在 Codex 里用聊天或面板规划任务、查看进度，把节点交给 Codex、DSH 或 Antigravity。插件自带引擎、技能、面板、共享启动器、用户级安装器与只读诊断。只用 Codex 时，无需安装另外两个宿主或 Python。

> **想直接安装、诊断或卸载？** 无需了解开发细节，直接看唯一详细指南 [INSTALL.md](INSTALL.md)（Agent 入口路标见 [AGENTS.md](AGENTS.md)）。

## 用户速览（安装前先看这 5 件事）

1. **可以做什么**：在 Codex 里规划与推进管线，把节点交给 DSH、Antigravity 或 Codex，三个宿主严格对等、共享同一份 `.superworker/` 台账。每个节点消耗所选宿主的配额；分配给 Codex 的节点会在共享桌面创建聊天并发送首轮任务。
2. **选哪个入口**　安装器保留原来的 Codex 快捷方式，在 Windows 开始菜单另建 **SuperWorker Desktop**。从共享入口启动可用面板，Codex 也能自动接单。当前 Windows 共享模式下，助手暂时无法用桌面原生工具读取或管理其他聊天。需要这些功能时，先确认手头任务已结束，完全退出后从原入口启动。普通入口仍可在聊天中规划和向 DSH、Antigravity 派单。
3. **何时需要本人在场**：
   - 安装、升级（含 Windows 一次性退出后升级/重开）、卸载前，确认预览列出的安装路径、权限影响、现有入口引用、配额影响与任何阻断原因（以及是否同意 `--purge-drift` 清理用户改动；`--after-exit` 不接受 `--purge-drift`）；
   - 运行期间若宿主弹出执行审批，由你亲自决定接受或拒绝；
   - 诊断报「进行中的轮次」时，单次快照无法区分正常推进、等待审批与已停滞——先回原聊天确认，**确认前不要中断、退出或重装**；
   - 遇到真正的连接身份不匹配（`codexHome` 或服务 PID 不符）、版本变化、旧连接、切换中断或原入口变化时，决定重开、恢复或人工处理。
4. **完整退出与升级有什么影响**：最小化、关窗留在托盘、连接暂断、派发端退出或 MCP 重启都**不会**结束本次共享服务。只有桌面主进程**真正退出**时，启动器才回收本次专属服务与连接桥——这**可能打断正在执行的任务**，重新打开后只能按可用历史核对，不能保证任务仍在运行。升级、卸载和恢复原入口必须等桌面完全退出后再进行；Windows 上如需“退出后自动完成一次升级并可选重开共享入口”，可显式选用 `--after-exit`（详见 [INSTALL.md](INSTALL.md) 第 9 节），期间如果你先手动重开了普通入口或共享入口，编排器会保留现有窗口、绝不强杀。另外，**确认安装版本/插件注册正常**与**确认实际连接建立**是两件事，升级或重开后应分别核对。
5. **怎样用一句话委托 Agent 安装或升级**（复制下面这句话发给没有开发背景的 Agent）：

> 请只使用当前发布件目录，先阅读 `AGENTS.md` 和 `INSTALL.md`。跑一次诊断样例冒烟和 `install/install.mjs preview --json`，把将创建或替换的文件与入口、权限影响、原入口校验、配额影响和所有阻断原因发给我，等我确认后再安装或升级。保留原桌面入口和当前运行的桌面进程。执行审批由我处理，派发回执不明时请保留证据供核对。

## 平台与当前验证边界

- **Windows**　已实测退出后升级并自动重开、侧栏建聊、新聊天权限继承和[面板](docs/panel.md)写入灵感。三宿主 [EXP3 实机接力](docs/desktop-session.md#exp3-实机接力) 一次启动完成 9 个节点。从面板点「开始推进」也已跑通一条 3 节点跨宿主管线。直接双击快捷方式、托盘行为和新版运行卡片仍待现场验收。
- **macOS / Linux**：仅完成公共层/样例形态的模拟与单元测试（WSL2 仅验证公共层与服务协议）；**未完成原生桌面验收，尚未交付硬杀启动器时的作业对象等价物，直连适配器尚未向启动器报告对端到达，且不支持 `--after-exit` / `--reopen-shared` / `--reopen-only`**。

完整平台矩阵、已知限制、实测诊断输出与恢复步骤见 [INSTALL.md](INSTALL.md)。

## 对等宿主与管线推进

三个宿主（DSH、Antigravity、Codex）直接读写同一份 `.superworker/` 台账，统一由随包 `superworker-core` 决定认领、预检、重试、交单、结算与接力。

- **MCP 单一入口**：`superworker` 工具把 Core 的全部词直接透传给 `superworker-core`（含 `init`、`plan`、`dag`、`cycle`、`config`、`hold`、`dispatch`、`advance`、`handoff`、`settle`、`session`、`instruction`、`issue`、`spark`、`hosts`、`version`、`doctor` 等），不设命令白名单、不设 `authorize` / `delivery` / `docs` 额外参数，也不做 `settle` 隐式自动接力。
- **模型与档位（三端对称）**：本机自派发（`host === drivingHost`）允许省略模型与档位，继承宿主默认配置；跨宿主入站门牌默认要求显式模型（可通过配置/环境变量 `SW_CODEX_REQUIRE_EXPLICIT_MODEL` 调整），档位始终可选。
- **节点生命周期归 Core**：Core 的 `meta/sessions/<node>.json` 记录派发会话信息，Core 的 `started` 标记与 `relay-faults` 负责并发防重与故障留痕；Codex 不再维护平行的影子账本、额外交付令牌或独立恢复命令。
- **接收其他宿主的工作**：从共享入口打开 Codex 后，DSH 或 Antigravity 可把已认领的 Codex 节点交给共享门牌，Codex 创建聊天并发送首轮。
- **新聊天权限**：本机派单和跨宿主入站都跟随当前账号在 Codex **新聊天**中保存的本机权限选择。项目单独配置了权限、宿主有限制或无法确认选择时，沿用共享服务的生效配置。插件不修改用户设置，也不替用户审批。详见[权限继承](docs/permission-inheritance.md)。
- **工作目录与项目**　首次派单时，插件可请 Codex 打开尚未添加的目录，桌面可能切换项目并询问是否信任该文件夹。希望无人值守时，可事先打开目标目录并处理信任提示。若未能及时归组，可在「最近」中查找聊天。关联工作树共用主仓库的 `.superworker/` 台账。

详见[平等宿主接力约定](docs/cycle-advance-contract.md)和[技能说明](docs/host-differences.md)。

## 安装与在 Codex 中显式引用 `sw-route`

> 要使用面板和 Codex 自动接单，请按 [INSTALL.md](INSTALL.md) 安装。下面的命令只注册插件，跳过了共享入口和桌面绑定的安装。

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
3. `sw-route` 与其他宿主运行同一份上游技能语义，通过 `superworker` 工具直接操作台账与推进管线。

在源码检出根运行 `npm run test:installed` 与 `npm run test:desktop:lab` 可在隔离 `CODEX_HOME` 与模拟模型下验证插件安装、共享启动器、权限继承与真实 App Server 派发端到端。

## 单一 `superworker` 工具

把命令的第一个词放在 `word`，子命令和各个参数依次放在 `args`，用 `cwd` 指定工作区绝对路径。含空格的正文保留为一个参数。传 `help: true` 查看帮助。

```json
{"word":"config","args":["describe","code","test_tier","doc_sync"],"cwd":"C:/path/to/project"}
```

## SuperWorker 面板

从共享入口启动 Codex，在桌面「更多」或聊天侧栏的「更多」中打开 SuperWorker。聊天入口优先打开聊天所在的工作区。全局入口恢复上次手动选择的工作区，或者打开 Codex 项目列表里的第一个工作区。**操作前看一眼顶部的工作区**，手动选择优先。

- **管理台账**　浏览地图和节点详情，记录、完成或搁置灵感，新增、归档或撤回指令，调整项目、管线和节点配置。
- **模型与配置**　设置里的全局默认和模型名册供本机各项目共用。选择 Codex 模型时可一并设置思考强度。首次引导、地图样式、固定标签和插件开关只保存在本机 Codex 偏好中。
- **开始工作**　新规划、开节点、推进和重试可能创建聊天并发送首轮请求，消耗目标模型的额度。批量执行前建议核对节点选型、复审轮数和并发数。执行审批沿用各宿主设置。

面板可见时会定期刷新，也可点「重新读一遍」。「当前」页显示所选项目正在由 Codex 执行的节点和最近动态。地图上长按有对应 Codex 聊天的节点，可以打开已有聊天。其他宿主的聊天请到对应宿主查看。若首轮回执不明，先核对聊天和台账再决定是否重试。入口深链有时只会打开插件详情页。更多细节见[面板说明](docs/panel.md)。

## 同步、校验、打包

> **以下命令仅在源码检出根执行**：`scripts/pack.mjs` 产物只含安装与运行时文件，不含 `scripts/`、`tests/`、`package.json`。在打包出的独立目录里请只按上面的安装步骤使用 Codex 插件；发布件的加载与调用验证由隔离测试自行打包完成。

同步和跨仓测试读取两个上游。DSH 提供已构建的 Core、插件、技能和独立面板，Antigravity 提供共享 MCP 代码和主题适配。校验、打包和插件运行均可脱离上游仓库。开发者可在源码仓使用 `$sync-codex` 检查两边的变化并同步。

```pwsh
$dsh = 'C:/path/to/dsh-superworker'
$ag = 'C:/path/to/antigravity-superworker'
$out = 'C:/path/to/isolated/codex-superworker'
npm --prefix $dsh run bundle:standalone-ui                    # 在 DSH 构建独立面板
node scripts/sync.mjs --upstream $dsh --mcp-upstream $ag --lang zh
node scripts/sync.mjs --upstream $dsh --mcp-upstream $ag --lang zh --check
node scripts/verify.mjs                                        # 离线核对 sync-manifest.json
node scripts/pack.mjs --out $out                               # 打独立发布目录
```

- 默认读取同级 `../dsh-superworker` 与 `../antigravity-superworker`。可用 `SW_UPSTREAM_DIR` 和 `SW_MCP_UPSTREAM_DIR` 指定路径，命令行选项优先。`--lang zh|en` 默认 `zh`，`--root <dir>` 可把生成物写到别处做对照。
- `sync-manifest.json` 记录两边的版本和提交，以及每个文件的来源、大小与 SHA-256。相同输入产生逐字节一致的输出。`verify` 会列出缺失、改动和多余的文件。
- `vendor/superworker-core/`、`vendor/superworker-ui/`、`skills/`、`mcp/shared/` 和清单由脚本生成。共享 MCP 在 AG 源仓维护，Codex 的工作区解析、权限和派发留在本仓。
- **文件安全**：`pack.mjs` 与 `sync.mjs` 在写入或清空前校验目标根与受管目录的归属与规范路径；遇到软链接目标、外来文件或陌生顶层目录一律拒绝并原样保留。

## 测试

> **以下命令仅在源码检出根执行**：`npm test` 与 `npm run test:installed` 依赖源码检出里的 `package.json`、`tests/` 与 `scripts/`。

```pwsh
npm test                 # 快档：同步与溯源、MCP 透传与规划、宿主模型发现、DSH/AG/Codex 派发与工作树回归（进程内替身）
npm run test:desktop     # 桌面库快档（launcher / session / dispatch / inbound-door）
npm run test:desktop:lab # 隔离真实 Codex App Server 实验（权限继承 / 桌面交付 / 启动器）
npm run test:panel       # 面板快档（已并入 npm test）：项目选择、台账帧、页面运行时、真实 stdio 协议面
npm run test:panel:lab   # 面板真实 CLI lab（单列）：打包注册 + 真实共享 App Server，派单使用本机模拟模型
npm run test:panel:render # 面板离线渲染（单列）：Chrome 沙箱 iframe × 亮暗 × 1440/440，另需 Python/Playwright
npm run test:peers       # 可选跨仓联调：需同级 dsh-superworker 与 antigravity-superworker 及已构建的 Core，六个方向共享临时台账
npm run test:installed   # Windows 隔离安装、启动、插件缓存派单和卸载（替身桌面与模拟模型）
```

`npm test` 不启动 Codex、不联网、不改用户配置；测试样本都在系统临时目录生成并在结束时清理。

面板重型档（`test:panel:lab`、`test:panel:render`）另需真实 Codex CLI、EXP3 工作区或 Python/Playwright，前置与证据边界见 [docs/panel.md](docs/panel.md)。

桌面共享启动器（`launcher/`）、安装器全档（`install/`）与环境诊断（`diagnostics/`）的专项不在 `npm test` 内，单独复跑命令见 [docs/desktop-launcher.md](docs/desktop-launcher.md)、[docs/install.md](docs/install.md) 与 [diagnostics/README.md](diagnostics/README.md)。

## 目录

`scripts/pack.mjs` 产物（发布件）目前携带以下安装与运行时文件：

- `plugin.json`、`mcp.json`、`.agents/plugins/marketplace.json` 包含插件清单、MCP 服务声明与本地 marketplace。模型使用 `superworker` 工具，面板另有仅向应用开放的工具。
- `mcp/superworker-mcp.mjs` 透传 Core 全部词，`mcp/cycle-advance.mjs` 按宿主路由派发，`mcp/dsh/`、`mcp/antigravity-dispatch.mjs`、`mcp/desktop/` 分别负责三个宿主的轻量执行器。`mcp/hosts-probe.mjs` 提供宿主发现和模型查询，`mcp/panel/` 承载[原生面板](docs/panel.md)。见 [DSH 派单](docs/dsh-dispatch.md)、[Antigravity 派单](docs/antigravity-dispatch.md) 和 [桌面交付](docs/desktop-session.md)。
- `vendor/superworker-core/`、`vendor/superworker-ui/`、`skills/`、`mcp/shared/`、`sync-manifest.json` 包含两处上游的同步产物和来源记录。
- `launcher/`：随桌面启停的共享启动器（单实例锁、私有目录、插件连接层状态门、跨平台公共件与 Windows/macOS/Linux 平台适配，见 [docs/desktop-launcher.md](docs/desktop-launcher.md)）。
- `install/`：用户级可逆安装器（`preview` / `install` / `upgrade` / `uninstall` / `recover`、Windows 一次性 `--after-exit` / `--reopen-shared` / `--reopen-only` 编排器与三平台入口适配，见 [docs/install.md](docs/install.md)）。
- `diagnostics/`：只读环境诊断 CLI（九态词汇表、活跃轮次保守提示、无安装样例冒烟与 JSON 输出，复跑命令见 [diagnostics/README.md](diagnostics/README.md)）。
- `AGENTS.md`：Agent 入口路标；`INSTALL.md`：唯一详细安装与恢复指南；`docs/`：专题工程说明；`README.md`：本说明。

以下仅源码检出提供，不随 `scripts/pack.mjs` 发布件分发：

- `scripts/sync.mjs`、`scripts/verify.mjs`、`scripts/pack.mjs`、`scripts/lib/sync-core.mjs`：同步、校验、打包脚本。
- `tests/`：可复跑测试；`package.json`：`sync`/`verify`/`pack`/`test`/`test:desktop`/`test:desktop:lab`/`test:panel`/`test:panel:lab`/`test:panel:render`/`test:peers`/`test:installed` 脚本。
- `design/`、`experiments/`：工程设计与兼容性探针实验区，不随发布件分发。
