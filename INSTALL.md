# Codex SuperWorker 安装、诊断与恢复指南

本文档是面向用户和**没有开发背景的安装 Agent** 的唯一详细指南。只需一份独立发布件目录和本文档，即可完成预检、安装、启动、诊断、验收、升级回滚与卸载恢复；不需要源码检出、上游仓库或开发机路径。

> **先读这一段（安装 Agent 必看）**：所有命令都从**发布件根目录**（即包含 `plugin.json`、`install/`、`launcher/`、`diagnostics/` 的目录）执行。任何涉及写入用户目录、替换文件、删除用户改动或影响桌面启动的步骤，都必须先向用户说明并等待确认；不要静默提权，不要修改原桌面入口，也不要代替用户确认界面可见或批准执行命令。

## 1. 先了解安全红线与人工介入点

在动手前，向用户确认以下两条基本设计：

1. **只走显式共享入口（方案 A）**：插件和桌面共用本次启动的同一个 Codex App Server。没有独立常驻后台、无头模式或第二条派发路线。
2. **保留原入口**：安装器**只读校验**用户原有的 Codex 桌面入口，**绝不修改或删除它**；它只在用户目录下新建一个本安装自建的共享入口（如开始菜单快捷方式 `SuperWorker Desktop.lnk`）。普通入口依然保留规划、DSH、Antigravity 和桌面原生 `codex_app` 工具（`dsh` 与 `antigravity` 派单走各自的本机门牌，不经共享桌面启动器）。
3. **配额与费用归属**：
   - `preview`、`--dry-run`、样例冒烟与只读诊断**不发起模型请求、不消耗配额**。
   - 授权单节点派发会消耗**节点所选宿主**的配额（`dsh` / `antigravity` / `codex`）。其中 `codex` 路线第一步只建聊天、**零模型请求**；你确认侧栏可见并同意加 `--visible` 后才发出唯一一轮。整线推进（先 `cycle grant <cycle>` 签发整线授权、再 `advance <cycle>` 每次调用推进一波）同样按授权点名的宿主逐节点消耗配额，`advance <cycle> --preview` 与 `dispatch <cycle> --dry-run` 只读预览、零配额。
   - 若用户选择[桌面接力](docs/desktop-launcher.md)，先打开监听该工作区和管线的共享入口，再给 `desktop-launcher-relay` 授权。签发后可能立即派单，退出后须重新授权。整线外派遇 `manual-handoff` 表示外部宿主未声明 `execute-only-v1`，须停下核对，禁止自动改投。
   - 接单回执不是完成结算；回执不明时保持待核对，**绝不自动重发**，避免重复消耗配额。

### 区分两类人工决定：可见确认 vs 执行审批

| 决定类型 | 发生在什么时候 | 你能做什么 | Agent 严禁做什么 |
| --- | --- | --- | --- |
| **可见确认**（`--visible`） | 桌面交付两步中的第一步已建好新聊天、尚未发出模型请求时 | 在桌面侧栏亲眼确认该聊天已出现，然后同意加 `--visible` 发出唯一一轮 | 禁止把服务端事件、诊断日志或脚本输出当作“侧栏已可见”；禁止擅自替用户加 `--visible` |
| **执行审批**（`:workspace` / `on-request` / `user`） | 被派任务在工作区内尝试执行受审批保护的命令时 | 在桌面弹窗中亲自选择接受或拒绝；拒绝后命令不执行、该轮以 `interrupted` 结束 | 禁止代替用户同意或拒绝；禁止用 `thread/resume` 或自动脚本抢接悬起审批请求 |

### 何时必须停下请用户介入

遇到以下任一情况，**立刻停止自动步骤**，把原始输出和原因转述给用户，等待明确指令：

- `preview` 的 `wouldRefuse` 非空（例如原入口被修改/缺失、目录含陌生文件、缺少 Codex CLI、`codexHome` 不存在、存在待恢复的升级中断记录）。
- 安装根或状态路径不满足平台约束（Windows 下位于系统临时目录 `TMP`/`TEMP` 内，或私有 socket 路径达到/超过 88 个 UTF-8 字节）。
- 升级或卸载提示 `launcher-running`（共享启动器仍在运行）：必须请用户**完全退出**桌面，绝不强杀进程。
- 升级、重装或卸载提示 `app-drift` 或 `root-foreign`（用户改过安装目录里的文件或放进了陌生文件）：逐条列出文件名并停下。`--purge-drift` 的适用范围因命令而异：**仅 `uninstall` 同时支持 `app-drift` 与 `root-foreign`**；`upgrade` 仅对 `app-drift` 检查 `--purge-drift`（不处理 `root-foreign`）；**重装（`install`）完全不读取 `--purge-drift`**，遇 `app-drift` 或 `root-foreign` 始终拒绝（报错提示先运行 `uninstall --purge-drift`）。仅在用户明确同意且对应命令支持时才可带 `--purge-drift`。
- 诊断报告 `identity-mismatch`（**真实的连接身份冲突**：应答的 `codexHome` 或服务 PID 与记录不符）、`version-drift`（版本变化）、`missing-dependency`（缺依赖）或 `unverified`（无法证明的关键前提）。注意：诊断中遇到单次 `inProgress` 活跃轮次**不会**报 `identity-mismatch`，见第 8.3 节。
- 卸载报告 `registration-left`（插件或市场注册移除无法确认）：产品根已被保留以防悬挂注册，需从报错文本（`--json` 的 `error` 字段）给出的手动移除命令中执行后，再重跑 `uninstall`。
- 目标平台是 macOS 或 Linux：两平台尚未完成原生桌面实机验收，直连适配器尚未向启动器报告桌面对端到达，且不支持 `--after-exit` / `--reopen-shared` / `--reopen-only`（会以 `after-exit-unsupported` 拒绝）；继续前必须明确告知用户当前验证边界。

## 2. 平台支持矩阵与已知限制

> **实测版本带**：当前所有兼容性与诊断判据均基于 **Node.js `v26.15.0`、`codex-cli 0.180.0-alpha.5.1`、`codex-app-tools` 缓存 `26.1218.51550`**。若任一版本变化，需按源码检出中的兼容性复测规程重新核验，不能自动沿用旧结论。

请严格区分三类证据：**模拟**（进程内替身/样例记录）、**隔离 CLI**（真实 Codex CLI 与隔离配置/模拟模型，不碰日常桌面）、**真实桌面**（用户亲眼看到的日常 GUI 行为）。

| 平台 | 默认安装根 / 自建入口 | 默认状态根（仅独立启动启动器时） | 已验证范围（实测层级） | 原生工具限制与已知边界 | 未知 / 待现场验收 |
| --- | --- | --- | --- | --- | --- |
| **Windows**（参考实现） | `%LOCALAPPDATA%\SuperWorker`；开始菜单 `SuperWorker Desktop.lnk`（经 `%LOCALAPPDATA%\SuperWorker\bin\open-desktop.vbs` 隐藏启动） | `%LOCALAPPDATA%\superworker-desktop`（**安装器安装后改为 `<安装根>/state`**） | **模拟 + 隔离 CLI 实测**：启动器状态机、私有目录 `icacls` 独占 ACL、C# 命名管道转 `AF_UNIX` 中继（上限 `< 88` UTF-8 字节）、作业对象随 helper 死亡回收服务、进程句柄退出通知；安装器真实 `.lnk` 创建/回读、真实 `codex plugin` 注册/升级/中断恢复/卸载、`--after-exit` 脱离受管进程树（`Win32_Process.Create`）升级与可选重开；诊断双独立服务对照与单次 `inProgress` 活跃轮次保守提示 | 共享模式下 **`codex_app` 原生工具不可用**（安装层在位，但清单默认 `enabled: false` 且依赖桌面进程树注入 `CODEX_APP_TOOLS_PIPE_PATH` 等环境变量，共享连接注册面无 `codex_app`）；需要原生工具请使用普通入口。Node 在 Windows 上无法直连 `AF_UNIX`，需由启动器编译 C# helper（`DesktopLink.cs`）。`--after-exit` 仅在显式启用且脱离本安装目录时运行，不支持 `--purge-drift` | 真实桌面快捷方式双击链（`wscript`/`vbs` → `node` → 启动器 → 桌面）、真实日常桌面一次性退出后升级与重开、Electron 单实例、托盘与任务栏/开始菜单真实呈现、真实侧栏可见确认、真实桌面审批弹窗与 `resume` 行为、用户亲手停止语义 |
| **macOS**（样例形态） | `~/Library/Application Support/SuperWorker`；`~/Applications/SuperWorker Desktop.app` | `$XDG_RUNTIME_DIR/superworker-desktop` 或 `~/Library/Application Support/superworker-desktop`（安装后为 `<安装根>/state`） | **仅模拟/单元测试**：应用包定位校验、直接子进程启动、自定义启动链、Unix 套接字端点形状、样例诊断记录。公共层测试不代表原生 GUI 可用 | **未交付** Windows 作业对象等价物（启动器被硬杀时可能留下服务进程，优雅退出会回收）；不支持 `open -a` 等分离式启动（启动器会拒绝非 `direct` 模式）；直连适配器尚未向启动器报告对端到达；**不支持** `--after-exit` / `--reopen-shared` / `--reopen-only`（报 `after-exit-unsupported`）；共享形态下原生工具预计受限但未做原生实机验证 | 全部原生桌面验收：应用激活与新启动区别、环境继承、关窗与退出应用、Dock/权限与更新、`codex_app` 行为 |
| **Linux**（样例形态） | `${XDG_DATA_HOME:-~/.local/share}/superworker`；`${XDG_DATA_HOME:-~/.local/share}/applications/superworker-desktop.desktop` | `$XDG_RUNTIME_DIR/superworker-desktop` 或 `~/.local/state/superworker-desktop`（安装后为 `<安装根>/state`） | **WSL2 仅验证公共层与服务协议；原生桌面仅模拟/单元测试**：`.desktop` 解析与 `Exec` 引号回环校验、直接子进程启动、自定义启动链、样例诊断记录 | **未交付**作业对象等价物（硬杀启动器可能留下服务）；各桌面环境的单实例激活差异未实测；直连适配器尚未向启动器报告对端到达；**不支持** `--after-exit` / `--reopen-shared` / `--reopen-only`（报 `after-exit-unsupported`）；原生工具未做原生实机验证 | 全部原生 Linux GUI 验收：单实例激活、安装包限制、套接字访问权限、进程退出、`codex_app` 行为 |

> **不要承诺未实测的兼容性**：目前没有任何平台已完成「正式插件在日常真实桌面上的端到端现场验收」。

## 3. 发布件清单（确认你拿到的是完整包）

在运行安装命令前，先确认发布件根目录包含以下运行时文件与目录：

- 根文件：`plugin.json`、`mcp.json`、`sync-manifest.json`、`README.md`、`AGENTS.md`、`INSTALL.md`
- 隐藏目录：`.agents/plugins/marketplace.json`
- 运行时目录：`mcp/`、`vendor/superworker-core/`、`skills/`、`launcher/`、`install/`、`diagnostics/`、`docs/`

如果缺少 `diagnostics/`、`AGENTS.md` 或 `INSTALL.md`，请停下来向提供发布件的人确认打包是否完整；不要从开发机或网上临时拼凑文件。

原始发布件不得包含 `mcp/desktop-binding.json`。这份本机绑定由安装器生成，仅随安装副本和插件缓存使用。若预览发现包内已有绑定，请换回原始发布件。

当前只有 Windows 可以进入共享桌面现场验收。macOS 和 Linux 的直连适配器尚未向启动器报告桌面对端到达，冷启动会超时。请勿把平台样例通过当作可用证明。

## 4. 预检（零写入）

### 4.1 检查基础运行环境

```pwsh
node --version      # 需要 Node.js 26 或更高版本（实测 v26.15.0）
codex --version     # 若不在 PATH，记录绝对路径并在后续传 --codex-exe <路径>
pwsh --version      # 仅 Windows 必需（PowerShell 7+）；安装器与启动器直接调用 pwsh / pwsh.exe
```

> Windows 上如果 `codex` 不在 `PATH`，安装器与启动器也会探测 `%LOCALAPPDATA%\OpenAI\Codex\bin\*\codex.exe`；仍找不到时必须用 `--codex-exe`（或环境变量 `SW_CODEX_EXE`）明确指定。仅装有系统自带 Windows PowerShell 5.1（`powershell.exe`）的机器无法运行安装器创建快捷方式及启动器编译中继 helper，需先安装 PowerShell 7+（`pwsh`）。

### 4.2 无安装诊断冒烟

先确认诊断工具自身可运行（只创建一次性临时样例目录，跑完自动删除，不改任何配置、不连日常桌面）：

```pwsh
node diagnostics/diagnose.mjs --sample win32
```

退出码为 `0` 即表示诊断工具工作正常（样例会如实报告 `version`、`connection`、`turns`、`visibility` 为 `unverified`，以及 `nativeTools` 为 `native-tools-limited`）。

### 4.3 运行安装预览（`preview`，零写入）

标准入口（Windows 为 `.lnk` 快捷方式；macOS 为 `.app` 包；Linux 为 `.desktop` 文件）：

```pwsh
node install/install.mjs preview `
  --from . `
  --entry-shortcut "<原桌面入口的绝对路径>" `
  --entry-exe "<Codex 桌面可执行文件的绝对路径>" `
  --codex-home "<用户 .codex 目录的绝对路径>" `
  --json
```

自定义启动链（三个平台写法一致，`--entry-chain` 为非空 JSON 字符串数组，`--entry-exe` 必填用于对端校验）：

```pwsh
node install/install.mjs preview `
  --from . `
  --entry-chain '["<启动程序>","<参数1>"]' `
  --entry-exe "<Codex 桌面可执行文件的绝对路径>" `
  --codex-home "<用户 .codex 目录的绝对路径>" `
  --json
```

可选参数：

- `--root <dir>`：自定义用户级产品根（不传则使用平台默认安装根）。
- `--entry-workdir <dir>`：启动链的工作目录。
- `--codex-exe <path>`：显式指定 Codex 可执行文件。
- `--codex-home <dir>` 指定已有配置目录。省略时优先使用 `CODEX_HOME`，未设置则使用用户主目录下的 `.codex`。核对预览中的 `codex.codexHome` 和 `codex.exe` 与日常环境相符，安装、桌面和服务会共用这份配置。
- `--desktop-loopback-proxy` 仅适用于 Windows。若原启动脚本单独给桌面传递本机 HTTP 代理，预览和安装命令都要加这个开关。安装器仅保存开关，启动时先核验桌面主进程，再从主进程读取唯一的 `--proxy-server=127.0.0.1:<端口>` 或 `--proxy-server=localhost:<端口>`，允许显式 `http://` 前缀。只接受无凭据的本地 HTTP 代理。服务进程的 `HTTP_PROXY`、`HTTPS_PROXY` 和 `ALL_PROXY` 使用该地址，`NO_PROXY` 为 `127.0.0.1,localhost,::1`。缺失、重复、无法核验或形态不符时拒绝启动服务。

默认情况下桌面启动链和服务继承共同父进程的代理环境。启动脚本在子进程内的改动无法传回父进程。无法确认原代理策略时停下核对，不要绕过网络检查，也不要把代理值或凭据写进 `--entry-chain`。

### 4.4 核对预览结果与保留原启动策略

把 `preview --json` 的以下字段向用户汇报并请求确认：

- `permissions`：将创建的产品根、首启时锁定的私有状态目录 `<root>/state`、新建的单个共享入口路径，以及将注册插件的 `codexHome`。
- `entryValidation` 显示原入口的只读校验结果。Windows 安装时记录快捷方式目标、工作目录、参数摘要和直接引用的已识别脚本摘要。之后预览、重装及启动会核对这些信息。若有变化，请先复核原入口。间接调用的脚本仍需单独核对。原有启动检查必须保留。
- `currentReferences`：已扫描到的现有入口引用（按开始菜单 / 任务栏固定 / 用户自建分类）。
- `recoveryPending`：如果为 `true`，说明存在上次中断的升级切换记录，按第 9 节先跑 `recover`，不要把它当成陌生文件。
- `wouldRefuse`：**必须为空**才能继续安装。

## 5. 权限与路径约束

- **全部用户级，无需管理员权限**：不写 `Program Files`、不写系统级环境变量、不改 `config.toml` 的其他内容。插件注册只经 `codex plugin marketplace add` 与 `codex plugin add` 完成。
- **Windows 私有路径约束（实测硬规则）**：
  1. 启动器状态目录（安装后为 `<root>/state`）会在首次启动时用 `icacls` 锁定为当前用户独占、关闭继承（真实 Codex CLI 会拒绝非独占 ACL 的 `CODEX_HOME` 或 socket 路径）。
  2. 私有 socket 路径长度**必须严格小于 88 个 UTF-8 字节**（实测 88 字节可行、91 字节 .NET `AF_UNIX` 连接报 `ArgumentOutOfRangeException`；产品默认布局约 71 字节）。自定义 `--root` 请使用短路径且避免过长中文/深层目录。
  3. 状态目录**不得位于系统临时目录（`TMP`/`TEMP`）内**，否则启动器守卫直接拒绝（真实服务拒绝此类路径）。
- **隔离配置原则**：每次冷启动只向本次启动链子进程树传递连接参数（如 `CODEX_APP_SERVER_WS_URL`）并写入受保护的本次启动记录，**不写全局环境、不扫描默认套接字、不开 TCP 端口**。

## 6. 执行安装

得到用户对预览结果的明确同意后，把预览命令中的 `preview` 替换为 `install` 并保留相同参数：

```pwsh
node install/install.mjs install `
  --from . `
  --entry-shortcut "<原桌面入口的绝对路径>" `
  --entry-exe "<Codex 桌面可执行文件的绝对路径>" `
  --codex-home "<用户 .codex 目录的绝对路径>" `
  --json
```

安装完成后，产品根布局如下（自包含，不再依赖发布件原位置或任何开发机路径）：

```text
<root>/app/                    打包产物整树（插件市场源 + 启动器 + 安装器）
<root>/app/mcp/desktop-binding.json  本机的状态目录、Codex 配置目录和 CLI 绝对路径
<root>/config/launcher.json    启动器配置（platform、codexHome、入口信息）
<root>/bin/                    入口辅助文件（Windows 下为隐藏启动的 open-desktop.vbs）
<root>/state/                  启动器状态根（首启时由启动器建立私有目录并锁当前用户）
<root>/install-manifest.json   所有权台账（版本、摘要、逐文件 sha256、所建入口、注册状态）
<root>/switch-journal.json     仅在升级换装瞬间存在；中断后供 recover 使用
```

补充说明：

- **幂等重装**沿用原启动策略并校验 `app/` 树、修复缺失的自建入口和复验注册。更换配置目录、CLI 或代理模式请重新审阅安装方案，重装无法就地改绑。重装遇到用户改动或陌生文件时会拒绝，清理前先按第 1 节核对。
- **不同版本**：如果 `<root>` 已装有另一份构建，`install` 会拒绝并提示改走 `upgrade`。
- **插件注册状态检查**：运行 `codex plugin list --marketplace superworker-local --json`，确认 `codex-superworker@superworker-local` 为 `installed=true, enabled=true`。如果安装了自定义 `--codex-home`，查询时带上相同的 `CODEX_HOME`。

## 7. 启动、重复点击与完整退出影响

1. **只从自建共享入口启动**：打开安装时创建的入口（Windows 开始菜单的 `SuperWorker Desktop.lnk`，macOS 的 `~/Applications/SuperWorker Desktop.app`，Linux 的 `superworker-desktop.desktop`）。
   - 如果直接运行启动器 CLI（仅供排查），命令为：
     `node launcher/desktop-launcher.mjs --config <root>/config/launcher.json --state-root <root>/state`
2. **重复点击不另开实例**：桌面与启动器运行期间，再次点击共享入口会被单实例锁拒绝（并报持有者 PID），不会创建第二个 App Server、不会新建聊天、不会抢焦点。
3. **普通入口仍可用**：普通入口继续保留规划、DSH 和 Antigravity 能力，以及桌面原生 `codex_app` 工具；但如果从普通入口请求本机 Codex 桌面派单，无法接入共享启动器。不要在普通桌面已经运行时启动共享入口——存在冲突时会拒绝并保持原状，不会自动关闭你的桌面。
4. **生命周期与完整退出的影响**：
   - 最小化、关窗但留在托盘、连接短暂断开、派发端退出或 MCP 重启，都**不会**结束本次共享服务。
   - **桌面短暂掉线**（`desktop-lost`）时暂停新派单，仅允许原连接进程重连后恢复。Windows 上负责连接的 Electron 子进程退出时，服务会保留到桌面主进程退出。若连接进程已经更换，请在保存工作后完整退出再重开共享入口。
   - **桥或服务先异常退出**（`faulted`）时停止新派单，不会自动重启或补发，必须重新打开桌面。
   - **桌面主进程真正退出**时，启动器会立即回收本次专属服务、连接桥、私有目录与锁。**这可能会打断正在执行的任务**；再次打开会创建全新的服务实例（新 `launchId` / epoch，旧确认全部作废），重开后只能按可用历史核对，不能保证原任务仍在运行。
   - **升级、卸载或恢复原入口**统一等桌面完全退出后再进行。

## 8. 诊断、实际输出示例与验收信号

> **重要**：用安装器安装后，启动器状态根位于 **`<安装根>/state`**，不是独立运行启动器时的默认目录。诊断时**务必传入 `--state-root <安装根>/state`**，否则会去读空目录并误报 `normal-entry`。

### 8.1 诊断命令与选项

```sh
node diagnostics/diagnose.mjs --state-root "<安装根>/state" --json "<临时目录>/diag.json"
```

常用选项：

- `--state-root <dir>`：启动器状态根（安装后传 `<安装根>/state`；不传则读平台默认状态根）。
- `--expect auto|shared|normal`：无启动记录时的口径（默认 `auto`/`normal` 报 `normal-entry`；预期桌面已开时传 `shared` 报 `desktop-not-open`）。
- `--json <out.json>` / `--json-stdout`：输出机器可读 JSON（推荐给 Agent 留档排查）。
- `--skip-connect`：离线模式，跳过真实 proxy 连接，相关检查记为 `unverified`。
- `--app-tools-dir <dir>`：只读指定 `codex-app-tools` 缓存目录。
- `--sample win32|darwin|linux`：无安装样例冒烟（临时物化多平台样例并离线诊断，跑完即删）。

退出码：`0` = 诊断完成（发现问题也算完成），`2` = 用法错误，`1` = 内部错误。

**只读红线**：诊断不会启动日常服务、不会创建会话或线程、不消耗额度、不改配置、不写状态根；连接白名单只调 `initialize` / `initialized` / `server/diagnostics` / `mcpServerStatus/list` / `thread/list` / `thread/read`，**绝不**调用 `thread/resume` 或 `turn/interrupt`；输出不包含环境变量、代理凭据、令牌或对话正文预览。

### 8.2 实际诊断输出示例（本机真实运行样本）

以下输出均在本机 Windows（`codex-cli 0.180.0-alpha.5.1`、`codex-app-tools 26.1218.51550`）实际执行只读命令取得，用来对照判断（为便于阅读省略了本地绝对路径前缀）：

**示例 A：未打开共享入口（本机默认状态根只读实测 — 正常现象，非故障）**

```text
SuperWorker environment diagnosis — win32 @ <默认状态根>
 overall    : 普通入口 [normal-entry] — no shared desktop launch is recorded; the normal entry keeps planning and DSH (the shared entry is simply not open)
 advice     : 这不是故障：普通入口保留规划与 DSH 能力。需要桌面派单时，从共享入口打开一次桌面。
 entry       : 普通入口 [normal-entry] — ...
 version     : 未检测 [unverified] (unknown) — no launch record: no recorded service version to compare against
 connection  : 普通入口 [normal-entry] — ...
 turns       : 未检测 [unverified] (unknown) — the advisory turn scan did not run (no verified connection or --skip-connect)
 visibility  : 未检测 [unverified] (unknown) — GUI rendering cannot be proven by any read-only probe: whether the SuperWorker chat is visible in the desktop sidebar must be confirmed by the user on the machine
 nativeTools : 原生工具受限 [native-tools-limited] — 缺桌面绑定/连接层未证实: ... — per ⑦, a criterion layer that cannot be proven reports unavailable, not available
 unverified : version, turns, visibility
 read-only  : no service started, no session created, no config changed
```

**示例 B：桌面暂时掉线（`--sample darwin` 合成样例冒烟 — `desktop-lost` 态）**

```text
SuperWorker environment diagnosis — win32 @ <临时样例目录>
 overall    : 共享服务可用 [shared-service-available] — the launch is open but the desktop connection dropped: dispatch pauses until the same desktop reconnects
 advice     : 同一桌面重连前派发暂停（⑥ desktop-lost 态明令暂停派发）：等同一桌面重连，或重开共享桌面入口；恢复派发前重跑诊断确认。
 ...
 note       : sample: darwin materialized from diagnostics/samples/darwin.json (temp copy removed after this run)
```

**示例 C：桥或服务异常退出（`--sample linux` 合成样例冒烟 — `faulted` 态）**

```text
SuperWorker environment diagnosis — win32 @ <临时样例目录>
 overall    : 旧连接 [stale-launch] — the recorded launch is faulted: the bridge or service ended abnormally and nothing restarts on its own
 advice     : 记录属于已结束的旧启动：重开共享桌面入口建立新启动；旧记录与旧确认一律作废，不会被自动接管。
 ...
 note       : sample: linux materialized from diagnostics/samples/linux.json (temp copy removed after this run)
```

> **说明**：在 Windows 上运行 `--sample darwin` 或 `--sample linux` 时，输出标题第一行显示的是当前执行诊断的宿主平台（`win32`），`note` 行标明实际物化的样例平台。另外，实际连接通过后，诊断会做一次只读 `turns` 快照（`thread/list` 一页加最多 5 个非 idle 线程的 `thread/read`）：遇到单次 `inProgress` 轮次时，文本输出会多出一行 `turnsNote`（保守提示：单次快照无法区分正常推进、等待审批与已停滞，请先回原聊天确认，确认前请勿中断），**`overall` 保持 `shared-service-available`、`turns` 为 `unverified`、`known: false`**，不再误报为 `identity-mismatch`；对话正文与路径在投影时即被丢弃。

### 8.3 九态结果、常见失败与恢复动作

`overall` 按优先级取最主要的已知状态：
`missing-dependency`（缺依赖） > `identity-mismatch`（权限不匹配） > `version-drift`（版本变化） > `stale-launch`（旧连接） > `desktop-not-open`（桌面未开） > `shared-service-available`（共享服务可用） > `normal-entry`（普通入口） > `native-tools-limited`（原生工具受限） > `unverified`（未检测）。

| 状态码 | 中文标签 | 常见触发原因 | 恢复动作 |
| --- | --- | --- | --- |
| `missing-dependency` | 缺依赖 | 解析不到 Codex 可执行文件，或记录的服务可执行文件已不存在 | 确认 Codex 安装并用 `--codex-exe` 或 `SW_CODEX_EXE` 明确指向；修复后重开共享桌面入口 |
| `identity-mismatch` | 权限不匹配 | **仅用于真正的连接身份冲突**：连接应答的 `codexHome` 或服务 PID 与启动记录不符 | **不得在该连接上派发**：先保存当前工作，再完整退出并重开共享入口，让记录、服务与连接三方重新一致 |
| `version-drift` | 版本变化 | 记录的服务版本与当前探得的可执行文件版本不一致 | 重开共享桌面入口以当前版本建新服务；若版本离开 `0.180.0-alpha.5.1` 实测带，需重新核验兼容性后再下结论 |
| `stale-launch` | 旧连接 | 指针在但记录目录缺失/损坏；启动处于 `faulted`/`draining`；记录端点拨不通 | 属于已结束的旧启动；重开共享入口建立新启动，旧记录与旧确认全部作废 |
| `desktop-not-open` | 桌面未开 | `--expect shared` 下无启动记录；或记录停在 `starting` 且无桌面端接入 | 从自建共享入口打开桌面一次；若长期停在 `starting`，检查启动器日志与原入口是否被拦截 |
| `shared-service-available` | 共享服务可用 | 记录 `open`（或 `desktop-lost` 暂停态，见 `advice`）且真实连接三方绑定通过 | 若为 `open` 且 `connection` 正常则可继续（同时留意 `turns` / `turnsNote` 提示）；若为 `desktop-lost` 则暂停派单，等同一桌面重连或重开入口；聊天可见仍须用户现场确认 |
| `normal-entry` | 普通入口 | 默认口径下无共享启动记录 | **非故障**：普通入口保留规划、DSH 和 Antigravity 派单能力；需要 Codex 桌面派单时请从共享入口打开 |
| `native-tools-limited` | 原生工具受限 | 缺安装件、当前连接注册面无 `codex_app`，或诊断不建线程导致第三层无法证明 | 共享形态下属**正常读数，不算故障**；需要 `codex_app` 请用普通入口 |
| `unverified` | 未检测 | 证据不足、`--skip-connect` 跳过连接、单次 `inProgress` 轮次或覆盖不全、疑似停滞（须跨时段无进展且审批人不可达），或 `visibility`（聊天可见**永远未知**） | 见下方 `turns` 保守判断说明或补齐前提后重跑；界面是否出现由用户本人现场确认 |

**进行中轮次（`turns`）的保守判断原则**（不新增第十态，只承载在九态词汇内）：

现有 `codex-cli 0.180.0-alpha.5.1` 的单次 `thread/read` 快照只包含线程 id、状态词、`inProgressTurns` 与覆盖信息，**缺少**进展变化（`progress-change`）、审批状态（`approval-state`）与审批人在线状态（`approver-online`）。因此：

| 情形 | `classification.kind` | `turns` 状态 | 给用户的提示与动作 |
| --- | --- | --- | --- |
| 默认单次 `inProgress` | `insufficient-evidence` | `unverified` (`known: false`) | **保守提示**：检测到进行中的轮次。单次快照无法区分正常推进、等待审批与已停滞。请先回到原 Codex 聊天确认是否仍有进展或待处理审批；**确认前请勿中断、不要因此退出或重装**。缺失信号会如实列在 `detail` 和 `missingSignals` |
| 正常执行 | `running` | `shared-service-available` (`known: true`) | 仅在有可核验的推进证据时才显示；继续在原聊天查看进展，不要中断 |
| 等待审批 | `awaiting-approval` | `shared-service-available` (`known: true`) | 仅在有可核验悬起审批（`requestId`/`threadId`/`turnId` 关联到当前活跃轮次）时才显示；请回原聊天亲自处理弹窗，不要让诊断代批 |
| 疑似停滞 | `suspected-stall` | `unverified` (`known: false`) | 仅在同时具备跨时段有序无进展证据（`fromAt < toAt`）**且**审批人确认不可达时才显示；仍不报 `identity-mismatch`，先在原聊天核对后再由本人决定是否停止或重认领 |

零活动且覆盖完整落 `shared-service-available`（`idle`）；覆盖不全落 `unverified`（`incomplete-coverage`）；扫描失败落 `unverified`（`scan-error`）。

### 8.4 验收信号（分开看：安装版本 ≠ 实际连接 ≠ 聊天可见）

安装、升级或重开后，请**逐项分开核对**，不要把前一项通过当作后一项也通过：

1. **安装版本与本机绑定可用**：`<root>/install-manifest.json` 的版本与目标一致；`codex plugin list --marketplace superworker-local --json` 显示 `codex-superworker@superworker-local` 为 `installed=true, enabled=true`；`<root>/app/mcp/desktop-binding.json` 与插件缓存副本一致。这**只证明安装与注册就绪，不代表桌面已经打开或连接已建立**。
2. **入口可用**：诊断 `entry` 项为 `shared-service-available`（表示启动器活着且记录了已校验的桌面 PID，**不宣称窗口可见**）。
3. **连接已建立**：诊断 `connection` 项为 `shared-service-available`（真实经 per-client proxy 桥接入，钉死 `codexHome` 并通过 `server/diagnostics` 核对服务 PID）。若 `version` 正常而 `connection` 报错，说明**安装是对的，但本次连接没通过**，无需重装，按第 8.3 节处理。
4. **轮次活动（建议性）**：连接通过后看 `turns` 与 `turnsNote`；`insufficient-evidence` 不是故障，不要盲目中断或重装。
5. **聊天可见**：诊断 `visibility` **永远是 `unverified`**；必须由用户在桌面侧栏亲眼确认，才算通过。
6. **原生工具可用**：诊断 `nativeTools` 按三层判据给出，当前共享形态预期为 `native-tools-limited`。
7. **派单接单 vs 交单结算**：
   - `superworker` 工具授权派发返回回执（`dispatch <cycle>` 带 `authorize: { node }`）仅表示**接单回执**，不代表任务已完成；整线推进（`advance <cycle>`，需先 `cycle grant` 签发整线授权）的波次回执同理——每次调用推进一波，完成与否以执行侧结算为准；
   - `dsh` 与 `antigravity` 路线各自交本机门牌，不使用 `--visible`（详见 [docs/dsh-dispatch.md](docs/dsh-dispatch.md)、[docs/antigravity-dispatch.md](docs/antigravity-dispatch.md)）；
   - `codex` 桌面派发必须分两步：第一步建会话并等待侧栏广播（零模型请求）→ 用户确认侧栏可见 → 第二步加裸旗标 `--visible` 发送唯一一轮；整线推进里的 codex 节点同样只走到第一步（`create-only`），可见确认仍归用户；
   - 任务完成以执行侧结算为准（桌面派发凭 `delivery: { token }` 调用 `handoff` 与 `settle`）；回执不明时保持待核对（查看 `.superworker/meta/desktop-delivery/`、`.superworker/meta/dsh-dispatch-audit.jsonl` 或 `.superworker/meta/antigravity-dispatch-audit.jsonl`、整线推进的 `.superworker/meta/cycle-advance/` 认领与审计，以及 `plan` 的 `last_relay_fault`），**绝不自动重发**；想随时停下一条已授权的线，用 `advance <cycle> --stop` 点名归属调度方撤销授权（桌面接力遇撤销即停机）。

> 在 Codex 中显式调用规划技能时，使用完整命名空间名称 `$codex-superworker:sw-route`（不要用上游 DSH 的裸斜杠 `/sw-route`）。

## 9. 升级、一次性退出后重开、中断恢复与常见情景走读

> **平台边界**：直接 `upgrade` 与 `recover` 适用于三平台；**一次性退出后升级与重开（`--after-exit` / `--reopen-shared` / `--reopen-only`）仅在 Windows 提供**，macOS 与 Linux 会以 `after-exit-unsupported` 明确拒绝。所有升级方式都**不强杀桌面、不提权、不改原入口**。

### 9.1 直接升级（桌面已完全退出时）

1. **先请用户完全退出桌面**（通过托盘/退出菜单彻底退出；运行中 `upgrade` 会报 `launcher-running` 并拒绝）。
2. **执行升级**（先校验新包，再复制到 `staging-*` 并校验全树摘要，写入 `switch-journal.json` 后才切换目录）：

   ```pwsh
   node install/install.mjs upgrade --from "<新版发布件目录>" --root "<安装根>" --json
   ```

   - 如果出现 `app-drift`（用户改过 `<root>/app/` 下的文件）：停下来把列出的文件名交给用户检查；只有在用户明确同意替换这些改动后，才加 `--purge-drift` 重跑（注意 `upgrade` 仅对 `app-drift` 检查 `--purge-drift`，不处理根目录下的陌生文件 `root-foreign`）。
   - 如果升级中发生断电、进程被杀或异常中断：直接运行恢复命令，它会按 `app/`、`staging-*`、`app-backup-*` 的实际组合**完成切换或回滚到上一版**，绝不留下半换装目录：

     ```pwsh
     node install/install.mjs recover --root "<安装根>" --json
     ```

   - 如果 `recover` 返回 `action: "refused"`（无法解释的文件系统状态）或警告存在无 journal 的陌生 `staging-*` / `app-backup-*`：立刻停手，原样交给用户人工检查，不要强删。**注意：`recover` 返回拒绝态（`ok: false, action: "refused"`）时 CLI 进程退出码仍为 `0`**，务必检查 `--json` 输出中的 `ok` 与 `action` 字段，切勿只看退出码 `0` 判断恢复成功。
   - 如果换装完成但插件注册刷新失败，台账会把注册标为 `pending`。修复原 Codex CLI 后，使用同一个新版发布件和原安装参数重新运行 `install`，包括原有的 `--desktop-loopback-proxy` 选择。核对 `registration.state` 为 `registered`，再用 `codex plugin list --marketplace superworker-local --json` 确认插件已启用。重装即使仍为 `pending` 也可能返回退出码 `0`。
3. 升级完成后，重新打开共享入口并按第 8 节重跑诊断（注意：若新版本变更了 `codex-cli` 或 `codex-app-tools` 版本，需按第 2 节重新核验兼容性）。

### 9.2 Windows 一次性退出后升级与可选重开（`--after-exit`）

当你正在共享桌面里工作、希望“等我亲手退出桌面后，自动完成一次升级（可选顺手打开一次共享入口并只读验连接）”时使用。编排器经 `Win32_Process.Create`（`ShowWindow = 0`）脱离受管进程树运行，单次收尾即退出，不留计划任务、自启动项或常驻进程，**禁止**与 `--purge-drift` 同用；所有状态与追踪文件必须放在 `<安装根>` 之外的 `--state-dir`。

1. **零写入预览**（保存已审阅的 JSON 计划）：

   ```pwsh
   node install/install.mjs preview `
     --from "<新版发布件目录>" --root "<安装根>" `
     --entry-shortcut "<原桌面入口>" --entry-exe "<桌面可执行文件>" `
     --codex-home "<codexHome>" --after-exit --reopen-shared --json
   ```

2. **预检（不写文件、不拉起等待器）**：加 `--preflight-only`，并传入正在运行的桌面主进程身份（`--desktop-pid`、`--desktop-start` 为 `StartTime.ToFileTimeUtc()` 十进制字符串、`--desktop-exe`）、`--plan <preview.json>` 与根外 `--state-dir`。
3. **经用户同意后正式启动一次性等待**：去掉 `--preflight-only`（只升级不重开时省略 `--reopen-shared`；已升级完只需重开复核时改用 `--reopen-only`）。可选 `--wait-timeout-ms`（默认 20 分钟）、`--cleanup-timeout-ms`（默认 30 秒）、`--connect-timeout-ms`（默认 120 秒）。
4. **分开看四维结果**（`after-exit-status.json` 的 `outcomes` 字段，事件流默认写入 `after-exit-events.jsonl`，均自动脱敏）：
   - `outcomes.install`：`upgraded` / `already-current` / `skipped` / `failed` / `not-run`
   - `outcomes.registration`：`registered` / `pending` / `skipped` / `failed` / `not-run`
   - `outcomes.reopen`：`opened-once` / `already-running` / `skipped` / `failed` / `not-run`
   - `outcomes.connection`：`shared-service-available` / `check-desktop` / `unverified` / `skipped` / `failed` / `not-run`

### 9.3 常见情景走读（少做一次无用的退出或重装）

| 情景 | 你看到的信号 | 实际发生了什么 | 你该做什么 / 不要做什么 |
| --- | --- | --- | --- |
| **1. 首次安装** | 诊断（默认口径）报 `normal-entry`；`preview --json` 的 `wouldRefuse` 为空 | 尚未安装或尚未打开共享入口；普通入口照常可用 | 核对 `permissions`、`entryValidation`、`codex.codexHome`、`codex.exe` 与配额影响后同意 `install`；再从自建共享入口打开并按第 8.4 节分开核对安装/入口/连接/可见 |
| **2. 从共享入口退出后升级** | `upgrade --after-exit` 终态 `completed`；`outcomes.install=upgraded`、`outcomes.registration=registered`（若加了 `--reopen-shared`，另看 `reopen=opened-once` 与 `connection`） | 等待你退出原桌面主进程后完成一次性换装、注册刷新与绑定校验；未强杀、未改原入口 | 若 `registration=pending`，**不用重装换版本**：修好 CLI 后用同一新包和原参数重跑 `install`；若出现 `switch-journal.json`，先跑 `recover --root "<安装根>" --json` 并看 JSON 的 `ok`/`action` |
| **3. 抢先手动重开普通入口**（或共享入口/CLI 已在场） | 终态 `already-running`；`currentEntry` 指明 `normal-entry`、`shared-entry` 或 `cli-active` | 退出清理期间或切换/重开前检测到已有实例在跑 | **编排器已保留现有窗口、绝未强杀，也未升级或二次打开**。若想继续升级，保存工作后完全退出当前桌面，重新走预览和一次性升级；不要强杀或盲目删锁 |
| **4. 已安装只需重开** | 使用 `--after-exit --reopen-only`：终态 `shared-connected`（`connection=shared-service-available`）或 `check-desktop` | 跳过升级，只复核台账、插件注册与缓存绑定一致后**打开一次**自建共享入口，再做只读诊断 | `shared-connected` 时只需再**亲眼确认侧栏聊天可见**；`check-desktop` 时查看 `--diag-out` 文件，**不要盲目重复双击打开**；普通入口能规划/派 DSH/派 Antigravity，但不能直接接共享桌面派单 |
| **5. 进行中的对话被误判** | `connection` 为 `shared-service-available`，但 `turns` 为 `unverified`、`turnsNote` 给出保守提示，`overall` 仍为 `shared-service-available` | 单次 `inProgress` 快照只能证明有活跃轮次，缺少进展变化、审批状态和审批人在线状态 | **不要把它当成“轮次搁浅”或 `identity-mismatch`，也不要盲目退出、重装或中断**。先回原 Codex 聊天看是否仍在更新或正等你点审批弹窗；确认卡住后再由本人停止 |
| **6. 真正连接身份异常** | `overall` 或 `connection` 报 `identity-mismatch`（`codexHome` 或服务 PID 与记录不符），或 `version-drift` / `stale-launch` | 启动记录、服务进程与当前连接不是同一份（或旧启动已结束/版本已变）；这与“插件装没装好”是两件事 | **不得在该连接上派发**。先保存手头工作，完全退出并**重开共享入口**建立新启动（无需急着卸载重装）；重开后重跑诊断确认 `connection` 转回 `shared-service-available`。若 `version-drift` 且离开 `0.180.0-alpha.5.1` 实测带，需重新核验兼容性 |

> 其余 `--after-exit` 终态：`expired` 表示在 `--wait-timeout-ms` 内原桌面未退出（未做任何改动）；`stopped` 覆盖重复触发锁已存在（不覆写不删锁）、桌面身份变化、预览后文件/计划变化、原桌面未在清理窗内退出、陈旧锁/指针、注册 `pending` 与换装中断（按 `recovery` 提示处理）。完整状态表见 [docs/install.md](docs/install.md)。

## 10. 卸载与恢复日常使用

1. **先请用户完全退出桌面**（运行中 `uninstall` 会报 `launcher-running` 并拒绝；陈旧指针会在卸载时随 `state/` 一并清理并如实提示）。
2. **执行卸载**：

   ```pwsh
   node install/install.mjs uninstall --root "<安装根>" --json
   ```

   卸载只移除本安装台账能证明归属的内容：
   - 如果 `<root>/app/` 出现用户改动或 `<root>` 下有陌生文件，会指名拒绝；需用户明确同意后才可带 `--purge-drift`。
   - 如果本安装自建的桌面入口被用户修改过，会被**保留并指名**，不会静默删除。
   - 任务栏固定快捷方式或用户自建的桌面副本（`remainingReferences`）只按位置分类上报，**永不自动删除**；需由用户按需要自行取消固定或删除。
   - Codex 侧会移除插件 `codex-superworker@superworker-local`；市场 `superworker-local` 仅在**本安装自建**（台账 `marketplaceOwned === true`）时一并移除，预先存在的市场保持原状。
   - 如果插件或市场移除无法确认（`registration-left`），**产品根会保留不删**以防产生悬挂注册。请先从报错文本（`--json` 的 `error` 字段；CLI 无独立 `manualCommand` 顶层键）给出的手动移除命令中执行，移除插件（及市场）后再重跑 `uninstall`。
3. **恢复原入口核对**：卸载完成后，请用户用原来的日常桌面入口打开 Codex，确认：
   - 原入口快捷方式/应用包本身未被改动；
   - `codex plugin list --marketplace superworker-local --json` 中不再有 `codex-superworker@superworker-local`；
   - 日常规划、DSH、Antigravity 和桌面原生工具照常工作。

## 11. 维护者与排查延伸文档

- 面向用户的产品总览与一句话委托模板：[README.md](README.md)
- Agent 入口路标：[AGENTS.md](AGENTS.md)
- 工程组件文档：[docs/install.md](docs/install.md)、[docs/desktop-launcher.md](docs/desktop-launcher.md)、[docs/diagnostics.md](docs/diagnostics.md)、[diagnostics/README.md](diagnostics/README.md)、[docs/desktop-session.md](docs/desktop-session.md)、[docs/dsh-dispatch.md](docs/dsh-dispatch.md)、[docs/antigravity-dispatch.md](docs/antigravity-dispatch.md)、[docs/host-differences.md](docs/host-differences.md)
- 注意：设计稿（`design/windows-launcher.md`）、兼容性探针（`experiments/native-compat/`）、打包与测试脚本（`scripts/`、`tests/`、`package.json`）仅在源码检出中提供，不随发布件分发；无开发上下文的安装过程不依赖它们。
