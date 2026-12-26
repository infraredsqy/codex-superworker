# 环境诊断（diagnostics/，节点 cc147ce5）

安装故障时，用户或其 Agent 用这条只读命令看出**问题发生在哪里、怎样恢复**。桌面在线、聊天可见、原生工具可用**分开判断**，每项区分已知与未知。判定依据：⑥的连接判定（`launcher/plugin-link.mjs` 的指针/记录/状态门/同启动绑定）与⑦的兼容性结论（`experiments/native-compat/RESULTS.md` 的三层判据与版本复测触发器；判定核心已按判据原文复制进 `native-tools.mjs`，本目录因此不依赖 experiments/）。

## 用法

```sh
node diagnostics/diagnose.mjs [--state-root <dir>]        # 默认取平台默认启动状态根
                    [--expect auto|shared|normal]         # 无记录时的口径：normal=普通入口，shared=桌面未开
                    [--json <out.json>] [--json-stdout]   # 机器可读结果（给 Agent/⑩）
                    [--skip-connect]                      # 离线模式：不做真实连接检查，该项记「未检测」
                    [--app-tools-dir <dir>]               # 缺省只读探本机 codex-app-tools 缓存
                    [--sample win32|darwin|linux]         # 无安装冒烟：临时物化多平台样例并诊断（跑完即删）
```

退出码：0=诊断完成（发现问题也算完成），2=用法错误，1=内部错误。

## 九种状态（结果词汇表）

| 状态码 | 含义 | 触发证据（举要） | 建议恢复（机器结果内含完整建议字段） |
| --- | --- | --- | --- |
| `missing-dependency` | 缺依赖 | 解析不到/记录的服务可执行文件缺失 | 走安装入口修复 Codex CLI 或用 `SW_CODEX_EXE` 明确指向；修复后重开共享入口 |
| `version-drift` | 版本变化 | 记录与现探版本归一后的版本 token 不同（探针读数的 `codex-cli ` 前缀不参与判定） | 重开共享桌面入口（新启动用当前版本建新服务）；版本离开⑦实测带时判据需整套复测 |
| `normal-entry` | 普通入口 | 无共享启动记录（默认口径） | 非故障：普通入口保留规划与 DSH；需要桌面派单时从共享入口打开 |
| `desktop-not-open` | 桌面未开 | `--expect shared` 下无记录；或记录还在 starting 且无桌面端 | 从共享入口打开桌面（一次启动一个专属服务） |
| `stale-launch` | 旧连接 | 指针存在但记录目录缺失/损坏；faulted/draining；记录端点拨不通 | 记录属于已结束的旧启动：重开共享入口；旧记录与旧确认作废，不自动接管 |
| `identity-mismatch` | 权限不匹配 | 连接应答的 codexHome 或服务 PID 与记录不符；或轮次搁浅读数（建议性：连接健康但存在 inProgress 轮次，见下方 `turns` 检查项） | 身份不符：重开共享入口，让记录、服务、连接三方重新一致；轮次搁浅：新客户端 `thread/resume` 认领或人工停止（诊断只读，绝不代做） |
| `shared-service-available` | 共享服务可用 | 记录 open 且真实连接三方绑定通过（可含 desktop-lost 的暂停态说明） | 无需恢复；聊天可见仍待用户现场确认 |
| `native-tools-limited` | 原生工具受限 | ⑦ 判据任一层未被证明（缺安装件 / 共享形态不承载 / 线程面无法触及） | 需要 codex_app 用普通入口；缺安装件先用⑦复跑命令核对缓存；共享形态下这是**正常读数，不算故障** |
| `unverified` | 未检测 | 证据不足或检查被跳过（含聊天可见——探针永远无法证明） | 补齐前提重跑；界面显示由用户现场确认 |

`overall` 按优先级取最主要的已知状态：缺依赖 > 权限不匹配 > 版本变化 > 旧连接 > 桌面未开 > 共享服务可用 > 普通入口 > 原生工具受限 > 未检测。原生工具受限排在普通入口之后：从未打开共享入口的机器不是「原生工具坏了」，普通入口本就不经共享连接；受限读数作为独立检查项始终可见。

### 建议性检查项 `turns`：⑦判据#3 的搁浅读数（不新增状态，承载在九态词汇内）

连接绑定通过后，诊断做**一次只读快照**：`thread/list` 一页 + 对非 idle 线程的 `thread/read`（含轮次，有界 ≤5 个）。存在 `inProgress` 轮次即给出搁浅读数——⑦判据#3：悬起审批请求不转投、轮次无限期挂起，恢复需新客户端 `thread/resume` 认领或人工停止。该读数**不溢出九态枚举**：搁浅承载在 `identity-mismatch`（权限不匹配）——连接本身健康，但悬起请求没有可绑定的审批人、这一轮无法派发，语义与「不得在该连接上派发」同构，专属 advice 覆盖默认文案；无搁浅且覆盖完整时承载在 `shared-service-available`；扫描失败或覆盖不全（有未读分页 / running 态线程超过上限）固定 `unverified`。

红线：诊断**绝不** `thread/resume` 或 `turn/interrupt`——resume 会把悬起审批请求投给诊断客户端，会话库对服务端请求自动回 -32601，等于替用户取消了审批。读数只带线程 id、轮次计数与轮次状态词；`thread/list` 条目自带的 `preview`（对话正文预览）与路径在投影时即被丢弃，不进结果。

实测边界（codex-cli 0.180.0-alpha.5.1，探针读数存节点 temp/）：`thread/list` 只列出**带过轮次**的线程（零轮次全新线程不在列，空页面从不宣称「无线程」）；搁浅轮次使其线程处于 running 态（`status.type='active'`）从而必在列，且 `thread/read` 对**未绑定的新客户端**同样暴露 `turns[].status='inProgress'`、连接后**无任何事件重放**（事件监听发现不了既有搁浅，快照读法是唯一只读途径）——因此「列出页面（无未读分页）中无 running 态线程」对搁浅形态是可靠的阴性读数。

## 四种证据与一项建议性检查，逐平台分开判定（design/windows-launcher.md §工程顺序 4）

机器结果 `checks` 里每项带 `status`（九态之一）、`known`（已知/未知）、`detail`（证据）、`advice`（恢复建议）、`evidence`：

| 证据 | 判什么 | 已知/未知口径 | Windows | macOS / Linux |
| --- | --- | --- | --- | --- |
| `entry` 入口可用 | ⑥实例判定：指针+记录+状态门+启动器进程存活+记录的桌面 PID | 记录读得懂=已知；无记录=按期望口径给 normal-entry/desktop-not-open；桌面「在线」只到「启动器活着且记录了已校验的桌面 PID」，**不宣称窗口可见** | 本机实测（含真实启动记录形态） | 记录形态与判定为跨平台公共层；原生桌面入口未实机验收 |
| `connection` 连接已建立 | 经 CLI 自带 per-client proxy 桥加入共享服务：initialize 钉 codexHome + server/diagnostics 比对记录 PID + 版本绑定 | 真实连接成功=已知；拨不通/被拒=已知（旧连接/身份不符/版本漂移）；`--skip-connect`=未知 | 本机实测（隔离真实 CLI，见 lab 档测试） | 端点形状为 Unix 套接字同协议；未做原生实机验收 |
| `visibility` 聊天可见 | **永远未知**：任何只读探针都无法证明 GUI 渲染了什么 | 固定 `unverified`，建议字段写明由用户现场确认 | 同左（无平台差异） | 同左 |
| `nativeTools` 原生工具可用 | ⑦三层判据：安装件在位 + 当前连接上 `mcpServerStatus/list` 出现已连接的 `codex_app` + 线程上可列出并实际调用 | 三者缺一即「受限」（fail-closed）；诊断不建线程，第三层结构性无法证明，理由如实写明 | 本机实测（安装层真实缓存 + 真实连接的注册面） | 安装层判定跨平台；连接层未做原生实机验收 |
| `turns` 轮次搁浅（建议性） | ⑦判据#3：连接绑定通过后一次只读快照，识别「审批人掉线 + 轮次 inProgress 无进展」 | 搁浅=已知（权限不匹配承载）；无搁浅=已知（共享服务可用承载）；扫描失败/覆盖不全=未知 | 本机实测（真实连接空载阴性 + 搁浅形态探针） | 快照读法为跨平台公共层；未做原生实机验收 |

平台覆盖**如实**标注：本节点交付在 Windows 上完成全部实测（真实 CLI 0.180.0-alpha.5.1、真实共享服务、双独立服务对照）；macOS/Linux 只有公共层判定与样例记录的单元验证，**不得据单测宣称这两个平台可用**——原生桌面验收是各平台实机项。

## 只读红线（由构造保证）

- 不启动日常服务：唯一子进程是版本探针（`<exe> --version`）与加入**已在运行**共享服务的 per-client proxy 桥（均隐藏窗口，`windowsHide`）。
- 不创建会话/线程、不发一轮、不消费额度：连接面只调 `initialize` / `initialized` / `server/diagnostics` / `mcpServerStatus/list` 与轮次快照的 `thread/list` / `thread/read`（均为只读方法白名单内）；**绝不** `thread/resume` / `turn/interrupt`——不认领、不打断任何轮次，悬起审批请求永远不会被诊断客户端收到或代答。
- 不改任何配置、不写状态根、不碰全局环境：诊断只读指针与记录；唯一写入是调用者点名的 `--json` 输出文件（与 `--sample` 的临时物化目录，跑完即删）。
- 输出无泄漏：机器结果不含环境对象、代理变量、令牌；只携带⑥记录本身公开的身份数据（launchId/状态/PID/版本/端点事实）。
- 无法证明 GUI 渲染时绝不代替用户确认：聊天可见固定未知。

## 打包接入

- 本目录**独立可打包**：`diagnose.mjs` + `diagnose-lib.mjs` + `native-tools.mjs` + `samples/`，相对依赖只有两处产品目录——`launcher/`（plugin-link 与平台件：指针/记录/状态门/同启动绑定/CLI 解析/版本探针）与 `mcp/desktop/`（session/transport 的只读连接面）。⑦的判定核心已按 `experiments/native-compat/native-compat-lib.mjs` 原文复制进 `native-tools.mjs`（改动须随 RESULTS.md 的版本复测触发器走），打包**不需要** experiments/。
- 整目录已随发布件交付（`scripts/pack.mjs` 纳入 `diagnostics/`），随包指南 [AGENTS.md](../AGENTS.md) 与 [INSTALL.md](../INSTALL.md) 提供命令：样例冒烟 `node diagnostics/diagnose.mjs --sample win32` 与装后只读诊断 `node diagnostics/diagnose.mjs --state-root <安装根>/state --json <日志路径>`；故障上报时附该 JSON。默认状态根与⑥一致（Win: `%LOCALAPPDATA%\superworker-desktop`；macOS: `~/Library/Application Support/superworker-desktop`；Linux: `XDG_RUNTIME_DIR` 或 `~/.local/state/superworker-desktop`），无需额外配置。
- 本目录**不改** `package.json` 与打包脚本，打包接线在仓库侧的 `scripts/pack.mjs`；诊断不在 `npm test` 内，快档/全档按下方复跑命令单独执行。
- 样例冒烟：`node diagnostics/diagnose.mjs --sample win32`（无需任何安装）可验证诊断本体工作并展示九态输出，是随包指南规定的干净环境验收第一步（见 [AGENTS.md](../AGENTS.md)）。

## 复跑命令与实测读数

```sh
# 快档（进程内 + 隐藏窗口 CLI 子进程；实测 16/16 通过，约 1.8s）
node --test --test-force-exit tests/diagnostics/diagnose.test.mjs

# 全档（隔离真实 CLI：两台独立真实共享服务对照真实连接/错误身份/升级漂移/旧记录/原生受限/宿主互不影响；
# 实测 1/1 通过，约 4.6s（含轮次快照与复检）；需要 SW_CODEX_EXE 或 %LOCALAPPDATA%\OpenAI\Codex\bin 下有 CLI）
node --test --test-force-exit tests/diagnostics/diagnose-lab.test.mjs

# 样例冒烟（无安装依赖，秒级）
node diagnostics/diagnose.mjs --sample win32 --json <临时目录>\diag-sample.json
```

真实机器读数（2026-12-26，codex-cli 0.180.0-alpha.5.1、app-tools 缓存 26.1218.51550，均在⑦实测带内）：对一份指向隔离真实共享服务的正确记录，诊断报「共享服务可用 + 连接已建立（server/diagnostics 应答记录 PID）」，`turns` 快照报「no running turn visible」（空载阴性），原生工具按⑦判受限（安装层 verified，连接注册面无 codex_app——共享形态预期读数），聊天可见「未检测/待现场确认」。搁浅形态端到端实测（真实隔离服务 + 模拟模型 hold 出一条 inProgress 轮次，探针原始读数存节点 temp/strand-e2e.json）：`turns` 报「权限不匹配」（known，证据仅线程 id/轮次计数/状态词），`overall` 跟随并携带搁浅专属 advice（resume 认领或人工停止），连接检查保持「共享服务可用」，对话正文零泄漏；探针按清理义务打断该轮后线程回到 idle。
