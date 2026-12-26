# 桌面共享会话能力（mcp/desktop/）

本库在共享 Codex 桌面上为 Core 派发的节点开出独立聊天并发送首轮。Codex MCP 与本机入站门牌共用同一个轻量桌面执行器（`mcp/desktop/executor.mjs`）。节点认领、防重、重试、会话注记与结算全部归 `superworker-core` 管理；Codex 不再维护平行的影子账本、交付令牌或独立释放流程。

## 桌面派发的目录、权限与审批

建聊天和发送首轮使用同一检出目录。关联工作树的聊天在选中的工作树执行，节点记录和结算归主树。发送前复核工作区与工作树的注册关系。

建聊天与发送首轮均省略权限和审批字段，由共享 App Server 按目标工作区解析生效默认配置。当节点显式指定模型时，执行器先通过 `model/list` 校验（允许隐藏模型，档位可选），并在建聊天时钉住；省略模型和档位时直接继承 Codex 默认配置。执行中的审批交给宿主和用户。详见[权限继承](permission-inheritance.md)。

## 组成

| 文件 | 职责 |
| --- | --- |
| `wsclient.mjs` | 最小 RFC 6455 WebSocket 客户端（无扩展协商、掩码帧、ping/pong、close），用于接共享服务端口 |
| `transport.mjs` | 两种可撤销连接：`stdio`（自建隔离私有服务，仅供实验室）与 `proxy`（经 CLI 自带的 `codex app-server proxy --sock` 加入已在运行的共享服务） |
| `session.mjs` | 单客户端会话：initialize/initialized 握手并钉死 `codexHome`、一请求一响应（永不自动重试）、事件订阅、客户端侧方法白名单 |
| `dispatch.mjs` | 协议层：目标核验（项目/仓库/关联工作树/可选显式模型与档位/技能）、建会话、构造首轮输入、服务身份读取 |
| `executor.mjs` | 轻量桌面执行器：连接已校验的共享 App Server → 核验项目与工作树 → 可选校验模型与技能 → `createDesktopThread` → `turn/start` → 返回 `{ sessionId, turnId, host: 'codex' }` |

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
| `desktop-delivery-lab.test.mjs` | 全档（真实共享服务 + 模拟模型 + 桌面替身） | 项目/选型/技能绑定、省略默认模型/档位、客户端断开后任务继续、无影子账本与令牌 |
| `installed-launcher-lab.test.mjs` | Windows 全档（打包安装 + 真实 App Server + 模拟模型 + 替身桌面） | 跨宿主入站派单、原样 `handoff`/`settle`/`advance` 接力、掉线重连、无影子账本 |

```powershell
npm run test:desktop
SW_CODEX_EXE=<codex.exe> node --test --test-force-exit tests/desktop/desktop-delivery-lab.test.mjs tests/desktop/permission-inheritance-lab.test.mjs
```

## 安全边界

实际 Codex CLI 只允许隔离配置、无真实推理的测试环境；禁止用被测能力向真实宿主试派、向真实模型发消息、连接或重启日常桌面、改变用户安装或快捷方式。
