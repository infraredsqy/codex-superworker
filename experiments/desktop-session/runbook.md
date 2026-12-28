# SuperWorker Lab 桌面验证

**先验证能否在发送前看见新聊天。** 一旦只看到输入框、没有唯一线程 ID、目标项目或模型档位不符，就停在草稿。不得靠发送第一条消息让它出现在侧栏。实测范围和空缺见[证据报告](evidence-report.md)。

## 10 日常窗口一次性重启实验，等待用户说“启动”

这是开发期的特定启动链实验。安装或升级请直接使用 [INSTALL.md](../../INSTALL.md)。

离线演练需要匹配实验版本的桌面、CLI、Node.js 和可从本目录解析的 Node 模块 `ws`（实验版本 8.22.0）。可用 `SW_CODEX_EXE` 指定 CLI，用 `SW_LAB_WS_MODULE` 指定已安装的 `ws` 模块绝对路径。日常窗口实验还要求已有同形的快捷方式和助手脚本。通过当前进程环境传入已核实的项目目录 `SW_LAB_WORKSPACE`、项目 ID `SW_LAB_PROJECT_ID`、助手目录 `SW_LAB_HELPER_DIR`、脚本摘要 `SW_LAB_VBS_SHA256` 与 `SW_LAB_PS_SHA256`、现有代理端口 `SW_LAB_PROXY_PORT`。从设置好这些变量的终端运行命令。不要为实验更改网络配置。

仅适用于实验记录中的版本与 dsh-superworker。先保存工作，结束其他正在运行的任务，实验期间不要开始正式工作。使用已登录的日常数据目录，创建成功会留下一个空聊天。实验是宿主通信验证，未安装插件或启用正式派单。

- 在本目录执行 .\Launch-Once.cmd check 可只读检查当前实例。执行 .\Launch-Once.cmd rehearse 使用临时目录、离线模型地址、真实 CLI 和模拟桌面，不启动桌面。
- 用户确认启动后，在日常 Codex 还开着时从上述终端运行 [Launch-Once.cmd](Launch-Once.cmd)。等到终端提示 Quit Codex，再从应用菜单或托盘彻底退出。保持终端开着，五分钟未退出会取消。不要自行再开一个 Codex。终端在原进程和服务退出后仅启动一次日常桌面。启动前若已出现新实例则停止。
- 实验入口读取桌面 Codex.lnk 的目标、参数和工作目录，调用原 VBS 与 PowerShell，保留实例检查、上游、代理启动和出口校验。原脚本放行、桌面请求连接后才启动共享服务，给后端单独传递相同代理环境。核对服务、账号可用性、项目和选型。只在单个桌面连接后尝试一次空白 Luna 低，标题为 SuperWorker - Luna 08 加随机尾码。不导航，不设置目标，不派单。没有确认用户界面可见之前不得发送。
- 重启后先核对侧栏标题、项目、当前聊天是否保持选中。再核对账号、模型、原生工具和插件是否可用。实际可见性由用户确认。启动器输出 IDLE 仅代表服务回读通过。实验结果在本次 %LOCALAPPDATA%\sw-<随机标识>\result.log，含进程号、线程 ID、标题和状态。预检阶段的错误只看终端。
- 若连接异常、原生工具缺失或停在欢迎页，直接结束实验。彻底退出本次 Codex，等终端结束后双击原桌面 Codex.lnk 打开。不要在实验窗口仍开着时关闭控制台。控制台异常退出会回收实验服务，此时也需完全退出再双击原桌面 Codex.lnk 打开。无须重装或修改长期设置。不要将此入口设为默认启动方式。

## 外部直接创建，保持当前会话

这是当前主验证路径。先在全新的临时用户目录和 `CODEX_HOME` 中测试，确认初始化回包所指的目录正确。隔离复现脚本保存在 B 节点的 `temp/b-preview-clear.py` 和 `temp/b-preview-rehearsal.py`。此实验使用独立的 `codex app-server --stdio`，正式插件和下方 P5 面板均无权写入真实会话。

1. 用 `project/list` 匹配唯一目标目录。创建持久会话时指定该项目、目录、Luna 低、禁止回退和只读沙箱。保存标题，再用 `thread/settings/update` 保存相同选型。先查明同一 ID 无轮次、无队列和目标。
2. 用 `thread/goal/set` 一次写入可公开显示的验证目标，显式传入 `status: "paused"` 和 `origin: "automatic"`。切勿先创建活动目标再暂停。核对状态和内容后立即 `thread/goal/clear`。清除目标后原文仍可能留在历史和预览中。
3. 创建进程退出后换新进程，核对同一 ID、标题、选型、目标项目和普通列表。确认无轮次、无队列和目标。需要现场验证时，核实侧栏中显示新标题，原聊天始终保持选中。不得打开链接、切回原聊天或用消息触发显示。
4. 单独记录桌面是否已加载、用户是否点开及停止证据。桌面最近列表接口命中也可能在界面上看不到。需要用户实时配合时，明确请用户暂停其他工作，说明时长和唯一标题，等用户准备好。把实际可见和允许启动分两次核实，任一不明均不发消息、不入队。以下面板和深链只作为早期对照，任何导航都不符合自动创建验收。

外部投递测试只选已确认可见、桌面已加载且空闲的会话。复核唯一标题、线程 ID、本机项目、工作目录、模型和档位，验证无轮次、排队和剩余目标。独立进程的已加载列表不能替代桌面状态。经单独授权后只投一次等待请求。若仍未接单，在约定时限内只撤回本次唯一标记的待处理项，复查队列和轮次，禁止重试。接单后请用户手停，核对同一轮中断、桌面空闲、队列和目标为空，再观察至少十秒有无续跑。

## 准备隔离环境

从实验所在工作树的仓库根目录运行，使用 Node 26+、本机 Codex CLI 和已确认来源的发布件。样本构建会执行随包引擎。记录发布件的来源提交，保留打包时的干净工作树和文件摘要。下面的 PowerShell 示例只向新目录打包，`$source` 应指向要验证的干净版本，不能把实验分支旧版本当成新发布件。

```powershell
$source = (git rev-parse --show-toplevel)
if (git -C $source status --porcelain) { throw '请选择干净的发布来源' }
git -C $source rev-parse HEAD
$out = Join-Path $source ('.tmp/release-' + [guid]::NewGuid().ToString('N'))
if (Test-Path -LiteralPath $out) { throw '输出目录必须是全新路径' }
node (Join-Path $source scripts/pack.mjs) --out $out --json
if ($LASTEXITCODE) { throw '打包失败' }
$exp = 'experiments/desktop-session'
node "$exp/desktop-session.mjs" --packed $out --check-env
if ($LASTEXITCODE) { throw '环境核对失败' }
$plan = node "$exp/desktop-session.mjs" --packed $out --prepare --json | ConvertFrom-Json
if ($LASTEXITCODE -or !$plan.iso) { throw '隔离准备失败' }
node "$exp/check-lab.mjs" $plan.iso
if ($LASTEXITCODE) { throw '隔离验收失败，请保留现场' }
```

- P1–P4 核对指定发布件的受管文件和整树摘要，复制原件，创建样本和专用配置目录。已有发布件可直接从设置 `$exp` 开始。不要把 `$out` 指向含已有内容的目录。
- P5 用独立 ID `superworker-lab@superworker-desktop-test` 安装第二份实验副本。保留原只读工具，另挂一个只返回静态资源的入口。Windows 下两个实验进程会检查父进程是否还在。安装、项目样本和临时线程都限定在隔离配置内。只允许内存线程，关闭模型回退，不启动模型轮次。脚本无权投送任务。
- 只在全新隔离目录运行一次 P5。输出中的 `details` 是本地市场详情链接，`entrypoint` 是面板入口。脚本只打印，不导航。离线测试在实验目录运行 `node --test *.test.mjs`。

## 人在桌面前再做

| 步骤 | 操作 | 怎样记录 |
| --- | --- | --- |
| D1 | 先确认桌面使用隔离配置并能看到 SuperWorker Lab。若未继承隔离环境、插件未加载或账号不可用，停下 | 记录桌面版本、隔离依据、入口是否出现。不得自动安装到默认配置或重启当前桌面 |
| D2 手动 | 在用户选定的项目新建草稿，手动预选模型和档位 | 记录未发消息时是否已有侧栏条目、可辨名称及唯一线程 |
| D3 插件 | 在面板入口打开实验，检查宿主声明。也可用下面的 `panel` 链接打开一个全新面板，核对 `panelMarker` 确实到达 | 缺能力、标记不符或收到其他导航就停止。明确同意后，用户勾选并点击一次。核对新草稿中的 B 标记，不能仅凭面板回执判定成功 |
| D4 外部 | 单独打开下面的 `url`，只预填 C 标记。无需插件 | 记录是否接手、目标目录和侧栏。此入口不带模型与档位 |
| D5 | 每次只观察一个入口，在侧栏中核对目标项目、聊天标题、唯一线程与选型 | 标记与线程 ID 分开记录。仅在草稿中出现标记不能通过。允许对已可见的空线程人工命名，须标记为人工接手 |
| D6–D7 | 用户现场确认以上各项后，另行授权一条限定时长的等待消息，在同一聊天亲手停止 | 记录谁发送、起止时间与中断状态。禁止执行真实工作、后台代跑、排队、重发或升级模型 |
| D8 | 对照桌面和独立只读采样，核实同一轮被中断、已空闲、无排队、无重新运行和自动推进 | 缺失项记未知。任何人工接手均单列，自动执行仍保持禁用 |

生成两条不同标记的链接。只有 `url` 含本机项目路径，`panel` 只将标记交给插件。打开前先逐项确认目标。

```powershell
node "$exp/draft-link.mjs" $targetWorkspace
```

D8 要求测试标记同时出现在标题和测试消息中。用与桌面相同、经计划验证的隔离目录，从**普通终端**运行。独立进程可能写入自身的日志和缓存。它只读指定线程，不连接默认用户配置。若两边项目 ID 不同，分别保留，不能拿桌面 ID 代入独立进程。仅在已知独立进程的项目 ID 时传 `--project-id`。

```powershell
node "$exp/stop-evidence.mjs" --thread $threadId --marker $marker --workspace $targetWorkspace --model $model --effort $effort --codex-home $plan.codexHome --timeout-ms 60000 --quiet-ms 10000
```

只采样最近一轮。任务开始后尽快运行，以便同时取得停止前的读数。晚启动看不到前态时如实记录。独立回读的配置、队列和观察窗口无法证明桌面实际采用的模型、实时状态或今后永不重启。来源不可用时也不要放宽隔离。

## 清理

C1 在退出实验并保留去敏证据后，从普通终端运行 `node "$exp/desktop-session.mjs" --teardown $plan.iso`。只清除该计划的隔离目录与同级归属记录，保留原发布件。若有文件占用，先关掉对应实验进程，再用同一计划重试。禁止把个人文件放入实验目录。

[插件扩展](https://developers.openai.com/plugins/build/extensions) · [面板链接](https://github.com/openai/mcp-extensions/blob/main/docs/spec.md#global-entrypoint) · [消息能力与草稿](https://github.com/openai/mcp-extensions/blob/main/docs/spec.md#prompt-target-and-send-behavior) · [桌面链接](https://learn.chatgpt.com/docs/reference/commands#deep-links)
