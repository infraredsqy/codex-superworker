# 桌面共享会话能力（mcp/desktop/）

本目录交付的是「在用户日常 Codex 桌面上开出独立聊天并直接派发任务」的可复用本机能力库，以及配套的隔离实验室与回归测试。它以库的形态落地，公共 MCP 工具如何接线由下游节点负责。设计依据与已实证行为来自第一阶段桌面实验（Luna 06–09：共享服务、外部建档、命名、可见确认、直发、回复、手停与断连保护）。

## 组成

| 文件 | 职责 |
| --- | --- |
| `wsclient.mjs` | 最小 RFC 6455 WebSocket 客户端（无扩展协商、掩码帧、ping/pong、close），用于接共享服务端口 |
| `transport.mjs` | 两种可撤销连接：`stdio`（自建隔离私有服务，仅供实验室）与 `proxy`（经 CLI 自带的 `codex app-server proxy --sock` 加入已在运行的共享服务） |
| `session.mjs` | 单客户端会话：initialize/initialized 握手并**钉死 codexHome**、一请求一响应（**永不自动重试**）、事件订阅、客户端侧方法白名单 |
| `dispatch.mjs` | 协议层：目标核验（项目/仓库/关联工作树/显式模型与档位/显式已安装技能）、建会话（严格参数+选型二次钉住）、`confirmIdle` 状态核对、单次派发门、退出保护（guard）、只读对账（reconcile） |

## 连接方式与边界

- **proxy（共享，唯一可派发路径）**：spawn `<exe> app-server proxy --sock <socket>`，与**已在运行**的服务建一条本客户端私有连接。尊重原启动链：不新开桌面、不改快捷方式、不写全局配置；断开即撤销，只撤销自己这一条。全程 `windowsHide`，不弹任何窗口。
- **stdio（非共享）**：自建 `<exe> app-server --stdio` 私有服务，仅供隔离实验。`dispatchOnce` 对它**一律拒绝**并说明限制：无共享连接就没有可见确认，派发等于在用户看不见的地方烧额度。
- 本库**不做**：不切换焦点、不模拟键鼠、不用 `thread/queue/add` 排队接单、不轮询接单、不写 goal（`thread/goal/set|clear` 是硬拒绝红线，任何 grant 都不能放宽）、不自动建项目、不重试丢失的请求。

## 派发门（dispatchOnce）的固定次序

1. 连接必须是共享的（`session.shared === true`），否则拒绝并附说明。
2. 必须由宿主传入 `confirmVisible` 异步门；本库从不把「服务端创建/命名事件」当作渲染证明。现场语义是**用户确认侧栏可见**；实验室里由桌面替身以其收到的同服务事件作**模拟**确认（见下）。
3. `confirmIdle` 复核：idle、项目/cwd/模型/档位/名称未漂移、零轮次、零排队、无 goal。任何漂移都拒绝，不回退。
4. 只发**一次** `turn/start`（显式模型+档位+显式技能元素）；按 turn id 等回执。
5. 回执丢失返回 `receipt-unknown`：**不重发、不排队**，守卫保持武装；对账用 `reconcileTurn`（只读）。

## 目标核验（resolveProject / resolveModel / resolveSkill）

- 工作区必须是仓库根，或 `.git` 指针确实指向 `<repoRoot>/.git/worktrees/` 的**正确关联工作树**（纯文件系统判据，不起 git 子进程）；跨仓指针、悬空 gitdir、无 `.git` 的普通目录一律拒绝。
- 项目必须唯一命中工作区或其仓库根；零命中、多命中、根目录已消失分别以 `no-project` / `ambiguous-project` / `stale-project-root`（工作区先消失则由关联门先拦）拒绝，**绝不自动建项目**。
- 模型必须在服务目录里列出、未隐藏且**显式档位**受支持；不列名单独的提供方模型需显式 `allowUnlisted`（现场默认关闭）。
- 技能必须按完整名称精确命中、启用、归属预期插件且文件真实存在；失配即拒绝——绝不发裸斜杠文本（实验已证它不带技能正文）。

## 退出保护（armDispatchGuard）

武装后对**且仅对**本客户端派出的那个 threadId+turnId，触发一次中断，绝不触碰其他项目：

- 派发端**自身连接**断开而未收到终态：经 `reconnect`（宿主提供的回调）开**一条**新同服务连接发一次中断；失败不重试。
- 宿主通过 `addTrigger(name, promiseOrEmitter)` 接入的**桌面端失联**信号（现场=受监视的桌面侧连接；实验室=替身退出）：走仍存活的主连接中断。
- 进程退出钩子默认**不装**（库不抢全局钩子）；`processExitGuard: true` 时在 `exit` 上做一次同步尽力中断写（不可等待、无回执预期）——硬杀进程仍属待现场验证的边界。
- 收到终态后调用 `done()` 解除武装；`fired` / `attempts` 是审计记录。

## 隔离实验室与测试（tests/desktop/）

实验室（`tests/desktop/helpers/lab.mjs`）：一次性 `CODEX_HOME`/`HOME`/`USERPROFILE`/`APPDATA`/`LOCALAPPDATA` 指向临时目录，环境剥除本机 SW_/SUPERWORKER_/CODEX_/OPENAI_/PLUGIN_/DSH_/CHATGPT_ 变量，HTTP(S)_PROXY 指向本机死端口、NO_PROXY 仅放行 127.0.0.1/localhost（模拟模型可达、其余网络不可达）；真实 `codex app-server --listen unix://`（隐藏窗口）监听私有套接字； Responses 协议的本地模拟模型（可"回复 OK"或挂起请求供中断测试）；桌面替身（`DesktopSurrogate`）作为第二个同服务客户端记录事件并作**模拟**可见确认。就绪判定用**代理连接握手**而非文件 stat：Windows 上该套接字文件是 AF_UNIX reparse point，Node 的 `existsSync` 永远看不到它（已实测）。

| 文件 | 层级 | 内容 |
| --- | --- | --- |
| `session.test.mjs` | 快档（进程内假服务，毫秒级） | codexHome 钉死、白名单与红线不可放宽、一请求无重试、事件/超时/关闭语义 |
| `dispatch.test.mjs` | 快档 | 关联/项目/模型/技能核验、单发门全部拒绝路径、回执丢失不重发、guard 单次中断与其他项目隔离、只读对账 |
| `desktop-lab.test.mjs` | 全档（真实 Codex App Server + 模拟模型 + 桌面替身） | 外部建档→同服务事件→命名→确认→单发→回复→终态；替身失联→guard 停自己派的任务且他项目不动；手停等价中断；无重发 |

运行方式（快档与全档都不进默认 `npm test`，接线下游负责）：

```powershell
node --test --test-force-exit tests/desktop/session.test.mjs tests/desktop/dispatch.test.mjs tests/desktop/desktop-lab.test.mjs
```

环境：`SW_CODEX_EXE`（可选，缺省按 PATH 与 `%LOCALAPPDATA%\OpenAI\Codex\bin` 探测）；`SW_DESKTOP_ISOLATION_ROOT`（可选，隔离根须短路径——命名管道名上限 104 字符）。全档两条用例按本轮实测各约 2.7s / 4.0s（真实服务启动+轮次往返）；两档合计 26 例（快档 24、全档 2），整套实测约 9s。

## 现场验收前仍待验证（不要据本库宣称已证）

- **真实可见性**：替身确认是模拟门；真实桌面上新聊天是否进入侧栏、当前会话是否保持选中，只能由用户现场确认。
- **手停语义**：用户亲手停止、停止后同轮中断、桌面回空闲、无续跑——现场双人核对。
- **原生桌面工具兼容性**：共享服务下 `codex_app` 注册与原生工具可用性此前观察到 disabled，本库不宣称兼容。
- **硬杀进程的守卫覆盖**、桌面版本升级后 `thread/settings/update` 钉选型与 proxy/WS 传输的持久性（实验均基于 codex-cli 0.180.0-alpha.5.1）。

## 安全边界（与节点 spec 一致）

实际 Codex CLI 只允许隔离配置、无真实推理的测试环境；禁止用被测能力向真实宿主试派、向真实模型发消息、连接或重启日常桌面、改变用户安装或快捷方式。本库所有子进程一律隐藏窗口；临时产物只进系统临时目录或节点 temp/，永不入库。
