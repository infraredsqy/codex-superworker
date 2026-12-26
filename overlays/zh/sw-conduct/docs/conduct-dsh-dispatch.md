# 宿主接力

每一棒由执行宿主交票、结算并调用自己的 Core。`plan` 和 `cycle show` 只读查看同一工作区的状态。规划聊天不负责监听、转发或代结算。

DSH 和 Antigravity 接受常规管线任务。Codex 只先建聊天，等用户本人看见并确认后再通过共享入口 `dispatch <cycle> --visible`，带 `authorize: {node}`。接单结果不能证明任务完成。
