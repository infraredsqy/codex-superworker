# 从 Codex 把一个节点交给 Antigravity

Codex 的 `superworker` 工具通过本机 Antigravity SuperWorker 插件接单。两边使用同一个项目目录和记录库。无需 DSH 进程或中转节点。入口只负责派单，执行、审批和交单结算由 Antigravity 管理。

1. 先用 `hosts --models antigravity` 确认目标。给节点设置 `config set host antigravity --node <id>` 和 `config set model <id-or-route> --host antigravity --node <id>`。直接使用目录里的模型 ID，例如 `gemini-helium-high`，档位随 ID，不另传 effort。兼容带供应商前缀的既有路由，剥去前缀后必须唯一命中。
2. 检查 `cycle preflight <cycle>`，用 `hold <id> --cycle <cycle>` 认领，再用 `dispatch <cycle> --dry-run` 核对选中的节点。预演不会注册项目或开聊。
3. 用户授权一个节点后，调用 `dispatch <cycle>`，工具参数带 `authorize: { "node": "<id>" }`。只有一个经核验的本机 v1 门牌且目录确认模型时才继续。引擎认领成功后向同一门牌注册工作区并请求创建一次会话。注册可能把项目留在 Antigravity 的工作区列表中。此通道不使用 `--visible`。
4. 接单回执含会话 ID。等执行侧交单后用 `plan`、`dag info` 和节点报告核对结果。若创建请求发出后断线、回执错位或执行器未能确认会话 ID，保留待核对故障，停止再派。对照 Antigravity 的会话、节点交单和 `.superworker/meta/antigravity-dispatch-audit.jsonl` 核实。审计只记录关联字段和提示摘要，不保存门牌令牌或正文。执行端正常结算会清除故障。

入口不会自动重发、轮询或换模型。引擎的互斥只覆盖通过同一记录库认领同一节点的派单。
