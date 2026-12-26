# 桌面共享启动器（launcher/，方案 A）

用户只认一个入口：启动器让桌面和 SuperWorker 接入**本次启动**的同一个 App Server。设计依据 [windows-launcher.md](../design/windows-launcher.md)；实证部分沿用 `experiments/desktop-session/` 的私有连接桥与作业对象管理（已复制进本目录改造，不改参照物）。

## 组成

| 文件 | 职责 |
| --- | --- |
| `desktop-launcher.mjs` | 启动器本体：入口校验 → 单实例锁 → 私有目录 → 桌面端点 → 原启动链（本次 WS URL 和已核对的配置目录）→ 对端校验（PID+可执行文件）→ 启动本次服务 → 真实连接确认服务身份（initialize 钉死 codexHome + server/diagnostics 比对 PID）→ 开放桥接；桌面主进程**真正退出**（进程句柄通知）才回收本次专属服务、桥、目录与锁。CLI 入口同文件（`--config`） |
| `relay.mjs` | 桌面生命周期自动接力（⑥）：订阅启动器状态迁移与工作区权威记录变化，`preview → advance` 一波授权推进；停手语义见下文「桌面生命周期自动接力」。经 `config.relay` 选择加入，缺省时启动器行为与原先完全一致 |
| `lock.mjs` | 单实例锁：O_EXCL 原子创建 + PID 存活判定；陈旧锁（持有者已死）原子接管；外来文件**不删不改**直接拒绝 |
| `plugin-link.mjs` | 插件连接层：读受保护的本次启动记录 → 状态门（open 才可派单）→ 经既有 `mcp/desktop/transport+session` 加入共享服务 → `verifySameLaunch`（记录的 exe/版本/服务 PID 三重绑定）；正式入口在认领前验证本次服务，建档与首轮发送前再核对桌面连接。重连或重开后拒绝旧确认 |
| `platforms/common.mjs` | 跨平台件：本次标识、启动链/服务子进程环境剥离（SW_/CODEX_/OPENAI_/PLUGIN_/CHATGPT_/ELECTRON_/NODE_OPTIONS）+ 显式 CODEX_HOME、端点路径守卫、CLI 解析、启动记录 schema |
| `platforms/win32.mjs` + `win32/DesktopLink.cs` | Windows 参考实现：私有目录 icacls 锁定当前用户（实测：CLI 拒绝非独占 ACL 的 CODEX_HOME/套接字路径）；命名管道（客户端 PID+可执行文件校验、首次对端锁定本次、仅原 PID 可重连）转私有 AF_UNIX；kill-on-close 作业对象托管服务（启动器/helper 硬死也回收）；进程句柄等待桌面退出 |
| `platforms/darwin.mjs` / `linux.mjs` / `posix.mjs` | macOS/Linux 可测部分：应用包/.desktop 定位与 Exec 解析、自定义启动链入口（与 Windows 适配器同形，两形态同权；自定义链须给桌面可执行文件路径供对端校验）、直连私有 Unix 套接字端点、直接子进程的启动与退出通知。**未交付**：作业对象等价物（启动器被硬杀可能留下服务，优雅退出必回收）、原生桌面实机验收 |

## 生命周期语义（与设计表一致）

- 托盘、关窗留托盘、连接暂断、派发端退出都**不**结束服务；只有桌面主进程退出通知触发回收。
- 桥或服务先异常退出 → `faulted`：停止新派单、不自动重启、提示重开桌面；记录目录保留供诊断，桌面退出或操作者关停时再回收。
- 桌面短暂掉线 → `desktop-lost`：暂停新派单，仅允许原连接进程重连，校验 PID 和创建时间后恢复 `open`。
- 重复启动 → 拒绝（报持有者 PID），不创建第二个服务；桌面退出回收完成前的新启动同样拒绝。
- Codex 从插件缓存读取安装时生成的绑定。缺失绑定、入口未开启、记录与安装身份不符或服务未通过握手时，禁止本机派单。普通入口仍可规划或派给 DSH。
- 原启动链与共享服务共用安装时选定的配置目录。若 Windows 原脚本给桌面单独设置本地 HTTP 代理，使用 [安装指南](../INSTALL.md) 的 `--desktop-loopback-proxy`。Windows 上 Electron 的 Node 工具子进程可以持有管道连接。启动器只沿它的直接父子关系核验同用户、同会话、同一可执行文件的本次桌面主进程。代理设置和退出监控都以主进程为准。若管道由主进程直接连接，两者身份一致。无法证明身份时拒绝启动服务。
- 连接参数只在本次进程树（启动链子进程的 `CODEX_APP_SERVER_WS_URL`）和用户私有启动记录里；不写全局环境、不扫描默认套接字、不开 TCP 端口。

## 桌面生命周期自动接力（launcher/relay.mjs，节点⑥）

启动器进程是接力的整个生命周期：随桌面启动而存在，桌面真正退出随本次回收一起停止——不新增常驻守护进程、第二条派单路线或跨平台改投；手动派单能力不变。授权推进只走 [cycle-advance 单一契约](cycle-advance-contract.md)。

### 触发与推进

- 触发只有两类，绝不定时轮询：启动器生命周期迁移（`open` / `desktop-lost` / `faulted` / `draining` / `closed`）和工作区权威记录（`<workspaceRoot>/.superworker/`，引擎 `state.json` / `ideas.json` 的原子重写落点）的文件变化通知。
- 每次触发先 `previewCycleAdvance` 重读权威计划，`canAdvance` 才 `advanceCycle`。同窗口内的重复、合并与乱序通知合并为一次尝试（默认 250ms 去抖，`relay.settleMs` 可调）；副作用只取决于权威状态，不取决于通知本身——回执、超时、文件出现或聊天消失都不能代替结算。
- 接力只持有一个固定 `dispatcherId`（默认 `desktop-launcher-relay`，`relay.dispatcherId` 可覆盖）。授权绑定别的调度方时按 `dispatcher-mismatch` 停在明确的人工交接点，绝不靠触发双重调度宣称自动化。
- dsh / antigravity 路由走各自既有 executor（`mcp/relay-executor.mjs` 按 host 词分发）；codex 桌面节点经**本次启动自己的**共享服务连接（`create-only`，见契约第 5 节），不读全局绑定，不发首轮。
- `status` 与日志只含 id、code、计数：无令牌、无代理值、无提示正文（提示正文在 cycle-advance 内只落 `promptSha256`）。

### 停手语义

| 结果 | 行为 |
| --- | --- |
| `pending-check`、`awaiting-visible`、授权撤销/过期/损坏/篡改、`checkpoint-stop` / `shelved-stop`、`dispatcher-mismatch`、整线完成、watcher 失败 | **锁存停机**：关闭监听、保留真实状态；只有人工恢复（重开桌面）重新武装 |
| `paused`、`cycle-busy`、引擎门禁阻断（`engine-blocked` / `unauthorized-node` / 预算等）、`idle`、未出门的 `refused` | **待命**：继续监听、不派发；下一次权威状态变化如实重查 |

- 桌面短暂掉线 → `desktop-lost` → 暂停新派单；同一次连接核验通过（复用启动器原有的仅原 PID + 启动时间重连校验）恢复 `open` 后才恢复推进。
- 桌面退出 / 启动异常 → `stop`：监听立即关闭，无服务或监听遗留；已在途的推进不强停，其结果按可证明的事实记录（`relay.status.lastAction` 与日志）。
- 接力从不清锁、清认领，不重试待核对记录，不自动重发。

### 配置（CLI config.json 的可选 `relay` 块）

```json
{
  "relay": {
    "workspaceRoot": "C:\\path\\to\\pipeline-workspace",
    "cycle": "<cycle id>",
    "dispatcherId": "desktop-launcher-relay",
    "settleMs": 250
  }
}
```

`workspaceRoot` 必须绝对路径；未知键直接拒绝（启动器不猜接力意图）。接力无法绑定时（如服务身份未确认）启动器照常打开本次桌面，只在日志记 `[relay] disabled: …`。

### 恢复后核对与重新授权（实测方法）

1. **读接力结论**：启动器日志中的 `[relay]` 行（锁存原因带 code），或进程内 `relay.status`（`stoppedReason` / `lastAction` / `attempts` / `dispatches`）。
2. **对照权威记录**：`<workspaceRoot>/.superworker/meta/cycle-advance/audit.jsonl`（派发事件与 `promptSha256`）、`claims/<cycle>/*.json`（在途 / 待核对认领）与引擎 relay-faults；对已外派的在途任务只认这些可证明事实，不强停。
3. **重新授权**：人工核对完成后，按契约由归属调度方撤销旧授权 → `supersedeRevoked: true` 签发新授权 → 完全退出桌面重开，观察 `[relay] watching the ledger …` 与后续 preview 结论。撤销与签发可经规划入口的工具门完成：`advance <cycle> --stop`（`grant` 载荷点名 `desktop-launcher-relay`）撤销旧授权，`cycle grant <cycle>`（`grant` 载荷同调度方、`supersedeRevoked: true`）签发新授权；只读核对也可用 `advance <cycle> --preview`（它以入口自己的调度方 `codex-planning-entry` 读回，对接力授权会如实报告 `dispatcher-mismatch` 与待核对项），审计文件与认领记录仍是核对线索。

## 平台实测覆盖（勿以单测宣称原生 GUI 可用）

- **Windows（本机实测）**：私有目录 ACL（CLI 接受 / 无 ACL 拒绝）、Node 无法直连 AF_UNIX（桥必须编译 helper）、helper 中继端到端 101 升级（88 字节路径 OK、91 字节 .NET 连接抛错 → 守卫上限 88）、作业对象随 helper 死亡回收服务、进程句柄退出通知、真实 App Server 身份确认与派发全链路。**待实机**：真实快捷方式链、Electron 单实例、托盘、开始菜单/任务栏。
- **macOS / Linux** 目前只有入口解析、参数和套接字形状的单元测试。直连适配器没有发出启动器等待的桌面对端事件，无法完成冷启动。进程回收和原生桌面验收也仍待完成。

## 测试与复跑

```sh
# 快档（进程内假平台/假身份连接，~3.5s）
node --test --test-force-exit tests/desktop/launcher.test.mjs
# 接力快档（全替身，~1s）
node --test --test-force-exit tests/desktop/relay.test.mjs
# 全档（真实 App Server + 编译桥 + 桌面替身 + 独立对照服务，~9s）
node --test --test-force-exit tests/desktop/launcher-lab.test.mjs
```

Windows 另跑 `node --test --test-force-exit tests/desktop/installed-launcher-lab.test.mjs`。该用例从独立包安装，真实 App Server 自行加载安装缓存中的 MCP，覆盖旧确认失效、单次发送、交单结算和卸载。桌面和模型仍为替身。

全档覆盖：冷启动、服务身份三方一致、插件层两客户端绑定、单次派发（模拟模型回复、恰好一次请求）、重复点击拒绝且单服务、托盘掉线→暂停→原 PID 重连→恢复、真正退出→回收（目录/指针/锁消失）、异常退出→faulted 不重启、helper 被杀→作业对象回收服务、重开→新服务新 epoch 且旧确认作废、独立对照服务全程不受影响。替身确认是**模拟**可见门（同服务创建+命名事件），真实侧栏确认仍是实机验收项。

运行要求：`SW_CODEX_EXE` 或 `%LOCALAPPDATA%\OpenAI\Codex\bin` 下有 CLI；启动器状态根默认 `%LOCALAPPDATA%\superworker-desktop`（可用 `--state-root` 覆盖），需在系统临时目录与仓库之外、路径 ≤88 字节（守卫会拒绝并说明）。
