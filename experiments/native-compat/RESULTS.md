# 共享启动下的原生工具与工作区审批兼容性

2026-12-26。方案 A（只走显式共享 App Server）独立验证：真隔离共享服务（CLI 自带私有套接字 + proxy 桥接入）、模拟模型、桌面替身；无真实推理，日常桌面与日常配置分毫未动。版本：codex-cli 0.180.0-alpha.5.1、Node 26.15.0、codex-app-tools 缓存 26.1218.51550。判据引用方：⑨诊断、⑩独立打包验收。

## 结论一览（三态：已验证 / 不可用 / 未知）

| 事项 | 共享启动（方案 A） | 对照（普通启动） | 证据强度 |
| --- | --- | --- | --- |
| codex_app 安装层 | 已验证：缓存 26.1218.51550 在位（server.mjs + .mcp.json 可读） | 同左 | 本机只读实测 |
| codex_app 注册层 | 不可用：manifest 默认 `enabled: false`；需桌面提供的 `CODEX_APP_TOOLS_PIPE_PATH` 与 `CODEX_APP_TOOLS_CALLER_HOST_ID` | 桌面进程内启用（主树 b-compat 阳性） | manifest 实测 + 只读参照 |
| codex_app 可列工具 | 不可用：离线 stdio 入口 initialize 成功（serverInfo=codex-app-tools/0.1.0），tools/list 被拒，拒因点名 `CODEX_APP_TOOLS_PIPE_PATH` | 桌面进程内有清单 | 本机隔离实测（复现 b-compat 阴性对照） |
| codex_app 实际调用 | 不可用：需桌面进程树（管道 + 宿主身份 + 父进程绑定），隔离探针够不到 | 普通启动可读已完成历史（b-compat history.json） | 隔离阴性 + 现场阳性引用 |
| 共享服务 MCP 注册面 | 已验证：`mcpServerStatus/list` 对新建线程返回空列表，无 codex_app 条目 | — | 本机隔离实测 |
| `:workspace` 命名档案 | 已验证：thread/start 确认档案 id/on-request/user/workspaceWrite（writableRoots 为空数组） | — | 协议模拟 |
| 未知档案名 | 已验证：服务端直接拒单 -32600（fail closed，无静默映射） | — | 协议模拟 |
| 旧字段 sandbox | 已验证：`sandbox: 'workspace-write'` 被静默降级为 readOnly——命名档案是硬要求 | — | 协议模拟 |
| 审批可见性/接受 | 已验证（协议模拟）：请求只投给已 `thread/resume` 绑定的客户端；替身审批人 accept 后命令真落盘 | — | 协议模拟 |
| 审批拒绝 | 已验证（协议模拟）：cancel 后命令不执行、模型无第二轮、轮次以 interrupted 终结 | — | 协议模拟 |
| 审批断线 | 已验证（协议模拟）：审批人悬起时掉线 → 请求不转投其他客户端、轮次无限期挂起，需探针打断 | — | 协议模拟 |
| 审批重连 | 已验证（协议模拟）：悬起请求随 resume 补投给新绑定的客户端；事后新连接按 ID 复读 idle/completed | — | 协议模拟 |
| 真实桌面现场 | 未知：桌面侧审批弹窗、codex_app 恢复、侧栏渲染均为现场待验 | — | 现场待验 |

> 口径说明：原生工具探针 JSON 的 `layers.registration.state=verified` 指 manifest 事实读取成立（清单在、可解析），不等于注册生效；共享启动下注册生效与否以上表「不可用」为准。探针 JSON 另给出显式字段 `layers.registration.registrationActiveInSharedMode`（本机读数 `false`；`null` 表示既有事实不足以结论）供 ⑨⑩ 直接引用——离线 manifest 事实不会给出 `true`。

## codex_app 四层判据（共享启动为何拿不到原生工具）

安装件 `.mcp.json` 事实：`codex_app` 默认 `enabled: false`；`env_vars` 要求 `CODEX_APP_TOOLS_PIPE_PATH`、`CODEX_APP_TOOLS_CALLER_HOST_ID` 等由桌面注入；`CODEX_MCP_PARENT_BINDING_ID=app-tools-v1`；8 个工具（automation_update、create_thread、create_side_chat、send_message_to_thread、set_thread_speed、fork_thread、handoff_thread、move_thread_to_project）逐个 `approval_mode: prompt`。离线实测：把安装件 stdio 入口放进一次性临时目录净环境启动，initialize 正常应答，tools/list 被拒——"Codex did not provide CODEX_APP_TOOLS_PIPE_PATH to the app tools MCP."。工具进程自己起得来，工具清单给不出来；同一上游机制（stdio 绑定 + 直接父进程核验）在共享连接形态下无从满足。空清单或进程启动成功都不能当作恢复。

## 命名工作区权限与用户审批（协议模拟读数）

真隔离共享服务上逐项实测（脚本自动断言 + 人工复核原始 JSON）：

- **档案确认。** `permissions: ':workspace'` + `approvalPolicy: 'on-request'` + `approvalsReviewer: 'user'` → 应答 `activePermissionProfile.id=':workspace'`、policy/reviewer 照答、`sandbox.type='workspaceWrite'`、`networkAccess=false`、`writableRoots=[]`。空数组与产品门同口径：cwd 沙箱照常生效，额外可写根留空（真实桌面是否回填工作区根，现场待验）。
- **未知档案 fail closed。** `permissions: ':no-such-profile'` → 服务端 -32600 拒单，不建线程、不静默映射。客户端侧的核验后拒发门（permission-mismatch）保持最后一道防线。
- **旧字段陷阱。** 只带 `sandbox: 'workspace-write'` → 应答 readOnly：旧字段被静默降级。发送前核对生效档案因此是硬要求。
- **投递规则。** 审批请求（`item/commandExecution/requestApproval`，params 带 threadId/cwd/command）只投给已 `thread/resume` 绑定线程的客户端：未绑定客户端零收到；悬起请求随事后 resume 补投。审批人必须绑定线程；这与交付验收里 reviewer 先 resume 的既有形状吻合。
- **接受。** 替身审批人 accept → 夹具命令真实执行（markers.txt 出现对应行）→ 轮次 completed。文件系统为准，模型自述不作数。
- **拒绝。** cancel → 命令未执行（标记缺席）、模型未收到任何第二轮（该标记全程只有一次模型请求）、轮次以 interrupted 终结。
- **断线。** 审批人带着悬起请求掉线 → 请求不转投给其他在线客户端，轮次无限期等待（15s 观察窗无任何进展），最后由探针按清理义务打断（interrupted）。生产语义：审批人掉线等于该轮搁浅，需新客户端 resume 认领或人工停止。
- **重连。** 绑定审批人应答完成后，全新连接按 threadId+turnId 复读 idle/completed；悬起请求也可被事后 resume 的新客户端补投应答（S2a 实证）。
- **-32601 无干扰。** 会话库客户端（自动以 -32601 应答服务端请求）整轮在线，未收到审批请求（不绑定就不投递），accept 照常生效。投放端发送后退场（产品形状）保持正确。

## ⑨诊断与⑩验收可引用的判据

1. **原生工具判据（三态合一）**：诊断报告「codex_app 可用」必须同时具备——安装件在位（缓存版本 + server.mjs 可读）、当前连接上 `mcpServerStatus/list` 出现 `codex_app` 且 `runtimeStatus='connected'`、该线程上至少一个 codex_app 工具可列出并被实际调用。三者缺一即报「不可用」，并按本文件复跑命令区分「缺安装件」与「缺桌面绑定」。进程启动或空清单不得计入。
2. **共享启动预期读数**：`mcpServerStatus/list` 为空（无插件安装）或仅含插件自带 MCP；codex_app 条目缺席即共享形态的正常读数，不算故障，诊断话术应写「该版本共享连接不承载桌面原生工具，普通入口保留此能力」。
3. **审批判据**：交付建档应答必须过产品门（档案 id/on-request/user/workspaceWrite/network=false/writableRoots 全部落在本工作区）；任何审批 UI 或审批人接入必须先 `thread/resume` 绑定目标线程，否则收不到请求；断线后轮次会无限期挂起——诊断须把「审批人掉线 + 轮次 inProgress 无进展」列为可识别状态。
4. **升级复测触发器**：本判据绑定 codex-cli 0.180.0-alpha.5.1 与 app-tools 26.1218.51550 的实测行为（投递规则、interrupted 终结、fail closed 拒单、旧字段降级）。任一版本变化即整套复测。

## 复跑方式

```sh
# 快档测试（0.2s）：三态判定不变量 + 审批裁决核 + 会话库 -32601 基线
node --test --test-force-exit experiments/native-compat/native-compat.test.mjs

# 原生工具四层探测（0.3s；--app-tools-dir 缺省探本机缓存，只读）
node experiments/native-compat/probe-native-tools.mjs --out <temp>/native-tools-probe.json

# 工作区审批四态探测（实测 34.3s；真隔离共享服务 + 模拟模型 + 桌面替身）
node experiments/native-compat/probe-workspace-approvals.mjs --out <temp>/workspace-approvals-probe.json
```

原始读数（本机节点目录 temp/，不入库）：`native-tools-probe.json`、`workspace-approvals-probe.json`。探测对安装件只读；审批探测只写实验标记行并随 lab 清理；全部子进程隐藏窗口。

## 现场待验（不因缺失而宣称通过）

- 真实桌面在共享连接上对派发线程是否自动 resume（决定审批弹窗能否到达用户）；审批弹窗的渲染与作答。
- 真实桌面 `:workspace` 应答是否回填 writableRoots（当前模拟读数为空数组，与产品门兼容）。
- codex_app 在普通启动的持续可用性（引用 b-compat 阳性）与共享启动后普通入口的能力保留。
- 上游升级后：投递规则、拒绝终结形态、未知档案拒单、旧字段降级四项行为是否漂移。

## 用户影响与最小接入建议

共享启动后，桌面原生 codex_app 工具（建线程/发消息/自动化等 8 项）在该版本不可用：需要这些能力的用户继续用普通入口，SuperWorker 派发本身不受影响（走共享 App Server 的 thread/turn 面）。审批能力协议面齐全：可见性、接受、拒绝、重连均可复核，缺的只是真实桌面的弹窗与渲染证据。接入建议维持现状两点：投放端发送后退场；审批人（未来的宿主 UI 或替身）必须 resume 绑定线程后再收请求。不给 codex_app 引入第二条派发路径或伪造父进程的接入方式。
