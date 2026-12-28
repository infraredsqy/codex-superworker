# Codex SuperWorker · 超级工坊

把一个长任务拆给多个 Codex 聊天，按依赖自动接力。你可以在一张地图上看进度，长按节点回到对应的聊天，也可以在中途调整后面的任务。

**Windows 桌面预览版** · [安装与恢复](INSTALL.md) · [面板说明](docs/panel.md) · [MIT](LICENSE)

![超级工坊地图。DSH 生成样本，Antigravity 追加标记，Codex 核验并输出回执。三个节点均已交付。](docs/assets/panel-map.png)

*图中是一次三平台接力的已完成记录。只用 Codex 也能跑完整条管线。*

## 可以怎么用

比如你想给一个项目加上批量导入。先让规划聊天读代码，和你定下验收标准。接下来，一个聊天实现解析器，另一个编写测试样本。两项都交付后，再开一个聊天做集成验证。你可以离开规划聊天，回来时从地图检查产物和剩余问题。

- **规划**　在聊天里讨论分工、依赖和验收条件，给每一步选择宿主和模型。
- **执行**　就绪的节点可以并行。每个执行方负责自己的交付、结算和下一步接力。正在执行任务的宿主需要保持运行。
- **跟进**　在面板上查看当前活动和历史交付，记录灵感、指令和问题，调整后续节点或重试失败的节点。

## 安装

需要 **Windows、Codex 桌面、支持本地插件的 Codex CLI、Node.js 26+ 和 PowerShell 7+**。当前通过 GitHub 源码分发。引擎、技能和面板已经随仓库提供，无需 `npm install`、Python 或另外两个宿主。

**交给 Agent 安装**，可以直接复制下面这段话。

> 请从 https://github.com/infraredsqy/codex-superworker 获取源码，先读 AGENTS.md、README.md 和 INSTALL.md。用 npm run pack 打包，在 dist/codex-superworker 中跑诊断样例和安装预览。把安装位置、入口变化、权限与配额影响和阻断项告诉我，等我确认后再安装。保留我原来的 Codex 入口、VPN 和代理设置，不要替我关掉桌面。

**自己安装**，在 PowerShell 里准备独立发布件。

```powershell
git clone https://github.com/infraredsqy/codex-superworker.git
cd codex-superworker
npm run pack
cd dist/codex-superworker
node diagnostics/diagnose.mjs --sample win32
```

下载源码 ZIP 后解压也可以，从源码根执行 `npm run pack` 这一步。已有独立发布件时，直接在发布件目录跑最后一条命令。**样例不会安装插件**。接下来按 [INSTALL.md 第 4 节](INSTALL.md#4-预检零写入)预览自己的启动入口，核对后安装。升级、恢复和卸载也见这份指南。

### 启动时选哪个入口

安装器保留原入口，在开始菜单另建 **SuperWorker Desktop**。这个入口让插件和桌面连接同一个本机 Codex App Server。两种入口的区别如下。

| 入口 | 可以做什么 | 已知限制 |
| --- | --- | --- |
| **SuperWorker Desktop** | 打开面板、在 Codex 自动建聊执行节点、跨平台接力 | 当前实测版本的 `codex_app` 不可用，助手无法通过这组原生工具读取或管理其他聊天 |
| **原来的 Codex** | 使用原生桌面工具，在聊天中规划任务，给 DSH 或 Antigravity 派单 | 没有共享连接，面板和 Codex 自动接单不可用 |

第一次切换入口时，先确认手头任务已经结束，再**完全退出** Codex，等它退出后再打开另一个入口。关闭窗口可能只会最小化到托盘。共享服务随桌面主进程退出，退出可能打断正在执行的任务。

## 跑第一条管线

1. 从 **SuperWorker Desktop** 打开 Codex，打开目标项目。首次打开目录可能出现文件夹信任提示。
2. 在「更多」或聊天侧栏的「更多」里打开 **SuperWorker**，核对顶部工作区。点「开启新规划」，或在项目聊天里输入 `$`，选择 `codex-superworker:sw-route`，接着说你要做什么。
3. 确认计划、模型和复审轮数后，点「开始推进」。插件会为节点创建新聊天并发送首轮任务。到「当前」看进度，到「概览 → 地图」点开详情。长按有对应 Codex 聊天的节点可直接回到原聊天。

可以先试一个容易核对结果的小任务。

> 在当前项目里规划两个依次执行的节点。第一步在 demo 目录写三行示例数据，第二步读取文件，核对行数并生成验收报告。都用 Codex。先给我看计划和模型选择，等我确认再启动。

**权限与用量**　新聊天沿用你在 Codex 保存的[权限选择](docs/permission-inheritance.md)，项目和宿主策略仍然生效。插件不会替你授权。出现审批时请回到原聊天处理。每个节点使用所选平台的额度，启动前请核对模型、并发和复审轮数。若派单结果不明，先检查目标聊天与台账再重试。

## 和其他平台一起用

在同一台电脑上，给需要的宿主安装对应插件，打开同一个项目。三端共用项目里的 `.superworker/` 台账，按[同一套规则](docs/host-principles.md)接力。只需要启动参与工作的宿主。

| 宿主 | 接单准备 |
| --- | --- |
| Codex | 从共享入口启动。插件能请求打开新目录，建议先处理文件夹信任提示 |
| [DeepSeek Harness](https://github.com/infraredsqy/dsh-superworker) | 启用对应插件并保持服务在线，无需事先创建工作区 |
| [Antigravity](https://github.com/infraredsqy/antigravity-superworker) | 启用对应插件，先在 Antigravity 中打开目标工作区 |

跨平台派单时为目标节点选好模型。各平台的聊天留在各自的宿主中。Windows 上已验证[九节点三平台接力](docs/desktop-session.md#exp3-实机接力)和[面板启动三节点管线](docs/panel.md#验证)。

## 当前边界

- Codex 暂未接入从规划聊天派生的整线自动验收。开启此项时预检会提示跳过，节点独立复审仍可用。详见[宿主差异](docs/host-differences.md)。
- macOS 和 Linux 只做过公共层与样例测试，尚未完成原生桌面适配。Windows 实测版本、诊断方法和限制见[平台矩阵](INSTALL.md#2-平台支持矩阵与已知限制)。

## 开发与验证

在源码根运行 `npm run verify` 检查随仓库提供的文件，`npm run test:desktop` 运行桌面单元测试。完整的 `npm test` 还包括与两个上游仓库的对照测试。详见[开发说明](docs/development.md)、[接力约定](docs/cycle-advance-contract.md)和[安装器设计](docs/install.md)。

[MIT 许可](LICENSE) · [第三方声明](THIRD_PARTY_NOTICES.md)
