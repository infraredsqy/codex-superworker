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

执行器面对 `unknown` 抛 `dsh-dispatch-unknown`（消息点名 dispatchId 与审计文件位置、「不得重发」），因为引擎把「executor 抛错」读作「无会话」——这句措辞是疑义唯一存活的地方，下游接线时应把它并入本仓的 relay-fault/核对流程，而不是捕获后吞掉。

## 下游接线样本（codex-p2 后续节点）

```js
import { createDshExecutor, defaultDshDeps } from './mcp/dsh/dsh-dispatch.mjs'

const executor = createDshExecutor(defaultDshDeps(), {
  workspaceRoot: recordRoot,        // 含 .superworker/ 的工区根
  auditFile: join(recordRoot, '.superworker/meta/dsh-dispatch-audit.jsonl'),
})
// 引擎侧：createConductorNamespace(root, executor) —— 收到的 OpenedSession 为 { sessionId, host: 'dsh' }
```

预演面：`preflight({cwd, model, effort})` 与真实派发同门同判（`wouldOpen` + `checks` + `unconfirmed`），不开会话、不落盘；`probe()` 只读健康读数。测试样本（本机替身、可复用）见 `tests/dsh/helpers/door-double.mjs` 与 `tests/dsh/*.test.mjs`。

## 测试

```pwsh
# 工作树根；专项（不进 package.json 默认测试脚本，下游节点统一接线）
node --test --test-force-exit tests/dsh/
# 完整回归（SW_UPSTREAM_DIR 指向冻结同步源）
$env:SW_UPSTREAM_DIR = (Resolve-Path '../dsh-superworker/.tmp/codex-p1-a-core').Path
npm test
```

安全红线：测试全部使用 127.0.0.1 临时端口上的进程内替身与系统临时目录，无真实宿主、无真实模型、无桌面连接；不向真实 DSH 试派，不改用户安装。
