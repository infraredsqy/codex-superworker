# 跨宿主选型

先查 `hosts`，再定向查 `hosts --models <host>`。不得猜测模型 ID，不群发查询。清单只能说明可发现。将宿主、模型、力度、预算影响、依赖与接力范围交用户确认，已有同范围授权可沿用。

用 `config set host <host> --node <id>`，再用 `config set model <id> --host <host> --node <id>`。指定 Codex 时另附 `--effort <档位>`，Antigravity 使用已含档位的完整模型 ID，DSH 使用它自己列出的模型。项目或管线默认值只用于同一宿主，下一节点读自己的配置。不得改写全局配置。

只读 `cycle preflight` 之后仍要核对每个节点的选型。目标缺失、门牌歧义或选型不符时报告并停止，不自动换宿主或更换模型。三方共享同一本工作区台账，任何一方都可以启动下一波。
