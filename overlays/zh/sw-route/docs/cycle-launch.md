# 落线、校验与起跑（Codex 第一阶段适配）

> 本文件由同步脚本按 overlay 生成，替代上游同名文档中可执行的落线与起跑步骤；上游的只读语义仍保留在下方。

**Codex 第一阶段生产入口只读**：`cycle start` / `cycle create` / `cycle add`、`dag add`、`hold`、`dispatch`（真实派发）、`advance`、`config set` 等写入或派发词全部被入口拒绝。插件不会开会话、排队、占位或转发，也不得改用命令行、DSH、Antigravity 或后台服务绕过。

## 本阶段可做

- 只读查询：`cycle list`、`cycle current`、`cycle show <cycle> <node>`、`plan --cycle <line>`（读图：上游 / 就绪项 / 下一步 / 阻塞原因）、`dag list`、`dag info <id>`、`dag context <id>`、`dag search <regex>`。
- 选型校验与发现：`cycle preflight`（按解析宿主分组校验可达性、显式模型门禁、模型与思考档位）、`hosts` 与 `hosts --models <host>`（先发现可达宿主，再只向点名宿主定向查询模型，不群发拉取）。
- 无副作用预演：`dispatch <cycle> --dry-run`（已认领时给出候选节点与模型/思考档位路由；未认领时只解释下一步或无可派项；不认领、不落盘、不开会话）。
- 用户询问起跑、接力或交钥匙时：如实说明本阶段未开放写入、落线、起跑与交钥匙；不要声称已经起跑或正在运行。

## 上游只读语义（不可在本阶段执行）

- 落线（`cycle start` / `cycle create` 加 `cycle add`）只写记录、不开会话；默认线指针由 `cycle start` 写入，`cycle current` 的 `Node:` 只表示线当前握住的节点，不代表会话已经打开。
- 上游起跑有两条路径：默认 `advance --json` 按排名钉住可用槽位；点名节点则 `hold <node_id> --cycle <line>` 后 `dispatch <line>`。两者都会钉节点、落地 prompt / run 文档并交给执行器开会话。
- 上游若没有原生 opener 会返回 `spawn_error` 并给出「交钥匙」指令；本阶段没有这条路径：`advance` / `dispatch` 在入口即被拒绝，不写任何记录，也不开会话。
