# Codex 桌面派发权限继承

SuperWorker 在创建 Codex 聊天时读取当前账号为**本机新聊天**保存的权限选择。本机派单、DSH 入站和 Antigravity 入站共用此行为。改变选择后，下一次派发会重新读取。其他宿主及节点请求不能指定 Codex 的权限。

如果手动新聊天显示「完全访问」，派发聊天却显示「自定义」，可以在空白新聊天的权限菜单中明确选择自己需要的模式，不必发送消息。单独修改一条已有聊天的权限，可能只影响该聊天。已出现的审批请求仍需在原聊天中处理。

## 生效顺序

1. 使用实际执行目录读取项目配置，关联工作树用自己的目录。若项目明确设置权限或审批策略，保留共享服务解析出的配置。
2. 使用共享服务当前账号对应的桌面偏好。遇到账号不匹配、偏好冲突、自定义模式或无法读取的桌面状态，省略建聊权限字段。派发照常进行。
3. 若当前账号没有保存选择，但明确配置了 `default_permissions = ":danger-full-access"`，且审批策略和审核者没有冲突，则沿用这个完整预设。单独的 `sandbox_mode = "danger-full-access"` 只描述沙盒范围，无法据此推断审批选择。
4. 检查该目录可用的权限档案和宿主管理要求。预设不适用、模型要求特定审核或 Windows 沙盒尚未就绪时，交由服务处理。

## 建聊参数

| 桌面选择 | `permissions` | `approvalPolicy` | `approvalsReviewer` |
| --- | --- | --- | --- |
| 完全访问 | `:danger-full-access` | `never` | `user` |
| 请求审批 | `:workspace` | `on-request` | `user` |
| 自动审核 | `:workspace` | `on-request` | `guardian_subagent` |
| 只读 | `:read-only` | `on-request` | `user` |
| 自定义命名档案 | 可用的档案 ID | 省略 | 省略 |

只在 `thread/start` 传入以上字段。`thread/settings/update` 只固定显式选型，`turn/start` 继承聊天权限。插件不改配置文件、桌面偏好或已有聊天，不代替用户处理审批。

## 兼容性与验证

当前实现依据 Windows 桌面 `26.1218.6710.0` 和 `codex-cli 0.180.0-alpha.5.1`。共享服务的 `config/read` 和 `permissionProfile/list` 分别提供工作区配置和可选档案，均不返回输入框的最终选择。

`mcp/desktop/permissions.mjs` 从本次连接确认的 `CODEX_HOME` 只读打开 `.codex-global-state.sqlite`。它使用 `account/read` 的当前用户和账号核对桌面分区，在一次查询中读取 `permission-selection-by-host-id:local`、旧版 `agent-mode-by-host-id` 和 `config-derived-agent-mode-by-host-id`。旧菜单的配置推导值不算用户显式选择。该数据库属于桌面内部实现，升级桌面后需复测。

`npm run test:desktop` 覆盖偏好切换、账号隔离、管理约束及入站参数。`npm run test:desktop:lab` 在临时配置和真实 App Server 中，以模拟的账号、桌面偏好、Windows 就绪状态及模型验证首轮权限、SuperWorker 工具调用和项目只读策略。原生 GUI 的显示与交互需要单独验收。
