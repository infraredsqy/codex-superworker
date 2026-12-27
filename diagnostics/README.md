# 环境诊断

只读诊断分别报告启动记录、共享连接、聊天可见性和原生工具证据。安装和恢复步骤见 [安装指南](../INSTALL.md)。

## 用法

```sh
node diagnostics/diagnose.mjs [--state-root <dir>]        # 默认取平台默认启动状态根
                    [--expect auto|shared|normal]         # 无记录时的口径：normal=普通入口，shared=桌面未开
                    [--json <out.json>] [--json-stdout]   # 机器可读结果
                    [--skip-connect]                      # 离线模式：不做真实连接检查，该项记「未检测」
                    [--app-tools-dir <dir>]               # 缺省只读探本机 codex-app-tools 缓存
                    [--thread-id <id>]                    # 只查指定的已加载共享聊天中的 codex_app
                    [--sample win32|darwin|linux]         # 无安装冒烟：临时物化多平台样例并诊断（跑完即删）
```

退出码：0=诊断完成（发现问题也算完成），2=用法错误，1=内部错误。

## 九种状态（结果词汇表）

| 状态码 | 含义 | 触发证据（举要） | 建议恢复（机器结果内含完整建议字段） |
| --- | --- | --- | --- |
| `missing-dependency` | 缺依赖 | 解析不到/记录的服务可执行文件缺失 | 走安装入口修复 Codex CLI 或用 `SW_CODEX_EXE` 明确指向；修复后重开共享入口 |
| `version-drift` | 版本变化 | 启动记录与当前 CLI 的版本不同 | 重开共享桌面入口，以当前版本建立连接。按安装指南重新核验兼容性 |
| `normal-entry` | 普通入口 | 无共享启动记录（默认口径） | 普通入口可规划任务并向 DSH 和 Antigravity 派单。使用面板或向 Codex 派单需从共享入口启动 |
| `desktop-not-open` | 桌面未开 | `--expect shared` 下无记录；或记录还在 starting 且无桌面端 | 从共享入口打开桌面（一次启动一个专属服务） |
| `stale-launch` | 旧连接 | 指针存在但记录目录缺失/损坏；faulted/draining；记录端点拨不通 | 记录属于已结束的旧启动：重开共享入口；旧记录与旧确认作废，不自动接管 |
| `identity-mismatch` | 权限不匹配 | 连接应答的 codexHome 或服务 PID 与记录不符（真实身份冲突阻断） | 重开共享入口，让记录、服务、连接三方重新一致；不得在该连接上派发 |
| `shared-service-available` | 共享服务可用 | 记录 open 且真实连接三方绑定通过（可含 desktop-lost 的暂停态说明） | 无需恢复；聊天可见仍待用户现场确认 |
| `native-tools-limited` | 原生工具受限 | 指定聊天的 `codex_app` 运行态明确为 `disabled` 或 `failed` | 需要桌面原生工具时使用普通入口 |
| `unverified` | 未检测 | 证据不足或检查被跳过（含聊天可见——探针永远无法证明） | 补齐前提重跑；界面显示由用户现场确认 |

`overall` 按以下优先级取主要状态。

缺依赖 > 权限不匹配 > 版本变化 > 旧连接 > 桌面未开 > 共享服务可用 > 普通入口 > 原生工具受限 > 未检测。

### 原生工具状态 `nativeTools`

默认只读缓存信息，跳过 MCP 状态查询，`nativeTools` 为 `unverified`。若要核对共享聊天中的运行状态，在同一次启动中指定当前已加载的聊天 ID。

```sh
node diagnostics/diagnose.mjs --state-root "<安装根>/state" --thread-id "<聊天 ID>" --json-stdout
```

共享连接核验通过后，诊断仅查询该聊天的 `codex_app`，读取工具清单及认证状态，最多读取五页。空响应、分页未完成、请求失败和 `runtimeStatus: null` 均为 `unverified`。本机缓存证据在 `evidence.layers.install`，运行态在 `evidence.layers.connection`，工具清单数量在 `evidence.layers.listing`，实际调用始终待现场确认（`evidence.layers.invocation.state: "unknown"`）。`--skip-connect` 和 `--sample` 为离线运行，即使提供聊天 ID 也会跳过查询。

### 建议性检查项 `turns`：按可核验证据区分进行中轮次（不新增状态，承载在九态词汇内）

连接绑定通过后，诊断做**一次只读快照**：`thread/list` 一页 + 对非 idle 线程的 `thread/read`（含轮次，有界 ≤5 个）。单次快照里的 `inProgress` **只说明存在进行中的轮次**，不得触发 `identity-mismatch`、搁浅结论、建议接管或中断。`identity-mismatch` 仅保留给真实的连接身份冲突（`codexHome` 或服务 PID 不符）。

| 情形 | `classification.kind` | `status` / `known` | 最低可核验证据 | 给用户的提示 |
| --- | --- | --- | --- | --- |
| 正常执行 | `running` | `shared-service-available` / `true` | `inProgress` 且经核验仍在推进（`progress.verified=true`、`state='advancing'` 且含新进展或有序跨时段区间） | 无需操作，继续在原聊天查看进展，不要中断。 |
| 等待审批 | `awaiting-approval` | `shared-service-available` / `true` | 明确存在悬起审批请求（`approval.verified=true`、`pending=true`、非空 `requestId`/`turnId`），且关联到当前 `threadId` 与进行中轮次 | 请回到原聊天查看并处理待决审批，不要让诊断代为处理。 |
| 疑似停滞 | `suspected-stall` | `unverified` / `false` | 经核验的跨时段无进展证据（`progress.verified=true`、`state='no-progress'` 且 `fromAt < toAt`），**同时**确认审批人已掉线/不可达（`approver.verified=true`、`reachable=false`） | 先在原聊天核对是否仍有更新；确认卡住后再人工停止或由新客户端认领。 |
| 单次 `inProgress`（默认保守提示） | `insufficient-evidence` | `unverified` / `false` | 缺上述关联证据（如单次快照缺进展变化、审批状态或审批人在线状态） | 检测到进行中的轮次。单次快照无法区分正常推进、等待审批与已停滞。请先回到原 Codex 聊天确认是否仍有进展或待处理审批；确认前请勿中断。 |

其余独立语义保持不变：零活动且覆盖完整落 `shared-service-available`（`classification.kind='idle'`）；覆盖不全（`truncated` / `openCursor` / `readActive < activeCount`）落 `unverified`（`incomplete-coverage`）；扫描失败或未执行落 `unverified`（`scan-error` 或无 `evidence`）。不增设超时猜测、后台采样或伪造审批状态；缺失信号在 `detail` 与 `evidence.classification.missingSignals` 中如实列出（`progress-change` / `approval-state` / `approver-online`）。

当 `entry`/`version`/`connection` 正常而 `turns` 为单次 `inProgress` 时，`overall` 保持 `shared-service-available`（不被误报为 `identity-mismatch`），`coverage.unverified` 包含 `turns` 与 `visibility`，文本输出通过 `turnsNote` 行直接呈现保守提示。

红线：诊断**绝不**创建、恢复、接管、审批或中断轮次（不调 `thread/resume` / `turn/interrupt`）——resume 会把悬起审批请求投给诊断客户端，会话库对服务端请求自动回 -32601，等于替用户取消了审批。读数只带线程 id、轮次计数与轮次状态词；`thread/list` 条目自带的 `preview`（对话正文预览）与路径在投影时即被丢弃，不进结果。

实测边界（codex-cli 0.180.0-alpha.5.1，探针读数存节点 temp/）：`thread/list` 只列出**带过轮次**的线程（零轮次全新线程不在列，空页面从不宣称「无线程」）；存在 `inProgress` 轮次时线程处于 running 态（`status.type='active'`）从而在列，且 `thread/read` 只暴露 `turns[].status='inProgress'` 与计数，**不含**进展变化、悬起审批关联或审批人在线状态——因此单次快照必然落入保守提示。

## 四种证据与一项建议性检查，逐平台分开判定（design/windows-launcher.md §工程顺序 4）

机器结果 `checks` 里每项带 `status`（九态之一）、`known`（已知/未知）、`detail`（证据）、`advice`（恢复建议）、`evidence`：

| 证据 | 判什么 | 已知/未知口径 | Windows | macOS / Linux |
| --- | --- | --- | --- | --- |
| `entry` 入口可用 | 根据指针、启动记录、状态门、启动器进程与桌面 PID 判断 | 有记录则检查进程和状态，窗口可见性另行确认。无记录时根据期望口径报 `normal-entry` 或 `desktop-not-open` | 本机实测（含真实启动记录形态） | 记录形态与判定为跨平台公共层；原生桌面入口未实机验收 |
| `connection` 连接已建立 | 经 CLI 自带 per-client proxy 桥加入共享服务：initialize 钉 codexHome + server/diagnostics 比对记录 PID + 版本绑定 | 真实连接成功=已知；拨不通/被拒=已知（旧连接/身份不符/版本漂移）；`--skip-connect`=未知 | 本机实测（隔离真实 CLI，见 lab 档测试） | 端点形状为 Unix 套接字同协议；未做原生实机验收 |
| `visibility` 聊天可见 | **永远未知**：任何只读探针都无法证明 GUI 渲染了什么 | 固定 `unverified`，建议字段写明由用户现场确认 | 同左（无平台差异） | 同左 |
| `nativeTools` 原生工具状态 | 本机缓存检查，以及指定聊天的 `codex_app` 运行态与清单 | 仅在运行态明确为 `disabled` 或 `failed` 时报告受限。实际调用待现场确认 | 默认跳过和显式查询已用隔离 CLI 验证 | 缓存检查和协议判定共用，原生桌面未实机验收 |
| `turns` 轮次活动（建议性） | 连接绑定通过后一次只读快照；单次 `inProgress` 只报进行中与保守提示（不误报 `identity-mismatch`），仅可核验关联证据才分流为正常执行/等待审批/疑似停滞 | 零活动且覆盖完整=`shared-service-available`；单次 `inProgress` / 疑似停滞 / 覆盖不全 / 失败=`unverified`（各自独立 `classification.kind`） | 本机实测（隔离真实服务零活动 + 进行中轮次反例） | 快照读法为跨平台公共层；未做原生实机验收 |

平台覆盖**如实**标注：本节点交付在 Windows 上完成全部实测（真实 CLI 0.180.0-alpha.5.1、真实共享服务、双独立服务对照）；macOS/Linux 只有公共层判定与样例记录的单元验证，**不得据单测宣称这两个平台可用**——原生桌面验收是各平台实机项。

## 只读红线（由构造保证）

- 不启动日常服务：唯一子进程是版本探针（`<exe> --version`）与加入**已在运行**共享服务的 per-client proxy 桥（均隐藏窗口，`windowsHide`）。
- 连接只发握手、身份核对和轮次快照请求。原生工具检查仅在提供已有聊天 ID 时调用 `mcpServerStatus/list`。诊断不会创建、恢复、接管或中断聊天，也不会发起模型请求或调用原生工具。
- 不改任何配置、不写状态根、不碰全局环境：诊断只读指针与记录；唯一写入是调用者点名的 `--json` 输出文件（与 `--sample` 的临时物化目录，跑完即删）。
- 机器结果包含启动身份、版本和端点事实，以及受检聊天的状态和计数。输出省略环境变量、凭据、对话正文和工具定义。
- 无法证明 GUI 渲染时绝不代替用户确认：聊天可见固定未知。

## 打包接入

- 发布件包含整个 `diagnostics/` 目录，使用包内 `launcher/` 和 `mcp/desktop/` 读取状态并核对连接。
- 默认状态根沿用共享启动器的状态根。Windows 用 `%LOCALAPPDATA%\superworker-desktop`，macOS 用 `~/Library/Application Support/superworker-desktop`，Linux 用 `XDG_RUNTIME_DIR` 或 `~/.local/state/superworker-desktop`。通过安装器安装后请显式传入 `--state-root "<安装根>/state"`。
- 样例冒烟：`node diagnostics/diagnose.mjs --sample win32`（无需任何安装）可验证诊断本体工作并展示九态输出，是随包指南规定的干净环境验收第一步（见 [AGENTS.md](../AGENTS.md)）。

## 复跑命令与实测读数

```sh
# 快档（进程内与隐藏窗口 CLI 子进程）
node --test --test-force-exit tests/diagnostics/diagnose.test.mjs

# 全档（隔离真实 CLI。Windows 可用 SW_CODEX_EXE 指定可执行文件）
node --test --test-force-exit tests/diagnostics/diagnose-lab.test.mjs

# 样例冒烟（无安装依赖，秒级）
node diagnostics/diagnose.mjs --sample win32 --json <临时目录>\diag-sample.json
```

隔离实测使用 Codex CLI `0.180.0-alpha.5.1`。连接核验成功时，默认运行报告共享服务可用、原生工具未检测。指定已加载的聊天后，实验中明确禁用的 `codex_app` 报原生工具受限。对单次 `inProgress` 快照，`turns` 保留 `insufficient-evidence`，`overall` 仍为共享服务可用。实验使用独立配置与本地模拟模型。
