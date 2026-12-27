---
name: sync-codex
description: 在 codex-superworker 源码仓检查并同步 DSH 的 Core、插件和技能，以及 Antigravity 的共享 MCP。适用于“同步上游”、检查三仓漂移、评估上游变化对 Codex 宿主的影响。
---

# 同步 Codex 插件

从 Codex 源码仓根目录运行。先读 [三宿主设计原则](../../../docs/host-principles.md)。本技能只维护源码，安装、升级或发布按用户另行委托的范围办理。

## 确认来源

检查三个工作树的 `git status --short --branch` 和 HEAD。默认上游为同级的 `../dsh-superworker` 和 `../antigravity-superworker`。自定义路径时，在当前进程设置 `SW_UPSTREAM_DIR` 与 `SW_MCP_UPSTREAM_DIR`，测试也会使用它们。

以现有 `sync-manifest.json` 的 `upstream.commit` 和 `mcpUpstream.commit` 为起点，分别查看 `git -C <仓库> log --oneline <起点>..HEAD` 和 `git -C <仓库> diff --stat <起点> HEAD`。上游有未提交内容时一并核对，清单里的 SHA 只代表 HEAD。历史已改写或缺少起点时，按文件和实际产物对比。用户只要求查漂移时，运行下方的只读检查并报告。

## 选择同步范围

- DSH 提供引擎、内置插件和同语言技能。Core 源码变化或构建产物缺失时，在 DSH 根运行 `pnpm --filter superworker-core build`。同步脚本读取本地构建产物。
- DSH 的独立面板构建产物 `lib/standalone-ui/superworker-ui.js` 与 `superworker-ui.css` 同步到 `vendor/superworker-ui/`。该目录是 git 忽略的构建输出：面板源码或构建脚本变化时，先在 DSH 根运行 `npm run bundle:standalone-ui` 再同步。同步脚本校验产物携带 Codex 可写面板标记（`notice.codex.workspace.title`），过期构建会被拒绝。
- Antigravity 提供 `mcp/shared/`。工具声明、参数映射、台账读写和 stdio 协议在该仓维护。两边入口各自负责工作区和派发。
- Antigravity 的 `sidecars/superworker/ui-theme.mjs` 主题桥作为单个可追溯文件随同步交付到 `vendor/superworker-ui/ui-theme.mjs`，不打进整套 sidecar；该文件按上游 git blob 规范化为 LF。
- 对照 DSH 的 `src/host/`、AG 的 `mcp/superworker-mcp.mjs` 与 `sidecars/superworker/`，只移植与 Codex 有关的变化。检查宿主间接口、工作树、选型和会话注记。保留 Codex 的桌面连接与权限继承。

## 生成与验证

1. 运行 `node scripts/sync.mjs --check --json` 和 `node scripts/verify.mjs`。前者比较两个上游，后者核对当前快照。先辨别上游变化与本地修改，保留用户工作。
2. 需要更新时运行 `npm run sync`。默认中文，其他语言用 `npm run sync -- --lang en`，检查也传相同语言。核对清单与 diff。生成目录由脚本写入，修复源文件后重新同步。如果本轮包含上游提交，提交后再生成最终清单。
3. 复跑 `node scripts/sync.mjs --check`、`npm run verify`、`npm test`，用 `node scripts/pack.mjs --out .tmp/sync-codex-pack` 验证独立打包。涉及宿主接力时跑 `npm run test:peers`，涉及桌面时跑 `npm run test:desktop`。改动过的上游也跑相关回归。
4. 报告两边的来源版本、自动同步与手工适配内容、跳过项和验证结果。区分隔离测试与日常安装上的实测。
