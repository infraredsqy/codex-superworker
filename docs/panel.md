# 只读面板（SuperWorker Panel，mcp/panel/）

同一个 `superworker` stdio 服务上的 App 专用只读面：一个自包含页面资源（`ui://codex-superworker/panel`）加三个仅 App 可见、模型不可见的工具——`panel` 入口（接受 `{}`）、`panel_projects`（项目选择器）与 `panel_snapshot`（单工作区台账帧）。页面由 DSH 同步的独立 UI 产物（`vendor/superworker-ui/`）与 Antigravity 同步的台账读取器（`mcp/shared/ledger-reading.mjs`）驱动，挂载属性 `host='codex'`、`readonly=true`；文档确定性生成，无外部子资源。

面板只读浏览当前工作区的 `.superworker/` 台账（九节点地图、总览、节点明细、各池与指令台账、会话侧）。它不参与节点结算和接力：没有任何写台账路径，认领、预检、重试、结算与审批全部仍走现有 `superworker` 工具与 Core。安装、升级、卸载与桌面绑定文件（`mcp/desktop-binding.json`）的唯一说明是 [install.md](install.md) 与根目录 [INSTALL.md](../INSTALL.md)，本文不复述。

## 入口与用法

| 入口 | 打开方式 | 预选行为 |
| --- | --- | --- |
| 全局入口 | 桌面「更多」菜单中的 SuperWorker Panel | 无来源聊天，选择器保持空选（「尚未选择工作区」），手动选择后才读取 |
| 聊天入口 | 聊天界面的侧栏 App 入口 | 来源聊天目录唯一匹配的项目根自动预选；其余情况空选 |

- `codex://plugins/…` 深链首跳可能落在插件详情页；日常请从「更多」菜单或聊天侧栏进入面板。
- 预选规则：只有唯一匹配的来源聊天才在该项 `sessionIds` 提供这一个真实线程 ID，其余项为空数组；全局宿主线程、来源消失或歧义匹配时空选——不虚构 ID，不枚举其他线程。显式手动选择优先于预选。
- 项目选择器每个桌面项目根一项，身份稳定、按标题排序。关联工作树在选择器中按工作树路径显示，台账读取与帧内台账根落在主仓。
- 同一项目刷新时保留当前画面，切换项目时立即清空旧数据。面板可见且已选项目时约每 5 秒刷新一次，也可点「重新读一遍」。隐藏面板或切到「未分组」会停止刷新，恢复显示时只重读当前选中的项目。

## 只读范围

- 三个工具都带 `readOnlyHint`。页面所有写动作（发消息、加/删点子、改节点/全局配置、推进、重试、开节点会话等）一律本地拒绝（`tool-refused` / `read-only`），不发出任何请求；只读座不画「打开节点配置」「开启新规划」等写入口，保留「重新读一遍」。
- 一次面板请求打开一条已验证的共享桌面会话，回答后立即关闭；`project/list` 与 `thread/read` 在客户端默认白名单内，不新增授权，也不保持长连接。
- 会话侧 `alive` 恒为 `null`（未知）：Codex 宿主没有代理注册表，面板读作「未知」，不读作「全部下线」。

## 离线与服务不可达

| 情况 | 表现 |
| --- | --- |
| 非安装副本（无桌面绑定文件） | 面板工具以错误文本拒答，说明无法打开共享桌面会话 |
| 共享服务不可达或无应答 | `offline` 词表的 `isError` 文本 |
| 面板连接成功后首次读取项目列表失败 | 恢复连接后点「重试」即可重新读取列表，无需重开面板 |
| `project/list` 分页不停止 | `paged-out`，拒绝截断清单 |
| 参数不是选择器清单里的路径 | `bad-request` / `unknown-workspace` |
| 台账读取失败 | `read-failed`；页面显示失败帧与原因，可「重新读一遍」重试 |
| 桌面还没有任何项目 | 协议按成功回答的空清单（`{items: [], selectedRoot: null}`），面板据此显示「选择工作区」的空状态 |

失败可区分：空项目、离线与读失败在协议上是三种不同回答。普通 `superworker` 工具不受面板影响，同一连接上普通命令在刷新间隙照常应答。

## 测试方法与证据边界

> 以下命令仅在源码检出根执行（`tests/`、`package.json`、`scripts/` 不随发布件分发）。默认套件不依赖真实账号、日常服务或模型请求。

```powershell
npm test                  # 快档已含 tests/panel 的八个快档文件
npm run test:panel        # 只跑面板快档
npm run test:panel:lab    # 真实 CLI lab（单列，前置见下）
npm run test:panel:render # Python Playwright 离线渲染（单列，前置见下）
```

| 文件（tests/panel/） | 层级 | 内容 |
| --- | --- | --- |
| `projects.test.mjs`、`reading.test.mjs` | 快档 | 假桌面会话与临时台账夹具：`WorkspaceChoice` 四字段形状、预选与歧义拒选、错误词表、连接释放、只读（字节不变、重读一致） |
| `projects-ledger.test.mjs`、`reading-ledger.test.mjs` | 快档（真实 git） | 真实主仓 + 链接工作树：选择器显示工作树路径、台账读主仓；与 AG 上游读取器逐字节同读数。需 AG 上游（`SW_MCP_UPSTREAM_DIR` 或同级检出） |
| `view-document.test.mjs`、`view-runtime.test.mjs` | 快档 | 打包页脚本 DOM-free 驱动：确定性文档、MCP Apps 握手、预选契约、刷新合并与迟到响应丢弃、超时恢复、只读拒绝、卸载无残留 |
| `native-mcp.test.mjs` | 快档 | 真实 stdio 服务子进程（无绑定的 staged 副本）：工具发现 `_meta`、资源 MIME、空参/乱参/未知工具、绑定缺失的离线拒答词表 |
| `sync-panel-assets.test.mjs` | 快档 | UI 产物、主题桥与台账读取器对两个上游的同步溯源与漂移捕捉。需 DSH 与 AG 上游（`SW_UPSTREAM_DIR`、`SW_MCP_UPSTREAM_DIR` 或同级检出） |
| `real-cli-lab.test.mjs`（`panel-lab.mjs`） | 真实 CLI lab | `scripts/pack.mjs` 打真实包 → 隔离 `CODEX_HOME` 经真实 CLI 注册 → 真实共享 App Server 上 ephemeral `:read-only` 线程：安装与发现、打包 HTML、空参与空清单、双项目预选与隔离、EXP3 副本九节点帧、isError 词表、零模型请求、只读参照前后逐字节一致 |
| `render-panel.py` | 沙箱渲染 | 真实打包页在 Chrome sandbox iframe；父页只模拟 MCP Apps 握手与主题通知，工具往返经 `--bridge` 进真实服务：亮暗 × 1440/440 同条件对照 P10-A 基准、cwd 预选、九节点板、只读面、手动切到空工作区、全局空座、卸载清空、无横向错位；截图只落 `--out` |

前置与证据边界：

- 真实 CLI lab 需要真实 Codex CLI（`SW_CODEX_EXE` 或桌面安装自带的 bin 发现）与一个带 `.superworker` 台账的 EXP3 工作区（`SW_PANEL_EXP3_DIR`，缺省找同级 `sw-cross-exp3-clean`）；台账只用临时副本，源目录前后做摘要核对。
- 渲染档在 lab 前置之上另需 Python、Playwright 与 Chrome。
- 三层证据分开：快档与沙箱渲染都**不是**真实 Electron 桌面验收；真实 CLI lab 证明到「真实服务链路」这一层，桌面 UI 的「更多」入口与侧栏预选仍未实测。`experiments/panel/` 是历史实验材料，正式面板的证据以 `tests/panel/` 与本档为准，两层不要混用。

## 后续人工桌面验收清单

以下项渲染与 lab 层覆盖不到，留待真机验收：

- 真实 Electron 全局「更多」入口打开正式面板（全屏、首帧读取成功）。
- 聊天侧栏入口按来源聊天预选真实项目。
- 440 档地图工具条按钮的真机按压（渲染档仅断言可见可用；刷新按压已在 1440 档渲染层验证通过，440 档合成指针命中未复现）。
- 桌面语言切换为英文时面板文案翻转（快档只在 DOM-free 层覆盖，渲染层只验证 zh-CN 默认与主题通知通道）。
- 同一连接挂起一次长读时的普通工具应答（快档以 5 秒内应答证明刷新不阻塞普通工具，未在真实服务上挂长读）。
