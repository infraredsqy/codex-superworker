# 跨宿主与多模型路由（Codex 规划入口参考）

**本入口开放只读的宿主与模型发现、工作区内的选型写入、用户明确授权的单节点派发，以及在整线授权下跨宿主分波的受限推进；花名册写入保持关闭。** `hosts`（发现可达宿主）与 `hosts --models <host>`（只向点名宿主定向查询模型）可用；`config set` 可按 cwd 指定工作区的项目 / `--cycle <id>` / `--node <id>` 层写入宿主、模型与思考档位（`--global` 写用户主目录，一律拒绝）。授权派发按节点路由的宿主词分三条通道：`dsh`——`dispatch <cycle>` 带 `authorize` 载荷把单个已认领节点交本机 DSH 门牌接单；`antigravity`——同样授权交本机 Antigravity 插件，先查 `hosts --models antigravity`，显式选含档位的模型 ID，不另传 effort；`codex`（驱动宿主）——两步桌面交付，先建聊天并确认侧栏可见，再加 `--visible` 发送唯一一轮，由被派聊天凭交付令牌收尾（一次授权只覆盖这一个节点；接单回执之后，任务完成与否以执行侧的交单结算为准，回执不明保持待核对、绝不自动重发）。跨宿主的整线推进走授权路线：`cycle grant <cycle>` 的 `grant` 载荷逐节点点名宿主与模型（`dsh`/`antigravity`/`codex`，codex 须显式模型与思考档位），`advance <cycle>` 在绑定 `codex-planning-entry` 的有效授权内按依赖分波推进——`codex` 节点仍只建聊天，可见确认与 `--visible` 归用户；绑定桌面接力调度方的授权由那个调度方运行，预览的 `costOwner` 读数写明各宿主的费用归属。向其他宿主转发、借道、开聊或排队均不可用。选型校验用只读的 `cycle preflight`，派发与推进意向用无副作用的 `dispatch <cycle> --dry-run` 预演和 `advance <cycle> --preview` 只读预览；两者都不认领、不落盘、不开会话。宿主与模型清单只是规划读数，列得出模型不代表已具备执行能力。下文保留上游语义作为只读参考。

## 上游语义（只读参照；定向查询与门禁语义本入口已按只读方式提供）

- 上游先用 `hosts` 探测本机在线宿主与 `modelFormat`，再按需 `hosts --models <host>` 定向获取模型；禁止向全部宿主群发拉取，也禁止猜测模型 ID。
- `model` 按宿主分键合并，模型与可选思考强度绑定为一组；显式模型门禁默认开启，跨宿主派发未写模型会被 `model_required` 拒收。
- 离开当前宿主执行的节点或 cycle 必须事先取得用户明确批准，并在确认清单中列出「节点 / 线 → 目标宿主 → 模型名称与 ID」分配表以及配额/计费提示。
- 本入口的落点：选型旋钮可按工作区分层写入（`config set`），已有图与已有配置可读（`config get` / `config list` / `config describe`）；派发只有用户明确授权的单节点派发（`dsh`、`antigravity` 门牌 / `codex` 桌面两步交付），花名册写入不可用。
