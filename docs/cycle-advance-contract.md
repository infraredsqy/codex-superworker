# 整线授权与原子 advance 单一契约（mcp/cycle-advance.mjs）

本文件是节点 `5690f202` 交付给下游节点⑥（随共享桌面启停的自动接力、停手与异常恢复）与节点⑦（正式推进工具门、双语技能与端到端验证）消费的**唯一契约说明**。

> **当前开放边界（节点⑦已交付工具门）**：`mcp/cycle-advance.mjs` 保持可独立测试的核心模块与隔离契约测试；`mcp/superworker-mcp.mjs` 现已开放受限工具门——`advance <cycle> --preview`（只读预览）、`advance <cycle>`（绑定入口调度方 `codex-planning-entry` 的有效授权下推进一波）、`advance <cycle> --stop`（`grant` 载荷点名归属调度方撤销授权）与 `cycle grant <cycle>`（`grant` 载荷签发整线授权，与单节点 `authorize: { node }` 严格分开命名与校验）。原有单节点 `authorize: { node }` 授权派发与 `dispatch <cycle> --dry-run` 语义保持不变；绑定其他调度方（如启动器接力 `desktop-launcher-relay`）的授权由那个调度方运行，本入口只如实报告 `dispatcher-mismatch`。

## 1. 权威来源与目录布局

- **唯一状态权威**：复用固定版本随包引擎（`dag`、`cycles`、`conductor`、`readRelayFaults`、`recordRelayFault`）。本模块**不另造图引擎，也不建立第二套 DAG/cycle 权威状态**。
- **本机执行元数据**（全部位于 `<workspaceRoot>/.superworker/meta/cycle-advance/`）：
  - `grants/<cycle>.json`：该线的唯一整线授权记录（含不可变绑定字段的 SHA-256 `digest`）。
  - `claims/<cycle>/<node>.json`：节点级持久派发意图与回执台账（`in-flight` / `pending-check` / `opened` / `awaiting-visible`）。
  - `locks/<cycle>.lock`：按线独占的目录锁（`mkdirSync`），仅在「重检门禁 → 写 `in-flight` 独占意图 → `cycles.hold` 认领」的短临界区内持有；**绝不按超时或 PID 活性自动删除**。
  - `audit.jsonl`：只追加 JSONL 审计日志。**零凭证原则**：只存关联 ID、宿主/模型/档位、`promptSha256`、状态与单行脱敏摘要（上限 240 字符），不存门牌令牌、代理值或提示正文。

## 2. 整线授权对象（`CycleAdvanceGrant`）

整线授权与单节点授权 `{ node }` **严格互斥**：传入单节点形状会被 `single-node-not-cycle-grant` 直接拒绝。

```json
{
  "schemaVersion": 1,
  "grantId": "cg-<uuid>",
  "workspaceRoot": "<canonical absolute path>",
  "cycle": "<cycle id>",
  "dispatcherId": "<single owning scheduler id>",
  "status": "active",
  "issuedAt": "<ISO-8601>",
  "expiresAt": "<ISO-8601 or null>",
  "revokedAt": null,
  "revokedReason": null,
  "supersedesGrantId": null,
  "scope": {
    "nodes": {
      "<nodeId>": {
        "host": "dsh | antigravity | codex",
        "model": "<explicit model id or route>",
        "effort": "<optional for dsh; required for codex; forbidden for antigravity>"
      }
    },
    "graphSnapshot": {
      "unfinishedCycleNodes": ["<sorted node ids>"],
      "dependencies": { "<nodeId>": ["<sorted dep ids>"] },
      "modes": { "<nodeId>": "auto | checkpoint | manual" }
    },
    "maxConcurrent": 2,
    "maxDispatches": null,
    "whenShelved": "stop",
    "allowHumanBypass": false
  },
  "digest": "<sha256 of canonical immutable fields>"
}
```

### 强制约束
1. **调度归属**。工具只签发给手动入口 `codex-planning-entry` 或桌面接力 `desktop-launcher-relay`。桌面授权额外将当前 `launchId` 纳入摘要，身份来自安装绑定与启动器私有记录，工具载荷不得提供。缺失启动绑定的旧记录可撤销，不能推进。
2. **禁止通配符与绕过人工门字段**：`*` 节点键、空 `nodes`、`allowHumanBypass !== false`，以及任何包含 `visible`、`skipVisibleConfirmation`、`autoApprove`、`approveAll`、`bypassHuman`、`allowExtraNodes`、`allowModelDrift`、`wildcard`、`deliveryToken` 或匹配令牌/密码/代理模式的字段均被拒绝。
3. **签发即校验**：`issueCycleGrant` 要求所有未完成线节点都被显式覆盖、不得夹带线外或不存在节点，并对照引擎实时解析的 `{ host, model, effort }` 完全一致；已存在 `active` 授权时拒绝覆盖，撤销后的授权须显式传 `supersedeRevoked: true` 才会签发新 `grantId` 并记录 `supersedesGrantId`。
4. **撤销不可静默恢复**：`revokeCycleGrant` 只更新 `status: 'revoked'`、`revokedAt`、`revokedReason`，不改变不可变字段 `digest`；撤销后一切推进一律返回 `grant-revoked`。

## 3. 导出接口（给⑥⑦调用）

| 函数 | 读写属性 | 用途与返回值 |
| --- | --- | --- |
| `validateCycleGrantInput(input)` | 纯函数 | 校验授权签发入参，违规抛 `CycleAdvanceError('refused', code, ...)` |
| `computeGrantDigest(grant)` | 纯函数 | 计算不可变绑定字段的 SHA-256 摘要 |
| `issueCycleGrant(input)` | 写授权文件与审计 | 校验实时图快照与选型，原子写入 `grants/<cycle>.json` |
| `revokeCycleGrant({ workspaceRoot, cycle, dispatcherId, expectedGrantId?, reason?, now? })` | 写授权撤销与审计 | 仅归属调度方可撤销；同调度方重复撤销幂等 |
| `readCycleGrant(workspaceRoot, cycle)` | 只读 | 读取并校验 schema 与 `digest`，返回 `{ ok, grant }` 或 `{ ok: false, code, error }` |
| `readCycleClaims(workspaceRoot, cycle)` | 只读 | 读取 `claims/<cycle>/*.json`；损坏或不可读文件按 `pending-check`（`claim-corrupt`）失败关闭 |
| `readCycleAuditTrail(workspaceRoot, { cycle?, limit? })` | 只读 | 读取 JSONL 审计行 |
| `previewCycleAdvance(input)` | **严格只读** | 不建目录、不拿锁、不写盘、不开会话；返回执行范围、并发预算、费用归属（`costOwner`）、Codex 人工门说明、待核对项与全部阻断原因 |
| `advanceCycle(input)` | 原子推进一轮 | 持线锁完成门禁检查、独占写 `in-flight`、认领节点；释放线锁后经引擎 `conductor.dispatch` 派发本轮节点并如实落地回执或 `pending-check` |

## 4. 阻断与拒绝矩阵

在 `previewCycleAdvance` 与 `advanceCycle` 中，以下任意条件都会阻止越界执行：

| 场景 | code | 行为 |
| --- | --- | --- |
| 演练开关 `DSH_CONDUCT_SPAWN_DRY_RUN` 开启 | `drill-switch-on` | 阻断，不认领、不派发 |
| 授权缺失 / 损坏 / 被篡改 | `grant-missing` / `grant-unreadable` / `grant-tampered` | 阻断 |
| 工作区、线或调度方不匹配 | `workspace-mismatch` / `cycle-mismatch` / `dispatcher-mismatch` | 阻断 |
| 旧桌面启动、预览后授权被替换或连接不再有效 | `launch-mismatch` / `grant-changed` / `dispatch-stopped` | 停止新派单 |
| 外部宿主不能承诺独占调度 | `manual-handoff` | 所选门牌零写入，停止本波后续派单 |
| 授权已撤销或已过期 | `grant-revoked` / `grant-expired` | 阻断（派发前复检同样生效） |
| 线处于暂停态 | `cycle-paused` | 阻断新认领与新派发 |
| 线内出现未授权未完成节点（含插件插点） | `unauthorized-node` | 阻断 |
| 授权节点缺失、依赖边或 `mode` 变更 | `graph-drift` | 阻断 |
| 缺选型 / 宿主漂移 / 模型漂移 / 档位漂移 | `selection-missing` / `host-drift` / `model-drift` / `effort-drift` | 阻断（派发前 `guardedExecutor` 再次复检） |
| `checkpoint` 未批准停点 | `checkpoint-stop` | 阻断 |
| 搁置节点停点（`whenShelved = 'stop'`） | `shelved-stop` | 阻断（授权设为 `stop` 时覆盖线级 `continue`） |
| 待核对记录（`in-flight` / `pending-check` / `relay-fault` / 桌面 `unknown`） | `pending-check` | 阻断整线自动推进 |
| 持有节点超并发上限或总派发预算耗尽 | `concurrency-exceeded` / `dispatch-budget-exhausted` | 阻断 |
| 线锁被占用（含前次崩溃遗留） | `cycle-busy` | 失败关闭，不按时长窃取锁 |

## 5. Codex 桌面人工门约束

- 整线授权**不能替代**任何一次人的决定。
- 当节点路由为 `codex` 时，`previewCycleAdvance` 显式标记：
  - `requiresVisibleConfirmation: true`
  - `requiresUserApproval: true`
  - `maxAutomatedStep: 'create-only'`
- `advanceCycle` 调用执行器时注入 `{ step: 'create-only', allowSend: false }`，且若请求夹带 `visible: true` 直接按 `human-bypass-forbidden` 拒绝。
- Step 1 创建成功后，节点认领状态落为 `awaiting-visible`（继续计入并发占位，**不会**在后续 `advanceCycle` 中被重创或自动发首轮）；真正的 `--visible` 发送与工作区审批弹窗仍须由用户本人完成。
- 若执行器在 `create-only` 阶段违规返回 `delivery.status === 'sent'`，模块将认领置为 `pending-check`（`human-gate-violation`）、写入 `relay-fault` 并立即中止本轮剩余节点。

## 6. 原子性、故障语义与真实崩溃边界

### 可保证的语义
签发、撤销与替换在同一条线的锁内比对原授权标识、状态和摘要再落盘。已通过预览的请求只作用于它所见的授权。每个执行器在有副作用的请求前重新核对授权与连接，已发出的请求仍需按回执核对。

DSH 和 Antigravity 的整线请求要求同一门牌在 `/health` 的 `capabilities` 中声明 `execute-only-v1`。开单请求携带 `executionMode: "execute-only-v1"`，宿主承诺只执行和结算该节点，不再自行推进。普通单节点入口仍使用原生协议。已验证的执行端为隔离替身，现有两款外部插件尚未实现此能力。

1. **并发防重与并发上限**：`locks/<cycle>.lock` 串行化检查、独占写 `claims/<cycle>/<node>.json`（`flag: 'wx', flush: true`）与 `cycles.hold`。有效并发上限为 `min(grant.scope.maxConcurrent, cyclePolicies.parallel)`。重叠进程竞争同一记录库时，每个节点最多获得一个有效 `in-flight` 认领与一次派发。
2. **明确拒绝安全释放**：若派发在请求出门前被拒（`!invokedUnderlying`），或执行器返回明确拒绝（`*-dispatch-refused` / `cycle-advance-refused` / `outcome: 'not-dispatched'` / `kind: 'refused'`）且未收到任何 `sessionId`，模块安全删除 `claims/<cycle>/<node>.json` 并写入 `dispatch-refused` 审计行；若 `cycles.hold` 自身失败，也会安全删除刚创建的 `in-flight` 认领。
3. **发送后疑义与本地落盘失败留证不补发**：
   - 调用底层执行器**前**，必须先将 `promptSha256` 持久化进 `in-flight` 认领；若写入失败，立即拒绝且不调用执行器。
   - 若底层执行器返回 `*-dispatch-unknown`、发出后断线/超时、抛出未预期异常、返回 `{ sessionId }` 后引擎 `started` 标记落盘失败，或收到回执后本模块更新 `claims/<cycle>/<node>.json` 失败，认领均保持 `in-flight` 或转为 `pending-check`（尽力记录 `relay-fault` 与 `audit.jsonl`），并**立即停止**本轮后续尚未启动的节点。
   - **重启不补发**：进程重启后，`in-flight` 与 `pending-check` 认领被同等视为待核对阻断，**绝不**因 PID 已退出或时间过去而自动清除或重发。

### 真实崩溃边界（不承诺外部平台全局去重）
1. **窗口 A（写 `in-flight` 后、写 `opened` 前硬杀进程）**：即便外部宿主已经开聊，本机只留下 `in-flight` 认领（或已写入的 `promptSha256`）。系统会**宁停勿重**，但无法自动知道外部平台是否已完成开聊，需人工核对外部会话与 `audit.jsonl` / `claims/`。
2. **窗口 B（持有 `locks/<cycle>.lock` 期间硬杀进程）**：短临界区内进程被强杀可能留下空锁目录，后续触发以 `cycle-busy` 失败关闭，须确认无活跃调度进程后由人工清理。
3. **窗口 C（非同一记录库 / 外部宿主绕道）**：互斥与防重仅覆盖共享同一 `<workspaceRoot>/.superworker/` 的本机调用方。**不承诺**外部平台（DSH / Antigravity / Codex 服务端）具备跨客户端、跨机器的全局幂等去重能力。
4. **窗口 D（节点回执只是接单，不是完成结算）**：`opened` 仅表示宿主已返回 `sessionId` 且引擎 `started` 标记已落盘；`awaiting-visible` 仅表示桌面建档完成且无模型请求。真正完成以执行侧 `handoff` + `settle` 为准。

## 7. 给下游节点⑥⑦的接线提示

- **节点⑥（启动器自动接力）**：只持有一个固定的 `dispatcherId`，按触发先调用 `previewCycleAdvance` 或直接调用 `advanceCycle`；遇到 `pending_check`、`stopped`、`paused`、`revoked`、`blocked` 或 `awaiting_visible` 必须停手并保留真实状态，绝不轮询或自动清除锁/认领。
- **节点⑦（公开工具门与双语技能，已交付）**：`mcp/superworker-mcp.mjs` 以固定调度方 `codex-planning-entry` 开放上述受限三面与 `cycle grant`；整线授权与单节点 `authorize: { node }` 严格分开命名与校验（`grant` 载荷 vs `authorize` 载荷，夹带载荷一律拒绝，帮助旗标永不构成授权）；双语技能与 `sync-manifest.json` 只经同步脚本更新；`tests/cycle-advance.test.mjs` 与 `tests/advance-gate.test.mjs`（工具门端到端：多波依赖完成、跨宿主、停手及撤销、图或模型变化、回执丢失、无权限、重启）一并纳入验收。
