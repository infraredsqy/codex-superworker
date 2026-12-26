# 桌面共享启动器（launcher/，方案 A）

从共享入口打开桌面后，SuperWorker 和 Codex 使用本次启动的同一 App Server。安装、升级与恢复见[安装指南](../INSTALL.md)。

## 组成

| 文件 | 职责 |
| --- | --- |
| `desktop-launcher.mjs` | 启动器本体：入口校验 → 单实例锁 → 私有目录 → 桌面端点 → 原启动链（本次 WS URL 和已核对的配置目录）→ 对端校验（PID+可执行文件）→ 启动本次服务 → 真实连接确认服务身份（initialize 钉死 codexHome + server/diagnostics 比对 PID）→ 开放桥接；桌面主进程**真正退出**（进程句柄通知）才回收本次专属服务、桥、目录与锁。CLI 入口同文件（`--config`） |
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
- 连接参数只在本次进程树（启动链子进程的 `CODEX_APP_SERVER_WS_URL`）和用户私有启动记录里；不写全局环境、不扫描默认套接字。App Server 仍走私有套接字。

## 接收同机任务

服务就绪后，启动器在用户私有目录发布仅限回环访问的 Codex 门牌。退出时只清理自己发布的那一份。接收和桌面共用生命周期，无需额外进程或逐条登记管线。

其他宿主可以查询模型，把已由 Core 认领的节点交给当前桌面。入站会复核工作区、管线、认领和选型，只能创建待确认的聊天。发送第一轮和运行期审批分别由用户决定。桌面不监视其他宿主的结算。详见[接力约定](cycle-advance-contract.md)。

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

Windows 另跑 `node --test --test-force-exit tests/desktop/installed-launcher-lab.test.mjs`。该用例从独立包安装，真实 App Server 自行加载安装缓存中的 MCP，覆盖旧确认失效、单次发送、交单结算和卸载。桌面和模型仍为替身。

全档覆盖：冷启动、服务身份三方一致、插件层两客户端绑定、单次派发（模拟模型回复、恰好一次请求）、重复点击拒绝且单服务、托盘掉线→暂停→原 PID 重连→恢复、真正退出→回收（目录/指针/锁消失）、异常退出→faulted 不重启、helper 被杀→作业对象回收服务、重开→新服务新 epoch 且旧确认作废、独立对照服务全程不受影响。替身确认是**模拟**可见门（同服务创建+命名事件），真实侧栏确认仍是实机验收项。

运行要求：`SW_CODEX_EXE` 或 `%LOCALAPPDATA%\OpenAI\Codex\bin` 下有 CLI；启动器状态根默认 `%LOCALAPPDATA%\superworker-desktop`（可用 `--state-root` 覆盖），需在系统临时目录与仓库之外、路径 ≤88 字节（守卫会拒绝并说明）。
