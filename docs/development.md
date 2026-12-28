# 开发与验证

以下命令在源码仓库根目录运行。安装用户请看 [INSTALL.md](../INSTALL.md)。开发前先读[三宿主设计原则](host-principles.md)。

## 只检出 Codex 仓库

准备 Node.js 26+、npm 和 Git。仓库包含已构建的运行时。下面这组命令不需要其他宿主的仓库。

```powershell
npm run verify
npm run test:desktop
npm run pack
node dist/codex-superworker/diagnostics/diagnose.mjs --sample win32
```

`verify` 将受管文件的大小与 SHA-256 和 [sync-manifest.json](../sync-manifest.json) 对照。`pack` 默认生成独立目录 `dist/codex-superworker`。自定义位置请用 `node scripts/pack.mjs --out <目录>`，选择新目录或仅含上次打包产物的目录。请保留隐藏的 `.agents/plugins/marketplace.json`。

## 同步共享代码

| 来源 | 本仓库中的生成物 |
| --- | --- |
| [DSH](https://github.com/infraredsqy/dsh-superworker) | `vendor/superworker-core/`、独立面板 JS 和 CSS、`skills/` |
| [Antigravity](https://github.com/infraredsqy/antigravity-superworker) | `mcp/shared/` 和 `vendor/superworker-ui/ui-theme.mjs` |

共享代码在对应源仓修改。先按 DSH 的开发说明准备依赖、构建 Core 和独立面板，再在 Codex 仓库检查差异。记录的上游版本和提交见同步清单。默认读取同级的两个仓库。若路径不同，在当前 PowerShell 会话中指定。

```powershell
$env:SW_UPSTREAM_DIR = 'C:/path/to/dsh-superworker'
$env:SW_MCP_UPSTREAM_DIR = 'C:/path/to/antigravity-superworker'
npm --prefix $env:SW_UPSTREAM_DIR run bundle:standalone-ui
node scripts/sync.mjs --check
```

确认要纳入上游改动后运行 `npm run sync`，查看差异，再跑 `node scripts/sync.mjs --check` 和 `npm run verify`。也可在开发环境使用 `$sync-codex`。命令行可指定 `--upstream` 和 `--mcp-upstream`，优先于环境变量。`--lang zh|en` 默认使用中文，检查时使用相同语言。`--root <目录>` 用于生成对照副本。

## 完整测试

准备好上游后运行以下命令。完整测试中的 Git 属性检查需要真实 Git 检出。

| 命令 | 覆盖范围 |
| --- | --- |
| `npm test` | 同步、MCP、规划、三端派发、诊断、安装与面板。使用临时工作区和替身 |
| `npm run test:panel` | 单跑面板测试，已包含在 `npm test` 中 |
| `npm run test:peers` | 临时共享台账上的三端六向接力 |
| `npm run test:install:after-exit` | Windows 一次性退出后升级与重开流程 |

另有隔离实验使用真实 CLI 和临时 `CODEX_HOME`。可用 `SW_CODEX_EXE` 指定 CLI。实验条件与可验证范围见[桌面启动器](desktop-launcher.md)、[安装器](install.md)、[诊断](../diagnostics/README.md)与[面板](panel.md#验证)。

```powershell
npm run test:desktop:lab
npm run test:diagnostics:lab
npm run test:install:lab
npm run test:installed
npm run test:panel:lab     # 需要本地 EXP3 样本，使用 SW_PANEL_EXP3_DIR 指定
npm run test:panel:render  # 还需要 Python、Playwright 和 Chrome
```

## 入口和调用

- `launcher/` 随桌面启停。`install/` 创建用户级共享入口和本机绑定。仅用 Codex CLI 注册本地插件会缺少这些步骤，完整安装按 [INSTALL.md](../INSTALL.md) 操作。
- `mcp/superworker-mcp.mjs` 暴露 `superworker` 工具。`mcp/cycle-advance.mjs` 按宿主路由派发，见 [DSH](dsh-dispatch.md)、[Antigravity](antigravity-dispatch.md) 和 [Codex](desktop-session.md)。`mcp/panel/` 为面板提供只向应用开放的工具。
- 调用 `superworker` 时把第一个词放在 `word`，子命令与参数依次放进 `args`，含空格的正文保留为一个参数。`cwd` 指定工作区绝对路径。`help: true` 返回帮助。

```json
{"word":"config","args":["describe","code","test_tier","doc_sync"],"cwd":"C:/path/to/project"}
```

`scripts/`、`tests/`、`experiments/`、`design/` 和 `package.json` 仅在源码仓库提供。发布件可脱离源码运行。
