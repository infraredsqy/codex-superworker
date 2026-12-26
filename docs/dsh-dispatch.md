# DSH 本机派单适配器（mcp/dsh/）

节点 codex-p2 ②「DSH 执行适配」的交付：把用户选中的一次派单，经 DSH 宿主现有的本机入口（inbound local door）准确交给本机 DSH 实例——恰好一次、回执如实、不自动重发、不改投。设计出处见 `dsh-superworker/design/codex-superworker-phase2.md` ②。

## 模块与边界

| 文件 | 职责 |
| --- | --- |
| `mcp/dsh/door-record.mjs` | 门牌记录契约：两种门牌拼写的形状判定、扫描路（`SW_DSH_DOOR_FILE` / `SW_DSH_DOORS_DIR` / `DSH_HOME` / `SW_DOORS_DIR`，缺省 `<home>/.dsh/superworker/doors` 与 `<home>/.superworker/doors`）、进程活性过滤、按 `pid:port:token` 身份去重、「只有一个门牌」的选择（多个即歧义，绝不猜）。 |
| `mcp/dsh/loopback-door.mjs` | 环回请求缝：`node:http`、一请求一 socket（`agent:false`）、bearer 头、响应字节上限；故障按相位分级——`connect`（请求从未到达门牌，可证未派出）与 `sent`（字节已出门，结果只能算不明）。从不重试、从不跟随重定向、从不读代理变量。 |
| `mcp/dsh/dsh-dispatch.mjs` | 适配器主体：`createDshDispatch(deps, options)`（`probe` / `preflight` / `dispatch` / `auditTrail`）与 `createDshExecutor(deps, options)`（管线执行器契约 `dispatch(request) → OpenedSession`）。 |

运行时独立性：三份模块只 import Node 内建与彼此（相对路径），无子进程、无其他仓库检出、无 Python、无 DSH 服务依赖；打包件（`scripts/pack.mjs` 整目录携带 `mcp/`）之外没有任何仓库依赖。`deps` 全缝可注入，测试不需要真实机器。

## 接收契约（对齐 DSH `inbound-door`）

- `GET /health`、`GET /models`、`POST /open`，均带 `Authorization: Bearer <token>`；信封 `200 {ok:true, protocolVersion, …}` / `200 {ok:false, code, detail?}`。
- `/open` 请求体 `{cwd, prompt, model?, effort?}`：cwd 必须是含 `.superworker/` 记录树的工区根（本适配器在本地预检同一门槛，`no-record-directory` 拒绝时不发任何网络请求）；prompt 是完整管线任务原文；model 是显式路由（宿主 `requireExplicitModel` 开启时必填）；effort 只与 model 绑定出现（无 model 的 effort 按 `verb-refused` 拒绝，不投递）。

## 派发结果三词（唯一真相）

| outcome | 含义 | 典型 code |
| --- | --- | --- |
| `opened` | 宿主已开聊，回执含唯一 `sessionId`（`{sessionId, state, settled:false}`——仅接单回执，绝不宣称任务已结算；结算以管线记录为准） | — |
| `not-dispatched` | 可证明没有任何请求出门：本地门槛、无活门牌、歧义、身份不符、门牌拒绝信封、4xx | `verb-refused` / `no-record-directory` / `door-offline` / `door-invalid-response` / `door-ambiguous` / `door-identity-changed` / `door-unauthorized` / `model-required` / `model-unknown` / `effort-unknown` / `door-refused` / `dsh-config-invalid` |
| `unknown` | 请求可能已到达宿主、回执未完整回来：sent 相位超时/断连/响应过大、5xx、ok:true 缺 sessionId、非 JSON 回答 | `door-timeout` / `door-interrupted` / `door-response-too-large` / `door-error-answer` / `receipt-lost` / `door-invalid-answer` |

**单次尝试**：`dispatch` 一次只发一枪。拒绝、故障、丢回执都不会触发重发，也不会改投其他宿主或模型；再次派发永远是调用方的显式新决定。选型判定只用目录能证明的事实：目录 `complete` 且整词（含缺省路由）无匹配 → `model-unknown` 拒绝；目录不完整或读不到 → 放行但答案带 `unconfirmed` 备注（不明不冒充通过）。effort 只在该模型条目列出的档位集合能证明时判定（`effort-unknown`），列不出则随行不判。

## 核对线索（台账）

每次 `dispatch` 尝试（含本地拒绝）落一行审计：`{dispatchId, at, host, outcome, code?, detail?, sessionId?, door?: {pid, port, profile}, request?: {cwd, cycle?, node?, role?, model?, effort?, promptBytes, promptSha256}}`。`options.auditFile` 指定 JSONL 文件（目录自动建），缺省仅内存（`auditTrail()`）。**凭证零出现**：门牌 token 只进请求头；每条 detail 都过一次红act（防传输层错误文本夹带），审计行只存指纹不存原文。

执行器面对 `unknown` 抛 `dsh-dispatch-unknown`（消息点名 dispatchId 与审计文件位置、「不得重发」），因为引擎把「executor 抛错」读作「无会话」——这句措辞是疑义唯一存活的地方，公共入口的接线已把它并入本仓的 relay-fault/核对流程（见下节），捕获后吞掉是唯一不允许的用法。

## 公共入口接线（已落地）

单一 `superworker` 工具就是这条链的公共入口：`dispatch <cycle>` 带 `authorize` 载荷（`{ "node": "<节点 id>" }`，点名恰好一个已认领节点）时，入口以 `createDshExecutor` 为工作区构建执行器（`workspaceRoot` 解析到 cwd 的主树根、审计文件固定在 `<主树>/.superworker/meta/dsh-dispatch-audit.jsonl`），把它交给随包引擎的 conductor，由引擎完成认领占位、落材、宿主/选型解析，最后由本适配器对门牌发出唯一的 `/open`。一次授权只覆盖点名的一个节点；`hold` 负责认领，`--dry-run` 预演与真实派发同门同判，缺选型（宿主未选或尚未选到 `dsh`）在认领前拒绝，门牌要求显式模型而模型空缺在发单前拒绝。

**按宿主路由**：入口交给引擎的是一个按请求宿主词分流的路由执行器——`dsh` 走本适配器，`antigravity` 走 [Antigravity 本机门牌](antigravity-dispatch.md)，`codex`（驱动宿主）走桌面交付执行器（`mcp/desktop/executor.mjs`，两步桌面交付，见 [desktop-session.md](desktop-session.md) 的「桌面交付接线」节）；其余宿主在预览门就被拒绝，引擎不会拿到。三个宿主共享同一套授权语义：一次授权一个节点、回执只是接单、回执不明保持待核对、绝不自动重发。DSH 通道的边界不受影响：`--visible` 属于桌面通道，出现在 dsh 路由的派发行上会被点名拒绝。

```js
// 入口内的实际接线（mcp/superworker-mcp.mjs，授权派发分支）：
const executor = createDshExecutor(defaultDshDeps(), {
  env: <门牌发现环境>,                 // 生产取进程环境
  homeDir,                            // 缺省门牌目录挂的 home
  workspaceRoot: projectRoot,         // 含 .superworker/ 的工区根（linked worktree 解析回主树）
  auditFile: join(projectRoot, '.superworker/meta/dsh-dispatch-audit.jsonl'),
})
// 引擎侧：engine.open(projectRoot, { executor, ... }) —— 收到的 OpenedSession 为 { sessionId, host: 'dsh' }
```

执行器面对 `unknown` 抛 `dsh-dispatch-unknown`（消息点名 dispatchId 与审计文件位置、「不得重发」）。引擎把「executor 抛错」读作「无会话」，所以入口把这句疑义接进本仓的 relay-fault 流程：写入 `<台账>/meta/relay-faults/<节点>.json`（`plan` 读作 `last_relay_fault`，跨进程重启存活），答案原文保留「不得重发」与待核对话术；成功派发或结算会洗掉该记录。审计写失败时答案如实点名（内存 trail 仍在），不把失败伪装成通过；这一口径同时覆盖 `opened` 与 `unknown` 两条答案路径——接单成功的回答同样会压上审计写失败的警告（文本与 JSON `warnings` 同步携带）。

预演面：适配器自己的 `preflight({cwd, model, effort})` 与真实派发同门同判（`wouldOpen` + `checks` + `unconfirmed`），不开会话、不落盘；`probe()` 只读健康读数。适配器级样本见 `tests/dsh/helpers/door-double.mjs` 与 `tests/dsh/*.test.mjs`；经唯一工具端到端的授权派发、接单回执、四类失败场景与结算读回样本见 `tests/dsh-entry.test.mjs`。

## 测试

```pwsh
# 工作树根；专项已进默认套件（package.json 的 npm test 含 tests/dsh/ 与 tests/dsh-entry.test.mjs）
node --test --test-force-exit tests/dsh/
node --test --test-force-exit tests/dsh-entry.test.mjs
# 完整回归（SW_UPSTREAM_DIR 指向冻结同步源）
$env:SW_UPSTREAM_DIR = (Resolve-Path '../dsh-superworker/.tmp/codex-p1-a-core').Path
npm test
```

安全红线：测试全部使用 127.0.0.1 临时端口上的进程内替身与系统临时目录，无真实宿主、无真实模型、无桌面连接；不向真实 DSH 试派，不改用户安装。
