# 桌面共享启动器（launcher/，方案 A）

用户只认一个入口：启动器让桌面和 SuperWorker 接入**本次启动**的同一个 App Server。设计依据 [windows-launcher.md](../design/windows-launcher.md)；实证部分沿用 `experiments/desktop-session/` 的私有连接桥与作业对象管理（已复制进本目录改造，不改参照物）。

## 组成

| 文件 | 职责 |
| --- | --- |
| `desktop-launcher.mjs` | 启动器本体：入口校验 → 单实例锁 → 私有目录 → 桌面端点 → 原启动链（只带本次 WS URL）→ 对端校验（PID+可执行文件）→ 启动本次服务 → 真实连接确认服务身份（initialize 钉死 codexHome + server/diagnostics 比对 PID）→ 开放桥接；桌面主进程**真正退出**（进程句柄通知）才回收本次专属服务、桥、目录与锁。CLI 入口同文件（`--config`） |
| `lock.mjs` | 单实例锁：O_EXCL 原子创建 + PID 存活判定；陈旧锁（持有者已死）原子接管；外来文件**不删不改**直接拒绝 |
| `plugin-link.mjs` | 插件连接层：读受保护的本次启动记录 → 状态门（open 才可派单）→ 经既有 `mcp/desktop/transport+session` 加入共享服务 → `verifySameLaunch`（记录的 exe/版本/服务 PID 三重绑定）；`readLaunchEpoch` 供「建档 vs 发送」对比，桌面重开后旧确认作废。只复用既有节点操作，不新增 |
| `platforms/common.mjs` | 跨平台件：本次标识、启动链/服务子进程环境剥离（SW_/CODEX_/OPENAI_/PLUGIN_/CHATGPT_/ELECTRON_/NODE_OPTIONS）+ 显式 CODEX_HOME、端点路径守卫、CLI 解析、启动记录 schema |
| `platforms/win32.mjs` + `win32/DesktopLink.cs` | Windows 参考实现：私有目录 icacls 锁定当前用户（实测：CLI 拒绝非独占 ACL 的 CODEX_HOME/套接字路径）；命名管道（客户端 PID+可执行文件校验、首次对端锁定本次、仅原 PID 可重连）转私有 AF_UNIX；kill-on-close 作业对象托管服务（启动器/helper 硬死也回收）；进程句柄等待桌面退出 |
| `platforms/darwin.mjs` / `linux.mjs` / `posix.mjs` | macOS/Linux 可测部分：应用包/.desktop 定位与 Exec 解析、自定义启动链入口（与 Windows 适配器同形，两形态同权；自定义链须给桌面可执行文件路径供对端校验）、直连私有 Unix 套接字端点、直接子进程的启动与退出通知。**未交付**：作业对象等价物（启动器被硬杀可能留下服务，优雅退出必回收）、原生桌面实机验收 |

## 生命周期语义（与设计表一致）

- 托盘、关窗留托盘、连接暂断、派发端退出都**不**结束服务；只有桌面主进程退出通知触发回收。
- 桥或服务先异常退出 → `faulted`：停止新派单、不自动重启、提示重开桌面；记录目录保留供诊断，桌面退出或操作者关停时再回收。
- 桌面短暂掉线 → `desktop-lost`：暂停新派单，仅允许**同一 PID** 的原桌面重连，恢复后回 `open`。
- 重复启动 → 拒绝（报持有者 PID），不创建第二个服务；桌面退出回收完成前的新启动同样拒绝。
- 连接参数只在本次进程树（启动链子进程的 `CODEX_APP_SERVER_WS_URL`）和用户私有启动记录里；不写全局环境、不扫描默认套接字、不开 TCP 端口。

## 平台实测覆盖（勿以单测宣称原生 GUI 可用）

- **Windows（本机实测）**：私有目录 ACL（CLI 接受 / 无 ACL 拒绝）、Node 无法直连 AF_UNIX（桥必须编译 helper）、helper 中继端到端 101 升级（88 字节路径 OK、91 字节 .NET 连接抛错 → 守卫上限 88）、作业对象随 helper 死亡回收服务、进程句柄退出通知、真实 App Server 身份确认与派发全链路。**待实机**：真实快捷方式链、Electron 单实例、托盘、开始菜单/任务栏。
- **macOS / Linux**：定位/启动参数/端点形状/环境剥离已单测；直连套接字与子进程退出通知逻辑就绪；**原生桌面未验收，作业对象等价物未交付**。

## 测试与复跑

```sh
# 快档（进程内假平台/假身份连接，~3.5s）
node --test --test-force-exit tests/desktop/launcher.test.mjs
# 全档（真实 App Server + 编译桥 + 桌面替身 + 独立对照服务，~9s）
node --test --test-force-exit tests/desktop/launcher-lab.test.mjs
```

全档覆盖：冷启动、服务身份三方一致、插件层两客户端绑定、单次派发（模拟模型回复、恰好一次请求）、重复点击拒绝且单服务、托盘掉线→暂停→原 PID 重连→恢复、真正退出→回收（目录/指针/锁消失）、异常退出→faulted 不重启、helper 被杀→作业对象回收服务、重开→新服务新 epoch 且旧确认作废、独立对照服务全程不受影响。替身确认是**模拟**可见门（同服务创建+命名事件），真实侧栏确认仍是实机验收项。

运行要求：`SW_CODEX_EXE` 或 `%LOCALAPPDATA%\OpenAI\Codex\bin` 下有 CLI；启动器状态根默认 `%LOCALAPPDATA%\superworker-desktop`（可用 `--state-root` 覆盖），需在系统临时目录与仓库之外、路径 ≤88 字节（守卫会拒绝并说明）。
