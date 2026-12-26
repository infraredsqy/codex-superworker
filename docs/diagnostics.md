# 环境诊断（diagnostics/）

安装或启动出问题时，用户或其 Agent 用一条只读命令看出**问题发生在哪里、怎样恢复**：桌面在线、聊天可见、原生工具可用分开判断，每项区分已知与未知并附恢复建议，结果可写机器可读 JSON 供 Agent 与⑩验收使用。判定依据全部复用既有判定，不另造第二套：⑥启动器的连接判定（`launcher/plugin-link.mjs` 的指针/记录/状态门/同启动绑定，见 [desktop-launcher.md](desktop-launcher.md)）与⑦桌面会话的兼容性结论（原生工具三层判据已按 `experiments/native-compat/RESULTS.md` 原文复制进本目录的 `native-tools.mjs`，改动须随该 RESULTS.md 的版本复测触发器走，打包因此不依赖 experiments/；背景见 [desktop-session.md](desktop-session.md)）。命令用法、九态词汇表与复跑命令的完整清单见 [diagnostics/README.md](../diagnostics/README.md)。

## 结果词汇与 overall

每项检查给一个状态码（九态之一）、已知/未知、证据与恢复建议；证据不足或检查被跳过一律记 `unverified` 未检测并写明缺什么。九态：`missing-dependency` 缺依赖、`version-drift` 版本变化、`normal-entry` 普通入口、`desktop-not-open` 桌面未开、`stale-launch` 旧连接、`identity-mismatch` 权限不匹配、`shared-service-available` 共享服务可用、`native-tools-limited` 原生工具受限、`unverified` 未检测。

`overall` 按优先级取最主要的已知状态：缺依赖 > 权限不匹配 > 版本变化 > 旧连接 > 桌面未开 > 共享服务可用 > 普通入口 > 原生工具受限 > 未检测。三条边界：普通入口**不是故障**——无共享启动记录时按期望口径区分「普通入口（保留规划与 DSH 能力）」与「桌面未开」；原生工具受限排在普通入口之后——从未打开共享入口的机器不算「原生工具坏了」，共享形态下的受限是**正常读数**（普通入口本就不经共享连接）；聊天可见**永远未知**——任何只读探针都无法证明 GUI 渲染了什么。

## 四证据与建议性轮次快照

- `entry` 入口可用：⑥实例判定——指针、记录、状态门、启动器进程存活、记录的桌面 PID。「桌面在线」只到「启动器活着且记录了已校验的桌面 PID」，不宣称窗口可见。
- `connection` 连接已建立：经 CLI 自带 per-client proxy 桥加入**已在运行**的共享服务，initialize 钉死 codexHome、`server/diagnostics` 比对记录 PID、版本绑定。
- `visibility` 聊天可见：固定未知，建议字段写明由用户现场确认。
- `nativeTools` 原生工具可用：⑦三层判据（安装件在位、当前连接注册面出现已连接的 `codex_app`、线程上可列出并实际调用），三者缺一即「受限」，fail-closed；诊断不建线程，第三层结构性无法证明，理由如实写明。

连接绑定通过后另有**一次只读轮次快照**（`turns`，建议性检查项）：`thread/list` 一页加对非 idle 线程的 `thread/read`。单次快照见到 `inProgress` **只说明存在进行中的轮次**，不得触发 `identity-mismatch`、搁浅结论、建议接管或中断——`identity-mismatch` 仅保留给真实的连接身份冲突（应答的 `codexHome` 或服务 PID 与记录不符）。无关联证据时 `turns` 落 `unverified`（`known: false`，`classification.kind='insufficient-evidence'`），明确列出缺少的三类信号（进展变化、审批状态、审批人在线状态）并输出保守提示（请先回原聊天确认进展或待处理审批，确认前请勿中断），正常连接下的 `overall` 保持 `shared-service-available`。只有可核验的关联证据才分别显示**正常执行**（`running`）、**等待你的审批**（`awaiting-approval`，需 `requestId`/`threadId`/`turnId` 关联到当前活跃轮次）或**可能已停滞**（`suspected-stall`，需跨时段有序区间 `fromAt < toAt` 的无进展证据**且**确认审批人不可达；保持 `unverified` 而非 `identity-mismatch`）。不增设超时猜测、后台采样或伪造审批状态；零活动且覆盖完整落 `shared-service-available`（`idle`），覆盖不全落 `unverified`（`incomplete-coverage`），扫描失败落 `unverified`（`scan-error`）。红线：诊断**绝不**创建、`thread/resume`、接管、审批或 `turn/interrupt`——resume 会把悬起审批请求投给诊断客户端，而会话库对服务端请求自动回 -32601，等于替用户取消审批。

## 只读红线（由构造保证）

不启动日常服务（唯一子进程是版本探针与加入已在运行服务的 per-client proxy 桥，均隐藏窗口）；不创建会话或线程、不发一轮、不消费额度（连接面只调只读方法白名单）；不改配置、不写状态根、不碰全局环境（唯一写入是调用者点名的 `--json` 输出文件与 `--sample` 的临时物化目录，跑完即删）；输出不含环境对象、代理变量、令牌，轮次读数只带线程 id、轮次计数与状态词，对话正文与路径在投影时即被丢弃；无法证明 GUI 渲染时绝不代替用户确认。

## 平台覆盖与测试

Windows 全链路实测：隔离真实 CLI、真实共享服务、两台独立服务对照真实连接、错误身份、升级漂移、旧记录、原生受限与宿主互不影响。macOS/Linux 只有公共层判定与多平台样例记录的单元验证，**不得据单测宣称这两个平台可用**；原生桌面验收是各平台实机项。测试在 `tests/diagnostics/`：快档（进程内与隐藏窗口 CLI 子进程）、全档（隔离真实 CLI）、样例冒烟（`--sample win32|darwin|linux`，无安装依赖）；分层含义、实测计数与复跑命令见 [diagnostics/README.md](../diagnostics/README.md)。

## 打包接入

本目录**独立可打包**，产品内相对依赖只有两处——`launcher/`（连接判定与平台件）与 `mcp/desktop/`（只读连接面）。整目录已随发布件交付（`scripts/pack.mjs` 纳入 `diagnostics/`），随包指南 [AGENTS.md](../AGENTS.md) 与 [INSTALL.md](../INSTALL.md) 提供两处入口：干净环境第一步的样例冒烟 `node diagnostics/diagnose.mjs --sample win32`，装后只读诊断 `node diagnostics/diagnose.mjs --state-root <安装根>/state --json <日志路径>`，故障上报附该 JSON；默认状态根与⑥一致，无需额外配置。本目录自身不改 `package.json` 与打包脚本，打包接线在仓库侧的 `scripts/pack.mjs`；诊断不在 `npm test` 内，复跑命令见 [diagnostics/README.md](../diagnostics/README.md)。
