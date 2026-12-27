# 桌面共享会话能力（mcp/desktop/）

本库在共享 Codex 桌面上为 Core 派发的节点开出独立聊天并发送首轮。Codex MCP 与本机入站门牌共用同一个轻量桌面执行器（`mcp/desktop/executor.mjs`）。节点认领、防重、重试、会话注记与结算全部归 `superworker-core` 管理；Codex 不再维护平行的影子账本、交付令牌或独立释放流程。

## 桌面派发的目录、权限与审批

建聊天和发送首轮使用同一检出目录。关联工作树的聊天在选中的工作树执行，节点记录和结算归主树。

本机派发和跨宿主入站都无需提前在 Codex 添加项目。执行器查询 `project/list`，优先复用检出目录对应的项目。若没有精确匹配，再查主仓库。候选范围内仍有多个匹配时报告 `ambiguous-project`。

首次实际派发找不到项目时，执行器通过本次启动已验证的桌面程序传入 `--open-project <主仓真实路径>`。桌面的单实例处理器负责添加或复用本地项目，窗口可能切到该项目，也可能出现宿主的目录确认。仅向 App Server 调用 `project/create` 无法保证桌面本地列表同步，因此插件不直接创建服务端项目。

执行器在发出打开请求前订阅 `project/changed`，用 `project/read` 核对新项目根目录，匹配后将 `projectId` 传给 `thread/start`。最多等 3 秒，随后立即取消订阅。如果命令不受支持或未及时匹配，执行器记录警告，按原 `cwd` 建聊并发送首轮，可在「最近」中查找。预检和试跑不打开目录。插件不移动历史聊天，也不为迟到的事件重发任务。

执行器只在 `thread/start` 传入可确认的本机新聊天权限选择。无法确认时省略这些字段，交给共享 App Server 解析。首轮沿用聊天权限，执行中的审批交给宿主和用户。详见[权限继承](permission-inheritance.md)。

节点显式指定模型时，执行器先通过 `model/list` 校验（允许隐藏模型，档位可选），并在建聊天时钉住。省略模型和档位时直接继承 Codex 默认配置。

## EXP3 实机接力

2026-12-27 在 Windows 上从共享入口验证了 0.1.5。退出后升级并自动重开成功。首次打开新目录时，Codex 可能弹出「信任此文件夹吗」。若想连续运行，可事先在 Codex 和 Antigravity 打开实验目录，按需完成宿主提示。DSH 无需这一步。

首次实验保留已交付的 5 个节点。用户停止两个沿用旧权限的聊天后，局部重试并完成全部 9 个节点。另一次在全新目录启动，只从 Codex 调用一次 `advance`，三个宿主自行完成六个方向的交接，9 个节点全部结算并归档。两次实验都通过了台账、交付文件和 Git 提交核对。

全新实验中，两个 Codex 节点均归入预先打开的项目，使用 GPT-6 Luna High，继承了用户保存的完全访问选择。9 个节点中有 8 个留下会话注记，余下的 `m1` 通过 DSH 的派发回执和 Antigravity 的原聊天核实。会话注记用于定位聊天，交付结果由台账和产物验证。

## 组成

| 文件 | 职责 |
| --- | --- |
| `wsclient.mjs` | 最小 RFC 6455 WebSocket 客户端（无扩展协商、掩码帧、ping/pong、close），用于接共享服务端口 |
| `transport.mjs` | 两种可撤销连接：`stdio`（自建隔离私有服务，仅供实验室）与 `proxy`（经 CLI 自带的 `codex app-server proxy --sock` 加入已在运行的共享服务） |
| `session.mjs` | 单客户端会话：initialize/initialized 握手并钉死 `codexHome`、一请求一响应（永不自动重试）、事件订阅、客户端侧方法白名单 |
| `dispatch.mjs` | 协议层：目标核验（项目/仓库/关联工作树/可选显式模型与档位/技能）、建会话、构造首轮输入、服务身份读取 |
| `permissions.mjs` | 读取本机新聊天偏好，结合目标目录和宿主约束生成建聊参数 |
| `executor.mjs` | 轻量桌面执行器：核验工作树 → 连接共享 App Server → 可选校验模型和技能 → 解析项目归属 → `createDesktopThread` → `turn/start` → 返回 `{ sessionId, turnId, host: 'codex' }` |

## 连接方式与边界

- **proxy（共享，唯一可派发路径）**：spawn `<exe> app-server proxy --sock <socket>`，与已在运行的服务建一条本客户端私有连接。断开即撤销，只撤销自己这一条。全程 `windowsHide`，不弹任何窗口。
- **stdio（非共享）**：自建 `<exe> app-server --stdio` 私有服务，仅供隔离实验。
- 正式派发路径不安装客户端退出保护：派发客户端退出不会打断已发送的轮次；只有桌面主进程真正退出时，启动器才回收共享服务。
- 不强制等待 `thread/started` / `thread/name/updated` 广播即可发起 `turn/start`；以共享连接上的 RPC 成功与返回 `turnId` 作为接单回执。

## 测试（tests/desktop/）

| 文件 | 层级 | 内容 |
| --- | --- | --- |
| `session.test.mjs` | 快档（`npm run test:desktop`） | `codexHome` 钉死、白名单与红线、一请求无重试、事件/超时/关闭语义 |
| `dispatch.test.mjs` | 快档（`npm run test:desktop`） | 关联/项目/模型（含隐藏与可选档位）/技能核验、服务身份、首轮输入、建会话 |
| `permissions.test.mjs`、`permission-inheritance-lab.test.mjs` | 快档和隔离实测 | 账号与目录隔离、切换权限、只读项目、真实 MCP 调用 |
| `desktop-delivery-lab.test.mjs` | 全档（真实共享服务 + 模拟模型 + 桌面替身） | 项目/选型/技能绑定、省略默认模型/档位、客户端断开后任务继续、无影子账本与令牌 |
| `installed-launcher-lab.test.mjs` | Windows 全档（打包安装 + 真实 App Server + 模拟模型 + 替身桌面） | 替身桌面不支持打开项目时的入站、最近列表、原样 `handoff`/`settle`/`advance` 接力、已注册项目掉线重连 |

```powershell
npm run test:desktop
SW_CODEX_EXE=<codex.exe> node --test --test-force-exit tests/desktop/desktop-delivery-lab.test.mjs tests/desktop/permission-inheritance-lab.test.mjs
```

## 安全边界

实际 Codex CLI 只允许隔离配置、无真实推理的测试环境；禁止用被测能力向真实宿主试派、向真实模型发消息、连接或重启日常桌面、改变用户安装或快捷方式。
