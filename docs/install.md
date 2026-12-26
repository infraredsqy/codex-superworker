# 用户级安装、升级与卸载（install/，可逆交付）

从**独立打包产物**（`scripts/pack.mjs` 的输出，内含插件、启动器与安装器）安装到隔离的用户级环境：Codex 插件注册 + 共享桌面启动器 + 一个本安装自建的桌面入口。设计依据 [windows-launcher.md](../design/windows-launcher.md) 与 [desktop-launcher.md](desktop-launcher.md)；面向用户与安装 Agent 的统一指南是随发布件交付的 [AGENTS.md](../AGENTS.md)（入口路标）与 [INSTALL.md](../INSTALL.md)（唯一详细指南），本文是工程组件说明。

## 组成

| 文件 | 职责 |
| --- | --- |
| `install/install.mjs` | 安装器本体 + CLI：`preview / install / upgrade / uninstall / recover`（以及 Windows 显式选择的 `--after-exit` / `--reopen-shared` / `--reopen-only` 入口）。产物校验（sync-manifest 对照 + 全树逐文件 sha256 + 摘要指纹）、幂等重装、先验证再切换的升级（staging 拷贝摘要校验 → journal → rename 换装 → 注册刷新 → 清理）、切换中断恢复（按文件系统状态完成或回滚）、卸载所有权核验（漂移指名拒删、用户改动保留）、codex 插件/市场注册（真实 CLI 缝，快档可注入） |
| `install/after-exit.mjs` | Windows 用户级一次性退出后升级与可选共享入口重开编排器。复用现有 `previewInstall` / `upgradeProduct` / `recoverInstall` / `readInstallManifest` / `readLaunchPointer`；通过 `Win32_Process.Create`（`ShowWindow = 0`，父进程为 `WmiPrvSE`）脱离受管进程树与作业对象运行，单次收尾即退出。无强杀、无提权、无常驻、无自启动项或计划任务、绝不传 `--purge-drift`、不改原入口 |
| `install/platforms/win32.mjs` | Windows 入口：开始菜单 .lnk（WScript.Shell COM，pwsh 子进程隐藏）+ 隐藏启动 .vbs 包装；入口扫描分类（开始菜单 / 任务栏固定 / 用户自建如桌面） |
| `install/platforms/linux.mjs` | 样例形态：`~/.local/share/applications` 的 .desktop 入口，Exec 行按 freedesktop 引号规则生成并经启动器自身的 `parseDesktopExec` 回环自检；扫描用同一解析器判定引用 |
| `install/platforms/darwin.mjs` | 样例形态：`~/Applications/SuperWorker Desktop.app` 最小应用包（Info.plist + launch 脚本）；内容摘要比对判定入口是否仍为本安装所建 |

## 产物 → 安装布局（全部用户级，无需管理员）

```
<root>/app/                  打包产物整树及本机绑定（安装后不依赖产物位置或任何开发机目录）
<root>/config/launcher.json  启动器配置（platform、codexHome、入口信息；由安装时的 locateEntry 校验）
<root>/bin/                  入口辅助文件（win32: open-desktop.vbs 隐藏启动包装）
<root>/state/                启动器状态根（首启由启动器建私有目录并锁当前用户）
<root>/install-manifest.json 所有权台账：版本、产物摘要、app 树逐文件 sha256、所建入口形态、注册状态
<root>/switch-journal.json   仅升级换装瞬间存在；中断后由 recover 依此完成或回滚
```

入口形态按平台映射：`--entry-shortcut` 在 win32 指 .lnk、darwin 指 .app 包、linux 指 .desktop 文件；`--entry-chain '<json 数组>'` + `--entry-exe`（桌面可执行文件，管道对端校验必需）在所有平台一致，自定义启动链与标准入口同权。

安装时将本机状态根、Codex 配置目录和 CLI 绝对路径写入安装副本的 `mcp/desktop-binding.json`，供 Codex 缓存的插件定位本次启动记录。原始发布件拒收任何预置绑定。发布件摘要保持可重现，安装台账额外登记绑定文件的散列。升级先验证新发布件，再生成绑定，中断恢复同时核对发布件摘要与绑定散列。

Windows 原快捷方式校验保存目标、工作目录和参数摘要，直接引用的已识别脚本也按摘要复核。若启动脚本单独给桌面传递本地 HTTP 代理，安装时用 `--desktop-loopback-proxy` 启用桌面对端核验。只保存开关，代理值仅随当次服务进程生效。详见 [安装指南](../INSTALL.md)。

## 生命周期语义（硬规则）

- **预览先告知**：`preview` 零写入，列出将创建的文件/入口/注册、权限影响（用户级目录、状态目录 ACL、CODEX_HOME 注册）与全部具体阻断原因（产物校验失败、入口校验拒绝原样透传、codexHome 不存在、codex 可执行文件不可解析、根目录含陌生内容）；升级换装中断态（journal 在场）被识别为本安装自己的切换目录并指路先跑 `recover`，不误报为陌生内容。
- **原入口只读**：安装仅经启动器自身的 `locateEntry` 读取并校验原入口，拒绝绝不绕过；任何时刻不写原入口。
- **幂等重装**：同摘要重装 = 校验 app 树 + 修复缺失的本安装入口 + 复验注册，绝不复制入口；不同摘要的 install 明确拒绝并指路 `upgrade`。
- **升级先验证再切换**：换装前对 app 树用户自改内容与 install/uninstall 同口径——逐文件对照台账、指名拒绝，`--purge-drift` 显式同意后新构建才替换（返回 `purgedDrift`）。staging 拷贝摘要与产物一致才换装；换装由 journal 驱动，`SW_INSTALL_CRASH_AFTER=<step>`（测试注入钩子：verify-artifact / app-copy / entry / register / stage / verify-staged / journal / switch-old / switch-new / manifest / cleanup）真实杀进程后，下一次 `install/upgrade/uninstall/recover` 依文件系统状态（app/staging/backup 三者组合）**完成切换或回滚上一版**，无法解释的状态指名拒绝；无 journal 的孤儿 staging 仅在内容证实为本插件的完整构建拷贝时清理，其余 `staging-*`/backup 一律警示不动、交由陌生内容拒绝门指名。
- **卸载只动自有**：app 树逐文件对照台账，改动/多出/缺失指名拒绝（`--purge-drift` 为显式同意）；根下陌生内容同样拒删；所建入口仅当仍与台账一致才删，用户改过的入口保留并指名；其余引用本安装的入口（任务栏固定、桌面副本）按位置分类上报、永不删除；codex 侧移除本安装注册的**插件与市场**（市场仅在本安装自建时移除，预先存在的不动）。注册移除不可确认（remove 失败或 list 不可验证，left/unverified）时**产品根保留不删**——绝不留下指向已删目录的悬挂注册——整体失败退出，manualCommand 一并给出插件与市场移除命令；修复后重跑 `uninstall` 即完成（幂等）。
- **运行中不强杀**：卸载/升级遇到活启动器指针一律拒绝并给出 pid；陈旧指针（pid 已死）只作遗留数据随根清理并如实说明。

## 平台实测覆盖（勿以单测宣称原生桌面可用）

- **Windows（本机实测，installer-lab）**：真实打包产物 + 真实 codex CLI（`plugin marketplace add` / `plugin add` / `plugin list` / `plugin remove` / `plugin marketplace remove`，隔离 CODEX_HOME）+ 真实 .lnk 原入口（COM 读取校验）+ 真实开始菜单入口创建（COM 写入并回读比对）+ 注入中断（exit 70）+ CLI recover 完成换装 + 新版本重注册 + `plugin list` 读回 v0.1.0→9.8.8-next + 卸载后插件与市场均消失、原 .lnk 逐字节不变 + 卸载后重装。**待实机**：双击入口的真实启动链（wscript/vbs → node → 启动器 → 桌面）、Electron 单实例、任务栏/开始菜单的真实呈现。
- **macOS / Linux（样例形态测试）**：env 驱动的用户主目录下入口路径与内容形态、Exec 引号回环、创建/读取/删除；**原生桌面未验收**，启动器的作业对象等价物未交付（见 desktop-launcher.md 平台表）。

## Windows 一次性退出后升级与共享入口重开（`install/after-exit.mjs`）

仅在 Windows 上提供，且必须显式传入 `--after-exit` 启用；macOS / Linux 保持直接 `upgrade` 与零写入 `preview`，传入 `--after-exit`、`--reopen-shared` 或 `--reopen-only` 时以 `after-exit-unsupported` 明确拒绝并说明平台边界。

### 入口与参数（与直接 `upgrade` / 零写入 `preview` 完全兼容）

```pwsh
# 1. 零写入预览（可加 --after-exit 查看支持与模式边界）
node install/install.mjs preview --from "<新版发布件>" --root "<安装根>" --entry-shortcut "<原入口>" --entry-exe "<桌面可执行文件>" --codex-home "<codexHome>" --after-exit --json

# 2. 预检（不写文件、不拉起等待程序）
node install/install.mjs upgrade --from "<新版发布件>" --root "<安装根>" --entry-shortcut "<原入口>" --entry-exe "<桌面可执行文件>" --codex-home "<codexHome>" --after-exit --plan "<已审阅的 preview.json>" --desktop-pid <pid> --desktop-start <FileTimeUtc> --desktop-exe "<桌面可执行文件>" --state-dir "<根外临时目录>" --preflight-only --json

# 3. 正式一次性退出后升级（可选 --reopen-shared 或 --reopen-only）
node install/install.mjs upgrade --from "<新版发布件>" --root "<安装根>" ... --after-exit [--reopen-shared | --reopen-only] --plan "<preview.json>" --desktop-pid <pid> --desktop-start <FileTimeUtc> --desktop-exe "<桌面可执行文件>" --state-dir "<根外临时目录>" --json
```

常用参数：`--status-file`、`--trace-file`、`--lock-file`、`--diag-out`（默认放在 `--state-dir` 下，且 `--state-dir` 禁止位于 `<root>` 内）、`--wait-timeout-ms`（默认 20 分钟）、`--cleanup-timeout-ms`（默认 30 秒）、`--connect-timeout-ms`（默认 120 秒）。CLI 硬拒绝 `--after-exit --purge-drift` 与脱离 `--after-exit` 的 `--reopen-shared` / `--reopen-only`。

### 状态、四维结果与恢复口径

状态文件与 JSONL 事件流（`after-exit-status.json` / `after-exit-events.jsonl`）自动脱敏（剥离凭据 URL、`token=` 与代理环境变量值），不记录令牌、代理值或对话正文。每条记录把四项结果分开表达：

| 字段 | 取值 |
| --- | --- |
| `outcomes.install` | `upgraded` / `already-current` / `skipped` / `failed` / `not-run` |
| `outcomes.registration` | `registered` / `pending` / `skipped` / `failed` / `not-run` |
| `outcomes.reopen` | `opened-once` / `already-running` / `skipped` / `failed` / `not-run` |
| `outcomes.connection` | `shared-service-available` / `check-desktop` / `unverified` / `skipped` / `failed` / `not-run` |

终态与恢复指引：

- `completed` / `shared-connected`：升级（或 `reopen-only` 复核）、注册与可选重开+只读诊断（`diagnostics/diagnose.mjs --state-root <root>/state --expect shared --json <diagOut>`）完成；聊天可见仍须用户现场确认。
- `already-running`：退出清理期间或切换/重开前检测到人已重开或 CLI 在场；**保留现有窗口、绝不强杀、不再升级或二次打开**，`currentEntry` 明确区分 `normal-entry` / `shared-entry` / `cli-active`。
- `check-desktop`：已**只打开一次**自建共享入口，但诊断 `checks.connection.status` 非 `shared-service-available`；查看 `--diag-out`，勿盲目重复打开。
- `expired`：原桌面进程在 `--wait-timeout-ms` 内未退出；未做任何改动。
- `stopped`：覆盖重复触发锁已存在（`wx` 原子排他锁，不覆写不删除）、桌面身份变化（持有 OS 进程句柄校验 `StartTime.ToFileTimeUtc()` 与可执行路径）、预览后文件/计划变化、原桌面未完成退出、无活进程的陈旧锁/指针、注册刷新失败（`install=upgraded` 且 `registration=pending`，不自动重开，修好 CLI 后用同一 `--from` 与原参数重跑 `install`）及换装中断（存在 `switch-journal.json`，按提示运行 `node install/install.mjs recover --root "<root>" --json`）。

## 测试与复跑

```sh
# 快档（随 npm test）：状态机与所有权语义，codex/COM 缝注入，~10s（两文件并行）
node --test --test-force-exit tests/install/installer.test.mjs tests/install/installer-recovery.test.mjs
# 退出后升级与重开隔离测试（Windows 含真实 Win32_Process.Create 脱离受管进程树验证，~17s）
node --test --test-force-exit tests/install/after-exit.test.mjs
# 全档（Windows 实测，~11s，需本机 codex；SW_CODEX_EXE 可指定）
node --test --test-force-exit tests/install/installer-lab.test.mjs
```

快档覆盖发布件校验、默认目录、绑定、入口、安装、升级和卸载，含中断后绑定文件变更的拒绝用例。Windows 全档使用真实 CLI 和隔离快捷方式，核对缓存插件的绑定与安装副本一致，验证快捷方式参数变更会阻断重装与启动。

## 已知边界

- 入口创建的隐藏包装（.vbs / .app 脚本 / .desktop）指向安装时解析的 node 可执行文件与本安装路径；真实桌面的入口呈现与点击链路留待实机验收，不在本节点断言。
- 安装器不改用户 `config.toml` 的其他内容；注册只经 codex CLI 的官方子命令完成并在卸载时对称移除。
- 升级时若注册刷新失败（codex 不可用等），换装仍完成、台账标记 `pending`，重跑同产物 `install` 即修复；不留半换装根。
