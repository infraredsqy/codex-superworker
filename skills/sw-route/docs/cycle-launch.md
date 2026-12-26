# 运行一条管线

1. 经 `superworker` 工具查看 `plan`，按用户批准的范围建线、建点、连边、写规格与选型。没有台账先停下，不自行初始化。
2. 核对依赖、模式、并发和每个宿主的费用，按[跨宿主指南](cross-host.md)确认选型。`cycle preflight` 和 `advance <cycle> --preview` 只读，不认领任务。
3. 用户同意整线运行后，传 `{"word":"advance","args":["<cycle>"],"authorize":{"cycle":"<cycle>"},"cwd":"<绝对工作区>"}`。Core 认领当前可运行的一波。执行宿主各自结算并推进，规划聊天可以退出。不要开启后台轮询。
4. 用户要求暂停或恢复时，用 `cycle pause <cycle>` 或 `cycle resume <cycle>`，各附 `authorize: {cycle}`。暂停不取消在途任务。恢复后先查计划，空闲时按授权推进一次。

只派一个已认领节点时，用 `dispatch <cycle>` 附 `authorize: {node}`。它只授权本次开聊。外部宿主按自身的管线规则接力，若不希望继续推进，先向用户说明并协调暂停。Codex 单独派发的本地任务收尾后停下。

Codex 两步桌面交付先建聊天。只有用户在共享桌面看见且明确同意后，才可在 Codex 端用 `dispatch <cycle> --visible` 附相同节点授权发送一轮。状态不明时先核对。
