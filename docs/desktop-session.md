# 桌面共享会话能力（mcp/desktop/）

本目录交付「在用户日常 Codex 桌面上开出独立聊天并直接派发任务」的可复用本机能力库，以及配套的隔离实验室与回归测试。设计依据与已实证行为来自第一阶段桌面实验（Luna 06–09：共享服务、外部建档、命名、可见确认、直发、回复、手停与断连保护）。节点⑤已把本库接进公共 MCP 工具：授权派发按节点路由的宿主词分流——`codex`（驱动宿主）走本目录执行器的两步桌面交付，`dsh` 走 `mcp/dsh/`（见下「桌面交付接线」节）。

## 桌面派发的目录、权限与确认

创建聊天和确认发送须从同一检出目录发起。关联工作树的聊天在选中的工作树执行，节点记录和结算仍归主树。Git 注册关系变化或从另一工作树确认时会拒绝发送。

建档和发出首轮均指定 `:workspace`、按需审批和人工审核。宿主返回的权限不匹配时停止交付；只带旧字段 `sandbox` 不激活命名档案（服务端静默降级），核对生效档案因此是硬要求。桌面可能需要用户批准命令：审批请求只投给已 `thread/resume` 绑定该线程的客户端，接受后命令才执行、拒绝后不执行且轮次以 interrupted 终结，审批人掉线轮次保持挂起、重连经 resume 补投（协议面已由 `experiments/native-compat/` 探针核证，真实桌面的弹窗与作答仍待现场验证）。旧版未核验权限的待发送聊天不沿用。隔离验收只在测试替身中模拟批准指定的一条样例命令，正式插件不会代用户批准。

确认发送时，同一节点只允许一个进程取得本次发送权。请求发出前先持久化待核对状态，再保存回执。若发送进程崩溃、回执丢失或记录仍被锁定，请核对原线程和轮次。切勿根据等待时长删除锁或重复派发。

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

## 桌面交付接线（节点⑤，公共入口已接通）

`mcp/desktop/executor.mjs` 把本库封装成管线执行器（`createDesktopExecutor`），由公共入口在授权派发时按节点路由的宿主词调用：路由在 `codex`（驱动宿主）的已认领节点走**两步桌面交付**；`dsh` 路由仍走 `mcp/dsh/`（见 [dsh-dispatch.md](dsh-dispatch.md)）。

1. **Create（引擎认领内调用 `dispatch`）**：连接共享服务（proxy 传输，`codexHome` 钉死）→ 工作区关联核验（聊天目录=台账根本身或其正确关联工作树）→ 项目唯一命中 → 显式模型+档位（服务目录判定，不回退）→ 显式已安装指挥技能（`codex-superworker:sw-conduct`，插件归属与文件存在性核验）→ 严格参数建会话并命名（`SuperWorker - <标题或短id>`）→ **写交付记录**（`.superworker/meta/desktop-delivery/<节点>.json`：dispatchId、threadId、project、模型/档位/技能、状态）→ 在**自己这条同服务连接上**等待 `thread/started` + 命名广播（观察结果如实记录 `broadcastObserved`）。此步**不发任何模型请求**。
2. **Send（入口在 `--visible` 时调用 `sendDelivery`）**：门序=记录状态 `created-pending-visible` → `--visible`（用户确认侧栏可见后的显式旗标）→ `broadcastObserved` 为真 → 技能文件仍在 → `confirmIdle`（idle、项目/cwd/模型/档位/名称未漂移、零轮次、零排队、无 goal）→ **铸造本轮有效交付令牌，恰好一次 `turn/start`**（文本=引擎启动材料原文+交付块[含令牌与收尾指令]，输入挂显式技能元素）→ 确认轮次 id 后按 `sent` 落记录。确认不了的提交是 `unknown`：记录带上在途令牌哈希与提示指纹，入口写 relay-fault，**绝不重发**。
3. **Close-out（执行宿主侧）**：被派聊天按提示里的令牌经唯一工具先 `handoff` 再 `settle` 自己那个节点；入口的 `handoff`/`settle` 词**只**在 `delivery: { token }` 与工作区交付记录的哈希匹配时放行——无令牌、错令牌、其他节点、其他工作区一律拒绝，引擎自身的二次结算拒绝保持原样。

正式路径**不装**断线中断/退出杀服务逻辑：发送后桌面、派发连接或插件进程退出，仍在运行的宿主继续执行（spec 最新决定，取代节点③「断连即停」）；`armDispatchGuard` 等保护仍保留在库与实验室里作实验能力。请求 ID 不保证宿主去重——去重靠引擎按节点认领与 started 记号；服务退出留下的 `interrupted` 不能断言用户主动停止（记录只记 `sent`，不记「用户停止」）。

## 隔离实验室与测试（tests/desktop/）

实验室（`tests/desktop/helpers/lab.mjs`）：一次性 `CODEX_HOME`/`HOME`/`USERPROFILE`/`APPDATA`/`LOCALAPPDATA` 指向临时目录，环境剥除本机 SW_/SUPERWORKER_/CODEX_/OPENAI_/PLUGIN_/DSH_/CHATGPT_ 变量，HTTP(S)_PROXY 指向本机死端口、NO_PROXY 仅放行 127.0.0.1/localhost（模拟模型可达、其余网络不可达）；真实 `codex app-server --listen unix://`（隐藏窗口）监听私有套接字； Responses 协议的本地模拟模型（可"回复 OK"或挂起请求供中断测试）；桌面替身（`DesktopSurrogate`）作为第二个同服务客户端记录事件并作**模拟**可见确认。就绪判定用**代理连接握手**而非文件 stat：Windows 上该套接字文件是 AF_UNIX reparse point，Node 的 `existsSync` 永远看不到它（已实测）。

| 文件 | 层级 | 内容 |
| --- | --- | --- |
| `session.test.mjs` | 快档（进程内假服务，毫秒级） | codexHome 钉死、白名单与红线不可放宽、一请求无重试、事件/超时/关闭语义 |
| `dispatch.test.mjs` | 快档 | 关联/项目/模型/技能核验、单发门全部拒绝路径、回执丢失不重发、guard 单次中断与其他项目隔离、只读对账 |
| `desktop-delivery.test.mjs` | 快档（进 `npm test`） | 入口级两步交付：建会话严格参数与广播观察、交付记录（只存令牌哈希）、无 `--visible`/广播未确认/目标漂移全部拒绝且零模型请求、恰好一轮（提示原文+令牌+技能元素）、提交丢失=unknown 不重发、`handoff`/`settle` 令牌门（错令牌/他节点/他线/夹带一律拒绝，正确令牌结算一次） |
| `desktop-lab.test.mjs` | 全档（真实 Codex App Server + 模拟模型 + 桌面替身） | 外部建档→同服务事件→命名→确认→单发→回复→终态；替身失联→guard 停自己派的任务且他项目不动；手停等价中断；无重发 |
| `desktop-delivery-lab.test.mjs` | 全档（真实共享服务 + 模拟模型 + 桌面替身） | 节点⑤交付：绑定项目/工作树/模型/档位/技能的 create+send，模型输入含技能正文与节点材料（纯斜杠文字不算激活），恰好一次模型请求；派发端与替身双双断开后宿主继续执行、不重发，新客户端连回同一服务按项目/线程/轮次核对原任务；手停等价中断后不重发不接力、他项目对照线程零轮次、记录不声称「用户已停」；新执行器实例（重启替身）凭盘上记录完成发送、重复 create 拒绝；模型/档位/技能失配零额度 |

运行方式：快档入口专项 `desktop-delivery.test.mjs` 已进默认 `npm test`（接线下游负责）；其余快档（session/dispatch，进程内假服务）与全档桌面套件单独跑：

```powershell
node --test --test-force-exit tests/desktop/session.test.mjs tests/desktop/dispatch.test.mjs tests/desktop/desktop-delivery-lab.test.mjs tests/desktop/desktop-lab.test.mjs
```

环境：`SW_CODEX_EXE`（可选，缺省按 PATH 与 `%LOCALAPPDATA%\OpenAI\Codex\bin` 探测）；`SW_DESKTOP_ISOLATION_ROOT`（可选，隔离根须短路径——命名管道名上限 104 字符）。桌面专项测试独立运行。并发、发送中断和工作树回归纳入默认测试。

## 现场验收前仍待验证（不要据本库宣称已证）

- **真实可见性**：替身确认是模拟门；入口生产门的组合是「用户 `--visible` 显式旗标 + 同服务广播观察」——真实桌面上新聊天是否进入侧栏、当前会话是否保持选中，仍须用户现场确认。
- **共享服务套接字位置**：生产缺省已接线——`CODEX_HOME`（环境设了就用）否则 `<用户主目录>/.codex` 下的 `app-server-control/app-server-control.sock`（`SW_DESKTOP_SOCK` 可整路覆盖）；该缺省只是探测路径，真实桌面自启服务的实际套接字、握手与 `codexHome` 一致性待现场核验。
- **沙箱与审批**：真实桌面能否对派发线程自动 `resume` 并显示审批弹窗、用户可否同意或拒绝、拒绝后无越权执行——现场核验；审批协议面已探针核证（见「桌面派发的目录、权限与确认」）。
- **手停语义**：用户亲手停止、停止后同轮中断、桌面回空闲、无续跑——现场双人核对；服务被杀后残留的 `interrupted` 状态只能算待核对。
- **原生桌面工具兼容性**：共享服务下 `codex_app` 的注册、可列工具与实际调用已按三态判据核证为不可用（安装件在位；注册需桌面注入的管道环境变量且默认关闭），判据与复跑见 `experiments/native-compat/RESULTS.md`。本库不宣称兼容，也不为兼容引入第二条派发路径。
- **硬杀进程的守卫覆盖**（正式路径本就不装 guard，此条仅涉实验能力）、桌面版本升级后 `thread/settings/update` 钉选型与 proxy/WS 传输的持久性（实验均基于 codex-cli 0.180.0-alpha.5.1）。

## 实机说明：共享服务重连、恢复普通启动与历史回读（现场分开看）

- **共享服务重连**：交付（或任何客户端）经 `<exe> app-server proxy --sock` 加入的是**已在运行**的同一服务——只是多挂一条本客户端私有连接；断开只撤自己这一条，服务与其他客户端不受影响。
- **恢复普通启动**：交付不建服务、不改启动链，桌面照常启动/重启不受交付影响。但重启后的共享服务是**新实例**：历史线程读得到，却控制不了原任务——原任务的归属、在途状态与收尾以「同服务共享连接 + 盘上交付记录」为准，新实例上的只读核对不能当控制凭据。
- **历史回读**：`thread/read`、交付记录台账与 `dag info` 之类的只读回看只是读数；读到历史既不构成对原任务的控制，也不构成继续派发、接力或重新授权的依据。

## 安全边界（与节点 spec 一致）

实际 Codex CLI 只允许隔离配置、无真实推理的测试环境；禁止用被测能力向真实宿主试派、向真实模型发消息、连接或重启日常桌面、改变用户安装或快捷方式。本库所有子进程一律隐藏窗口；临时产物只进系统临时目录或节点 temp/，永不入库。
