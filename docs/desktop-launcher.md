# 桌面共享启动器（launcher/）

从共享入口打开桌面后，SuperWorker 和 Codex 使用本次启动的同一 App Server。安装、升级与恢复见[安装指南](../INSTALL.md)。

## 桌面原生工具的边界

在实测的 Windows 桌面 26.1218.6710.0 和 CLI 0.180.0-alpha.5.1 中，普通入口由桌面启动 stdio 子服务并提供原生工具绑定。共享入口由启动器创建可供多个客户端连接的服务，桌面作为客户端接入。该路径没有获得同一套绑定。插件没有改写用户的原生工具开关。

共享聊天中实测 `codex_app` 为 `disabled`，影响助手跨聊天读取等桌面操作。普通入口实测能读回已完成的聊天。SuperWorker 派单直接调用共享服务的 `thread/start` 和 `turn/start`，不依赖这组工具。另一个服务 `codex_apps` 的状态需要单独判断。查询方法和证据范围见[诊断说明](diagnostics.md)。

## 组成

| 文件 | 职责 |
| --- | --- |
| `desktop-launcher.mjs` | 启动器本体：入口校验 → 单实例锁 → 私有目录 → 桌面端点 → 原启动链（本次 WS URL 和已核对的配置目录）→ 对端校验（PID+可执行文件）→ 启动本次服务 → 真实连接确认服务身份（initialize 钉死 codexHome + server/diagnostics 比对 PID）→ 开放桥接；桌面主进程**真正退出**（进程句柄通知）才回收本次专属服务、桥、目录与锁。CLI 入口同文件（`--config`） |
| `lock.mjs` | 单实例锁：O_EXCL 原子创建 + PID 存活判定；陈旧锁（持有者已死）原子接管；外来文件**不删不改**直接拒绝 |
| `plugin-link.mjs` | 插件连接层核验本次启动记录、桌面连接和共享服务身份，交付期间持续使用该启动身份 |
| `platforms/common.mjs` | 跨平台件：本次标识、启动链/服务子进程环境剥离（SW_/CODEX_/OPENAI_/PLUGIN_/CHATGPT_/ELECTRON_/NODE_OPTIONS）+ 显式 CODEX_HOME、端点路径守卫、CLI 解析、启动记录 schema |
| `platforms/win32.mjs` + `win32/DesktopLink.cs` | Windows 参考实现：私有目录 icacls 锁定当前用户（实测：CLI 拒绝非独占 ACL 的 CODEX_HOME/套接字路径）；命名管道（客户端 PID+可执行文件校验、首次对端锁定本次、仅原 PID 可重连）转私有 AF_UNIX；kill-on-close 作业对象托管服务（启动器/helper 硬死也回收）；进程句柄等待桌面退出 |
| `platforms/darwin.mjs` / `linux.mjs` / `posix.mjs` | macOS/Linux 可测部分：应用包/.desktop 定位与 Exec 解析、自定义启动链入口（与 Windows 适配器同形，两形态同权；自定义链须给桌面可执行文件路径供对端校验）、直连私有 Unix 套接字端点、直接子进程的启动与退出通知。**未交付**：作业对象等价物（启动器被硬杀可能留下服务，优雅退出必回收）、原生桌面实机验收 |

## 生命周期语义（与设计表一致）

- 托盘、关窗留托盘、连接暂断、派发端退出都**不**结束服务；只有桌面主进程退出通知触发回收。
- 桥或服务先异常退出 → `faulted`：停止新派单、不自动重启、提示重开桌面；记录目录保留供诊断，桌面退出或操作者关停时再回收。
- 桌面短暂掉线 → `desktop-lost`：暂停新派单，仅允许原连接进程重连，校验 PID 和创建时间后恢复 `open`。
- 重复启动 → 拒绝（报持有者 PID），不创建第二个服务；桌面退出回收完成前的新启动同样拒绝。
- Codex 从插件缓存读取安装时生成的绑定。缺失绑定、入口未开启、记录与安装身份不符或服务未通过握手时，禁止本机派单。普通入口仍可规划任务并向 DSH 和 Antigravity 派单。
- 原启动链与共享服务共用安装时选定的配置目录。若 Windows 原脚本给桌面单独设置本地 HTTP 代理，使用 [安装指南](../INSTALL.md) 的 `--desktop-loopback-proxy`。Windows 上 Electron 的 Node 工具子进程可以持有管道连接。启动器只沿它的直接父子关系核验同用户、同会话、同一可执行文件的本次桌面主进程。代理设置和退出监控都以主进程为准。若管道由主进程直接连接，两者身份一致。无法证明身份时拒绝启动服务。
- 连接参数只在本次进程树（启动链子进程的 `CODEX_APP_SERVER_WS_URL`）和用户私有启动记录里；不写全局环境、不扫描默认套接字。App Server 仍走私有套接字。

## 接收同机任务

服务就绪后，启动器在用户私有目录发布仅限回环访问的 Codex 门牌。退出时只清理自己发布的那一份。接收和桌面共用生命周期，无需额外进程或逐条登记管线。

其他宿主可以查询模型，把已由 Core 认领的节点交给当前桌面。入站（`launcher/inbound-door.mjs`）仅校验回环地址、Bearer 令牌与门牌的 `requireExplicitModel` 配置（默认 `true`，可用 `SW_CODEX_REQUIRE_EXPLICIT_MODEL` 调整），复用 `createDesktopExecutor` 创建聊天并发送首轮，然后尽力通过 Core 写入 `sessions.note`。用户按宿主的审批策略处理执行中的审批。结算和接力由当前节点的执行宿主按上游 `sw-conduct` 完成。详见[接力约定](cycle-advance-contract.md)。

## 平台实测覆盖（勿以单测宣称原生 GUI 可用）

- **Windows（本机实测）**：私有目录 ACL（CLI 接受 / 无 ACL 拒绝）、Node 无法直连 AF_UNIX（桥必须编译 helper）、helper 中继端到端 101 升级（88 字节路径 OK、91 字节 .NET 连接抛错 → 守卫上限 88）、作业对象随 helper 死亡回收服务、进程句柄退出通知、真实 App Server 身份确认与派发全链路。**待实机**：真实快捷方式链、Electron 单实例、托盘、开始菜单/任务栏。
- **macOS / Linux** 目前只有入口解析、参数和套接字形状的单元测试。直连适配器没有发出启动器等待的桌面对端事件，无法完成冷启动。进程回收和原生桌面验收也仍待完成。

## 测试与复跑

```sh
# 快档（进程内假平台/假身份连接，~3.5s）
node --test --test-force-exit tests/desktop/launcher.test.mjs
# 全档（真实 App Server + 编译桥 + 桌面替身 + 独立对照服务，~9s）
node --test --test-force-exit tests/desktop/launcher-lab.test.mjs
```

Windows 另跑 `node --test --test-force-exit tests/desktop/installed-launcher-lab.test.mjs`。该用例从独立包安装，真实 App Server 自行加载安装缓存中的 MCP，覆盖交付、结算和卸载。桌面和模型仍为替身。

全档覆盖冷启动、身份绑定、单次派发、断连重连、退出回收和独立服务隔离。桌面替身可核对同服务的创建和命名事件。真实桌面上的项目归组与接力见 [EXP3 实机接力](desktop-session.md#exp3-实机接力)。

运行要求：`SW_CODEX_EXE` 或 `%LOCALAPPDATA%\OpenAI\Codex\bin` 下有 CLI；启动器状态根默认 `%LOCALAPPDATA%\superworker-desktop`（可用 `--state-root` 覆盖），需在系统临时目录与仓库之外、路径 ≤88 字节（守卫会拒绝并说明）。
