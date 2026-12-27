# P10-A · Codex 原生面板实验

研究 Windows 版桌面能否以同一个本地 [MCP App](https://developers.openai.com/plugins/build/extensions) 承载全局入口和聊天面板。实验位于源码树，正式插件不包含这些文件。三个宿主遵循[同一套规则](../../docs/host-principles.md)。

## 复跑

从 Codex 仓库根运行。需要同级 DSH 的 `lib/standalone-ui/` 构建产物、Antigravity 的主题与台账读取模块，以及一个九节点 EXP3 工作区。Windows 上使用 Node 26、Codex CLI 和当前用户的临时目录。CLI 不在 PATH 时将本进程的 `SW_CODEX_EXE` 指向它。渲染实验另需 Python Playwright 和 Chrome。

```powershell
node --test experiments/panel/queue.test.mjs
node experiments/panel/check.mjs ../sw-cross-exp3-clean
node experiments/panel/check.mjs ../sw-cross-exp3-clean --hot
python experiments/panel/render.py ../sw-cross-exp3-clean
```

- `check` 在临时用户目录注册独立样本并连接真实共享 App Server。默认先注册再启动，`--hot` 在列过一次工具后才注册。脚本验证入口发现、资源哈希、空参数调用、样本读取、线程元数据及项目根目录。它只创建隔离的内存线程，结束时清理临时目录。Windows 若提示临时 CODEX_HOME 不能创建 PATH 别名，可使用 CLI 绝对路径运行。
- `render.py` 在离线 Chrome 的 sandbox iframe 里运行从上述服务取回的 HTML。外层测试页模拟 [MCP Apps 握手](https://developers.openai.com/plugins/build/chatgpt-ui) 和主题通知，样本请求通过父进程管道转发到真实服务。检查九节点地图、刷新、宽窄布局、明细、尺寸变化与卸载。截图在 `.tmp/p10a/render/`。这里没有启动 Electron。
- `build.mjs <新目录> <EXP3工作区>` 只构建独立实验插件。使用 DSH 原版 JS、CSS 和 AG 的样式变量，导出 EXP3 图与时间信息。运行时只读包内快照，刷新计数代表成功调用次数。向导沿用上游默认宿主，未接入真实项目、配置、执行或聊天。请勿把此构建当成正式升级包。

## 本机证据

2026-12-27，Windows 桌面 26.1218.6710.0，CLI 0.180.0-alpha.5.1。以下判断按证据分开记录。

1. 桌面静态代码。该版本 `webview.asar` 的 `509236.0fcf2baf94.js` 包含入口解析、工具清单、临时宿主线程和资源读取逻辑。`306781.d61700ccde.js` 注册聊天侧栏，`104664.d4327a7385.js` 处理全局深链。普通插件未必默认固定在侧栏。
2. 隔离共享服务。冷启动和运行中注册都能通过 `mcpServerStatus/list` 的 `toolsAndAuthOnly` 发现 global 与 thread。未建线程即可读原始资源，工具调用需要线程。按桌面全局模式创建 `ephemeral: true`、`permissions: ":read-only"`、`threadSource: "mcp_extension_host"` 的线程，再在两个项目分别建临时线程。三者均能调用只对 App 可见的样本工具，模型请求数为零。
3. 项目定位。三次工具请求的 `_meta.threadId` 均与真实调用线程匹配。两个新项目线程以 `thread/read {includeTurns:false}` 读到正确 cwd，但未保留 projectId。MCP 进程工作目录也未匹配两个项目。HTML 不依赖线程，选项目时应在工具端处理上下文。
4. 日常共享服务。独立注册 `sw-panel-lab@sw-panel-test` 后无需重启即可读取两个工具和 1,691,916 字节的页面。SHA-256 为 `6c4786225b55673417bcbdf70470a952d03d782da840fd2a70503bfccb276eb5`，与离线测试页面相同。此项只证明服务端可达。

## 桌面实测

首次从聊天点击 `codex://plugins/sw-panel-lab@sw-panel-test/app/panel?path=%2F` 落在插件详情。桌面记为 `App link unavailable`，结果为 `not-found`。稍后在同一启动周期通过「更多 → SuperWorker Lab」成功打开。后续 `plugin/installed` 与无服务器筛选的 `mcpServerStatus/list` 均命中。失败当时的桌面目录状态未知，不能据此认定缓存是唯一原因。

| 验收项 | 证据 |
| --- | --- |
| 全局入口 | 现场截图显示原生「更多」菜单、深色面板、9 节点、读取 1 和最后交付的 v 节点。桌面日志记录 `displayMode=fullscreen`，首个 `snapshot` 成功 |
| 聊天侧栏 | 操作者确认能打开。尚未实测按来源聊天预选真实项目 |
| DAG、重复刷新、明细、换肤、尺寸变化与卸载 | 隔离 Chrome 中 1440 和 440 两档布局通过。未将这些结果计入原生桌面实测 |
| 清理 | Windows 首次卸载遇到缓存占用。仅结束实验插件缓存下运行的 Node 脚本后，经 CLI 删除实验插件和独立市场。回读配置、缓存和共享服务均已移除实验注册，原版 0.1.5 继续在线 |

日常机实验需要事先确认单独的临时注册和清理安排。保留桌面、App Server、正式插件和其他 MCP 进程。若遇到宿主审批，由本人决定。

## 给 P10-B 的建议

- 同一份页面挂两个入口。DSH 仍是 UI 上游。新手引导需要在上游增加 Codex 说明，面板上下文与工作区适配留在 Codex。共享 MCP 若需扩展，改 AG 上游再同步。Core 无需参与页面实现。
- 全局入口用共享服务分页的 `project/list` 提供工作区选择，每个根目录单列。临时宿主线程不代表用户项目。聊天入口用真实来源线程的 cwd 预选能唯一匹配的根目录，保留选择器。关联工作树沿用现有主仓台账解析。
- `queue.test.mjs` 对真实 `runStdio` 配合合成请求验证，同一连接挂起一次长读会阻塞后续普通工具。先用可见面板发起短读，等待间隔留在浏览器端，关闭即释放，切换项目时丢弃旧响应。对这个九节点样本，AG 读取模块在本机预热后 30 次读取中，指纹和完整帧耗时中位数均约 5 ms，未包含桌面往返。先避免在每次刷新里重复扫描两遍。
- 任何运行操作仍经现有工具与 Core 处理。面板状态不参与节点结算和接力。
