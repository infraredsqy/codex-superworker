# AGENTS.md — SuperWorker 安装与恢复入口路标

**开发与评审先读[三宿主设计原则](docs/host-principles.md)**。改派发、重试、权限或面板时，先区分共享规则和宿主自身的职责。

本文件是面向安装、诊断、升级与卸载 Agent 的简短入口。**唯一的详细安装与恢复指南是根目录的 [INSTALL.md](INSTALL.md)**。

## 给安装 Agent 的最短路径

若当前目录含 `scripts/pack.mjs`，你拿到的是源码。先在此用 Node.js 26+ 运行 `npm run pack`，进入 `dist/codex-superworker`，再执行以下步骤。不要将源码根传给 `--from`。已拿到独立发布件时直接开始。

1. 先完整阅读 [INSTALL.md](INSTALL.md) 和 [README.md](README.md)。只凭发布件目录与这两份文档即可完成安装、诊断、升级、恢复与卸载，不要依赖开发机路径、源码检出或上游仓库。
2. 从**发布件根目录**运行以下命令（不要改写原桌面入口，也不要跳过预览）：
   - 无安装样例冒烟：`node diagnostics/diagnose.mjs --sample win32`
   - 用 `node install/install.mjs preview --from . --entry-shortcut <原入口路径> --entry-exe <桌面可执行文件>` 做零写入预览。核对 `codex.codexHome` 和 `codex.exe`，自定义目录可用 `--codex-home` 指定；Windows 需走一次性退出后升级/重开时，另加 `--after-exit`（可选 `--reopen-shared` 或 `--reopen-only`）先预览，见 [INSTALL.md](INSTALL.md) 第 9 节。
   - Windows 脚本若单独向桌面传递本地 HTTP 代理，预览和安装均需加 `--desktop-loopback-proxy`。无法确认代理形态时先停下，见 [INSTALL.md](INSTALL.md) 第 4.3 节。
   - 把 `preview` 返回的变更路径、权限影响、现有入口引用、配额影响与全部阻断原因原样告知用户，**等用户明确同意后再执行 `install` 或 `upgrade`**。
3. 安装或重开后，用 `node diagnostics/diagnose.mjs --state-root <安装根>/state --json <日志路径>` 做只读诊断，再按 [INSTALL.md](INSTALL.md) 第 8 节和常见场景速查（第 9 节）核对——**安装版本/插件注册、实际连接、聊天可见、原生工具四件事分开判断**。

## 硬性边界（任何情况下不得越过）

- **不修改原入口**：原桌面快捷方式 / `.app` / `.desktop` 只读校验，安装器只创建本安装自建的一个共享入口。
- **保留用户的网络设置**：安装、升级和重开都沿用原启动链及其网络检查。不要改动、关闭或绕过用户的 VPN、代理或其他网络设置。
- **不静默提权**：全部用户级安装，无需管理员权限；不要写全局环境变量或改写用户 `config.toml` 的其他内容。
- **不强杀日常桌面**：运行中启动器会拒绝升级或卸载；必须由用户完全退出桌面后再继续。
- **由宿主处理执行审批**。派发给 Codex 的节点会在共享桌面创建聊天并发送首轮。工作期间若出现执行审批弹窗，由用户本人决定。回执不明时记录正常 `relay-fault`，不自动重发或轮询。
- 遇到 `--purge-drift`、原入口变化、真实身份冲突（`identity-mismatch`）、`version-drift`、切换中断（`switch-journal.json`）、未知状态、未实测平台或非 Windows 上请求 `--after-exit`，必须停下请用户介入。
- **只读诊断绝不认领或中断轮次**：诊断工具不会启动日常服务、不会创建会话、不会 `thread/resume` 或 `turn/interrupt`。单次 `inProgress` 快照只能说明有进行中的轮次，不是故障或搁浅证据；按保守提示先请用户回原聊天确认，**不要因此建议退出、重装或中断**。
- **三宿主对等**：`superworker` 工具直接透传 `superworker-core` 的全部词（无命令白名单、无 `authorize`/`delivery` 私有参数、无 `settle` 隐式接力）。管线推进与接力语义与 DSH、Antigravity 一致，见[接力约定](docs/cycle-advance-contract.md)。

## 文件与文档索引

| 路径 | 用途 |
| --- | --- |
| [README.md](README.md) | 面向用户的产品介绍、入口与退出影响、一句话委托模板与工具说明 |
| [INSTALL.md](INSTALL.md) | **唯一详细指南**：预检、权限、安装、启动与诊断、常见情景走读、平台矩阵、升级/退出后重开/回滚与卸载 |
| `install/install.mjs` | 用户级安装器 CLI（`preview` / `install` / `upgrade` / `uninstall` / `recover`，以及 Windows 可选 `--after-exit` / `--reopen-shared` / `--reopen-only`） |
| `install/after-exit.mjs` | Windows 一次性退出后升级与可选共享入口重开编排器（由 `install.mjs` 调用） |
| `launcher/desktop-launcher.mjs` | 随桌面启停的共享启动器 CLI |
| `diagnostics/diagnose.mjs` | 只读环境诊断 CLI（九态词汇表、活跃轮次保守提示、样例冒烟、JSON 输出） |
| [docs/install.md](docs/install.md) | 安装器工程组件说明（含 `--after-exit` 状态与四维结果） |
| [docs/desktop-launcher.md](docs/desktop-launcher.md) | 共享启动器工程说明与生命周期语义 |
| [docs/diagnostics.md](docs/diagnostics.md) | 环境诊断工程说明、保守提示口径与只读红线 |
| [diagnostics/README.md](diagnostics/README.md) | 诊断命令参数、九态明细与复跑命令 |
| [docs/desktop-session.md](docs/desktop-session.md) | 桌面共享会话与自动首轮交付说明 |
| [docs/dsh-dispatch.md](docs/dsh-dispatch.md) | DSH 本机派单适配器说明 |
| [docs/antigravity-dispatch.md](docs/antigravity-dispatch.md) | Antigravity 本机派单通道说明 |
| [docs/host-differences.md](docs/host-differences.md) | 技能与上游 DSH 版本的宿主差异说明 |

> 同步、校验、打包与测试脚本（`scripts/`、`tests/`、`package.json`）以及设计/实验材料（`design/`、`experiments/`）仅在源码检出中提供，不属于发布件运行入口。
