# 环境诊断（diagnostics/）

诊断复用共享启动器的连接判定，报告启动记录、实际连接、聊天可见性和原生工具证据。命令用法与复跑命令见 [诊断说明](../diagnostics/README.md)。

## 结果词汇与 overall

每项检查给一个状态码（九态之一）、已知/未知、证据与恢复建议；证据不足或检查被跳过一律记 `unverified` 未检测并写明缺什么。九态：`missing-dependency` 缺依赖、`version-drift` 版本变化、`normal-entry` 普通入口、`desktop-not-open` 桌面未开、`stale-launch` 旧连接、`identity-mismatch` 权限不匹配、`shared-service-available` 共享服务可用、`native-tools-limited` 原生工具受限、`unverified` 未检测。

`overall` 按以下优先级取主要状态。

缺依赖 > 权限不匹配 > 版本变化 > 旧连接 > 桌面未开 > 共享服务可用 > 普通入口 > 原生工具受限 > 未检测。

## 四证据与建议性轮次快照

- `entry` 根据启动器指针、启动记录、状态门、启动器进程和桌面 PID 判定入口。记录表明启动器还活着且有已核验的桌面 PID 时，报告桌面在线。
- `connection` 连接已建立：经 CLI 自带 per-client proxy 桥加入**已在运行**的共享服务，initialize 钉死 codexHome、`server/diagnostics` 比对记录 PID、版本绑定。
- `visibility` 固定为未知。侧栏呈现需在桌面实机验收时观察。
- `nativeTools` 默认读取缓存，运行态为 `unverified`。提供 `--thread-id` 且共享连接绑定通过后，使用 `mcpServerStatus/list` 查询当前已加载的聊天，指定 `serverName: "codex_app"` 和 `detail: "toolsAndAuthOnly"`。最多读取五页，分页未完成、回复不明确或查询失败时为 `unverified`。仅该聊天返回 `disabled` 或 `failed` 时报告 `native-tools-limited`。有清单时记录工具数量，实际调用由用户在原聊天核对。[App Server 协议](https://learn.chatgpt.com/docs/app-server)

连接绑定通过后另有**一次只读轮次快照**（`turns`，建议性检查项）：`thread/list` 一页加对非 idle 线程的 `thread/read`。单次快照见到 `inProgress` **只说明存在进行中的轮次**，不得触发 `identity-mismatch`、搁浅结论、建议接管或中断——`identity-mismatch` 仅保留给真实的连接身份冲突（应答的 `codexHome` 或服务 PID 与记录不符）。无关联证据时 `turns` 落 `unverified`（`known: false`，`classification.kind='insufficient-evidence'`），明确列出缺少的三类信号（进展变化、审批状态、审批人在线状态）并输出保守提示（请先回原聊天确认进展或待处理审批，确认前请勿中断），正常连接下的 `overall` 保持 `shared-service-available`。只有可核验的关联证据才分别显示**正常执行**（`running`）、**等待你的审批**（`awaiting-approval`，需 `requestId`/`threadId`/`turnId` 关联到当前活跃轮次）或**可能已停滞**（`suspected-stall`，需跨时段有序区间 `fromAt < toAt` 的无进展证据**且**确认审批人不可达；保持 `unverified` 而非 `identity-mismatch`）。不增设超时猜测、后台采样或伪造审批状态；零活动且覆盖完整落 `shared-service-available`（`idle`），覆盖不全落 `unverified`（`incomplete-coverage`），扫描失败落 `unverified`（`scan-error`）。红线：诊断**绝不**创建、`thread/resume`、接管、审批或 `turn/interrupt`——resume 会把悬起审批请求投给诊断客户端，而会话库对服务端请求自动回 -32601，等于替用户取消审批。

## 只读红线（由构造保证）

不启动日常服务（唯一子进程是版本探针与加入已在运行服务的 per-client proxy 桥，均隐藏窗口）；不创建会话或线程、不发一轮、不消费额度（连接面只调只读方法白名单）；不改配置、不写状态根、不碰全局环境（唯一写入是调用者点名的 `--json` 输出文件与 `--sample` 的临时物化目录，跑完即删）；输出不含环境对象、代理变量、令牌，轮次读数只带线程 id、轮次计数与状态词，对话正文与路径在投影时即被丢弃；无法证明 GUI 渲染时绝不代替用户确认。

## 平台覆盖与测试

Windows 使用两台隔离共享服务验证实际连接、错误身份、版本漂移、旧记录、显式聊天中的禁用状态及宿主独立性。macOS 和 Linux 的验证范围为公共判定和样例记录。Windows 日常桌面的兼容性说明见 [桌面会话](desktop-session.md)。复跑命令见 [诊断说明](../diagnostics/README.md)。

## 打包接入

发布件包含整个 `diagnostics/` 目录，并使用包内的 `launcher/` 与 `mcp/desktop/`。默认状态根沿用共享启动器。安装后通过 `--state-root "<安装根>/state"` 指定本机安装状态目录。诊断快档已纳入 `npm test`，隔离真实 CLI 测试单独运行。[安装指南](../INSTALL.md)
