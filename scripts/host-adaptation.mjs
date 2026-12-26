/** Codex-specific instructions. Every patch requires a unique upstream anchor. */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
export const SUPPORTED_LANGS = ['en', 'zh']

const ZH_BANNER = "> **Codex 规划入口边界（本插件生产入口，优先于下文）**　管线读写只用 `superworker` 工具，传绝对工作区 `cwd`。先查 `plan`、`hosts`、`hosts --models <host>`。允许工作区内 `cycle create`、`dag add`、`dag depend`、`node docs`、`config set`、`hold`。其余写入以工具帮助为准。不得自行初始化、绕过工具、代替用户审批或扩大提交、推送、委派权限。用户同意管线后以 `authorize: {cycle}` 调用一次 `advance <cycle>`。单节点 `dispatch <cycle>` 仅用 `authorize: {node}`。新 Codex 聊天须用户看见并同意后才可 `--visible`。只有带交付令牌的执行聊天能对本节点 `handoff` 和 `settle`。管线节点结算时由宿主接力，禁止另发 `advance`。结果不明先核对，不轮询、不重发。"
const EN_BANNER = "> **Codex planning-entry boundary (overrides upstream instructions)** Use the `superworker` tool with absolute `cwd` for all pipeline actions. Check `plan`, `hosts` and `hosts --models <host>`. Workspace planning supports `cycle create`, `dag add`, `dag depend`, `node docs`, `config set` and `hold`. Check tool help for other writes. Never initialize, bypass the tool, approve on behalf of a user or assume permission to commit, push or delegate. With user approval call `advance <cycle>` once with `authorize: {cycle}`. Single-node `dispatch <cycle>` uses `authorize: {node}`. Two-step desktop delivery requires the user to see and confirm the chat before `--visible`. Only the receiving chat may use its delivery token for `handoff` and `settle`. The host relays a pipeline settlement. Never issue a second `advance`, poll or resend an uncertain delivery."

export const PATCHES = {
  zh: [
    {
      id: 'zh-route-step5', file: 'skills/sw-route/SKILL.md',
      find: "先看是否立刻起跑（默认起跑，除非用户说明「先别跑」）：\n- **立刻起跑（默认）**：**读 [`docs/cycle-launch.md`](docs/cycle-launch.md)**，严格按「落线 → 提交 → `plan` / `preflight` 校验 → 起跑 / 交钥匙」执行。\n- **暂不起跑**：跳过落线与起跑，完成下方提交并回报拓扑与提交 SHA。",
      replace: "先确认用户是否同意运行整条管线，见 [启动说明](docs/cycle-launch.md)。\n- **同意起跑**　核对依赖、宿主、模型、力度和并发，查看 `advance <cycle> --preview`，明确授权后调用一次 `advance <cycle>`。下一棒由执行宿主接力。\n- **仅规划**　回报拓扑和待确认项，停在预览。",
    },
    {
      id: 'zh-route-init', file: 'skills/sw-route/SKILL.md',
      find: "2. **冷启动初始化**：若当前工作区无 `.superworker/` 台账，先执行 `init`（工作区根目录有歧义时先向用户确认）。",
      replace: "2. **工作区检查**　没有 `.superworker/` 时停止并请用户确认工作区和初始化安排。",
    },
    {
      id: 'zh-route-landing', file: 'skills/sw-route/SKILL.md',
      find: "### 第四步：落地",
      replace: "### 第四步：落地\n\n> 通过 `dag add --cycle` 建点并归线，用 `dag depend` 连边，`node docs` 写规格。只做已批准的变更。",
    },
    {
      id: 'zh-conduct-relay', file: 'skills/sw-conduct/SKILL.md',
      find: "4. **只派一层 subagent**：你派出的 subagent 严禁继续往下派。管线接力通过宿主开启新会话完成——计划返回 `dispatch` 时你交票即止，由宿主开启下一棒。",
      replace: "4. **只派一层 subagent**　遵守委派权限。执行本节点，结算后由宿主接力。不得手动再派下一棒。",
    },
    {
      id: 'zh-conduct-close', file: 'skills/sw-conduct/SKILL.md',
      find: "按顺序执行以下 9 步（仅第 1、2 步并行）：",
      replace: "按顺序执行以下 9 步（仅第 1、2 步并行）：\n\n> Codex 交付消息指定节点与工作区。先完成核验及所需清理，再交票。第 6 步可能立即启动依赖节点。无法完成必要前置工作时说明阻塞，勿报告成功。",
    },
    {
      id: 'zh-conduct-commit', file: 'skills/sw-conduct/SKILL.md',
      find: "| 3. 提交 / 合回 | 按激活指南完成合回与提交；若无隔离分支要求且处于 git 仓库，直接提交（非 git 工作区跳过） |",
      replace: "| 3. 提交 / 合回 | 仅在用户许可和项目规则内操作，必要变更在交票前完成 |",
    },
    {
      id: 'zh-conduct-ticket', file: 'skills/sw-conduct/SKILL.md',
      find: "| 6. 关节点 | 仅 `[pipeline]` 派发执行：`handoff --form` → `handoff` → `settle`（详规见 [`docs/close-and-handoff.md`](docs/close-and-handoff.md)）；若激活指南要求 `settle` 后清理，务必在 `advance` 前完成 |",
      replace: "| 6. 关节点 | 执行聊天按[收尾指南](docs/close-and-handoff.md)带 `delivery` 先 `handoff`，再 `settle`。管线节点成功结算后由工具调用一次 Core |",
    },
    {
      id: 'zh-conduct-record', file: 'skills/sw-conduct/SKILL.md',
      find: "| 7. 提交记录 | 若存在 `.superworker/.git`，提交关节点产生的图、cycle 与交接单（否则记录留在本机） |",
      replace: "| 7. 提交记录 | 只按明确授权处理本节点记录，不纳入并发节点的修改 |",
    },
    {
      id: 'zh-conduct-push', file: 'skills/sw-conduct/SKILL.md',
      find: "| 8. Push | 若当前处于 git 仓库且存在远端，推送所有应推提交（遇冲突先还原现场再上报）；**全部推成功后才进入第 9 步** |",
      replace: "| 8. Push | 不自动推送，涉及发布或远端写入须另有授权 |",
    },
    {
      id: 'zh-conduct-result', file: 'skills/sw-conduct/SKILL.md',
      find: "| 9. 推进 | 执行 `advance --cycle <cycle> --json` 并按返回的 `action` 收手或提示（详规见 [`docs/close-and-handoff.md`](docs/close-and-handoff.md)） |",
      replace: "| 9. 推进 | 读取结算回执和下一步，禁止重复调用 `advance`。不明回执交人工核对 |",
    },
    {
      id: 'zh-conduct-manual', file: 'skills/sw-conduct/SKILL.md',
      find: "- **手动触发（无 `[pipeline]`）**：跳过第 6、9 步，完成提交推送并向用户汇报产物位置即可。",
      replace: "- **手动触发**　没有交付令牌时只汇报本次任务结果，跳过第 6、9 步。",
    },
    {
      id: 'zh-conduct-entry', file: 'skills/sw-conduct/SKILL.md',
      find: "先确认当前工作区在项目根（`.superworker/` 的父目录）；若 `.superworker/` 尚未初始化（缺 `.gitignore` 与 `.gitattributes`），先执行一次 `init`。",
      replace: "核对当前工作区和台账。若 `.superworker/` 缺失或初始化不完整，请报告并停止。",
    },
    {
      id: 'zh-conduct-order', file: 'skills/sw-conduct/docs/conduct-state.md',
      find: "**收尾顺序严格固定**：执行 `handoff`（写交接票）与 `settle`（关节点）之后，顺序锁定为 **`git commit` → `git push` → `advance`**。下一会话会在同一工作树启动并率先 `pull`；若工作树未提交干净，下一会话会拉取失败或读到半截状态。因此**推进管线永远是最后一步**。`settle` 本身不钉节点、不开会话，仅在阈值越界时向图插入维护节点；钉住与派发由独立的 `advance` 命令完成。将写票与收尾拆成两步，也是为了让「票已落盘、节点未收尾」的中间态稳定可观测，便于中断恢复。",
      replace: "**Codex 收尾顺序**　在交票前完成下游需要的产物、核验和已授权的同步。带交付令牌先 `handoff` 再 `settle`。管线节点成功结算后由工具调用一次 Core `advance`，执行聊天不要再调用。",
    },
    {
      id: 'zh-conduct-retry', file: 'skills/sw-conduct/docs/conduct-state.md',
      find: "**重跑节点的统一路径**：先执行 `cycle retry <cycle> <node>` 回卷交接票（若会话已死且 `started` 仍在盘上，加 `--drop` 一并清除认领），将节点放回就绪队列，再重新 `hold` 并 `advance`。历史判决逐条追加，工具只看当前持有关系。",
      replace: "**需要重跑**　先查目标会话和台账。当前工具没有回卷或强制撤销认领的入口。任务状态不明时不要改写记录或重派。",
    },
    {
      id: 'zh-conduct-fault', file: 'skills/sw-conduct/docs/conduct-state.md',
      find: "**链条断裂时的明确拒绝**：会话未写交接票即调 `settle` 会当场报 `nothing_to_settle`；派发失败则原样透传错误理由（面板展示给用户，自动接力仅记日志）。`started` 是唯一的「已启动」证据：未落盘时 `plan` 仍视为待派发；已落盘但会话确已死亡时，必须先用 `cycle retry <cycle> <node> --drop` 撤销认领，再按正常流程重钉与推进，严禁强行重复派发。",
      replace: "**中断恢复**　缺交接单时结算会被拒绝。若缺少 `started` 且存在待核对记录，仍可能已开会话。把接单结果与结算状态分别报告，核对后再决定如何恢复。",
    },
    {
      id: 'zh-conduct-sync', file: 'skills/sw-conduct/docs/git-and-worktree.md',
      find: "`git push` 被拒时先 `git pull --rebase` 再推；冲突交用户。若推送卡死，停手告知用户：修好推送后执行 `advance --cycle <cycle>` 即可（节点已 `settle`，无需重收）。",
      replace: "只有在授权时才可推送。下游任务依赖的同步失败时，先报告阻塞并协调暂停，不发起新一波。",
    },
    {
      id: 'zh-conduct-cleanup', file: 'skills/sw-conduct/docs/git-and-worktree.md',
      find: "4. **`settle` 之后再清理**（收尾第 6 步）：settle 成功、失败或中止都一样，清理之前不要跑 `advance`：",
      replace: "4. **需要在结算后清理工作树时**，先协调暂停该线并确认暂停生效。执行完清理再交用户确认恢复。",
    },
    {
      id: 'zh-route-commit', file: 'skills/sw-route/SKILL.md',
      find: "**提交**：仅提交「现在就做」的项目产物（`docs:` / `style:` / `chore:`）。`.superworker/` 属本机台账（`init` 已写入 `info/exclude`），绝不 `git add` 进项目仓库；记录历史使用 `.superworker/.git`。",
      replace: "**提交范围**　仅处理用户已授权的产物。`.superworker/` 属本机台账，不纳入项目仓库。",
    },
  ],
  en: [
    {
      id: 'en-route-step5', file: 'skills/sw-route/SKILL.md',
      find: "Check whether to run immediately (default unless the user says \"not yet\"):\n- **Run immediately (default)**: **read [`docs/cycle-launch.md`](docs/cycle-launch.md)** and follow its exact order—land cycle → commit → verify `plan` / `preflight` → start / hand over keys.\n- **Not running now**: skip landing and launching; make the commit below and report the SHA and topology.",
      replace: "Check user consent for the full cycle. See [launch instructions](docs/cycle-launch.md).\n- **Approved** Check dependencies, host selections, models, effort and concurrency. Review `advance <cycle> --preview` and invoke `advance <cycle>` once. Each execution host handles its own relay.\n- **Planning only** Stop after preview and report open choices.",
    },
    {
      id: 'en-conduct-relay', file: 'skills/sw-conduct/SKILL.md',
      find: "4. **One layer of subagents only**: subagents you dispatch must never dispatch further subagents. Pipeline continuation happens via new sessions opened by the host—when the plan returns `dispatch`, hand off and stop.",
      replace: "4. **One layer of subagents only** Stay within delegated permissions. Finish this node and leave relay to the host.",
    },
    {
      id: 'en-conduct-close', file: 'skills/sw-conduct/SKILL.md',
      find: "Execute these 9 steps in order (only Steps 1 and 2 run in parallel):",
      replace: "Execute these 9 steps in order (only Steps 1 and 2 run in parallel):\n\n> The delivery identifies the node and workspace. Finish validation and required cleanup before filing the ticket. Step 6 can immediately start dependent work. Report blockers honestly.",
    },
    {
      id: 'en-conduct-ticket', file: 'skills/sw-conduct/SKILL.md',
      find: "| 6. Close node | Pipeline (`[pipeline]`) only: `handoff --form` → `handoff` → `settle` (see [`docs/close-and-handoff.md`](docs/close-and-handoff.md)); complete any post-`settle` cleanup required by active guides before running `advance` |",
      replace: "| 6. Close node | Use `delivery` with `handoff` then `settle` per the [close guide](docs/close-and-handoff.md). The tool relays a pipeline node once after successful settlement |",
    },
    {
      id: 'en-conduct-result', file: 'skills/sw-conduct/SKILL.md',
      find: "| 9. Advance | Run `advance --cycle <cycle> --json` and follow its `action` (see [`docs/close-and-handoff.md`](docs/close-and-handoff.md)) |",
      replace: "| 9. Advance | Inspect the result. Never advance again. Reconcile uncertain receipts with the user |",
    },
    {
      id: 'en-conduct-commit', file: 'skills/sw-conduct/SKILL.md',
      find: "| 3. Commit / integrate | Follow active guides for merge-back and commit; if no isolation branch is active and inside a git repo, commit directly (skip for non-git workspaces) |",
      replace: "| 3. Commit / integrate | Complete authorized work before handing off |",
    },
    {
      id: 'en-conduct-record', file: 'skills/sw-conduct/SKILL.md',
      find: "| 7. Commit records | If `.superworker/.git` exists, commit close-generated graph, cycle, and handoff records (otherwise records stay on this machine) |",
      replace: "| 7. Commit records | Only include authorized records of this node |",
    },
    {
      id: 'en-conduct-push', file: 'skills/sw-conduct/SKILL.md',
      find: "| 8. Push | If in a git repo with a remote, push all pending commits (restore clean state and escalate on conflict); **all pushes must succeed before Step 9** |",
      replace: "| 8. Push | Remote writes require explicit authorization |",
    },
    {
      id: 'en-conduct-manual', file: 'skills/sw-conduct/SKILL.md',
      find: "- **Manual invocation (no `[pipeline]`)**: skip Steps 6 and 9; commit/push as applicable and report deliverable locations to the user.",
      replace: "- **Manual invocation** Without a delivery token skip Steps 6 and 9 and report the result.",
    },
    {
      id: 'en-conduct-entry', file: 'skills/sw-conduct/SKILL.md',
      find: "Confirm the workspace is at the project root (parent of `.superworker/`). If `.superworker/` is uninitialized (missing `.gitignore` and `.gitattributes`), run `init` once first.",
      replace: "Confirm the workspace and its ledger. If `.superworker/` is missing or incomplete, stop and report.",
    },
    {
      id: 'en-conduct-order', file: 'skills/sw-conduct/docs/conduct-state.md',
      find: "**Close-out order is strictly fixed**: After `handoff` (writes the ticket) and `settle` (closes the node), the required sequence is **`git commit` → `git push` → `advance`**. The next session boots in the same working tree and pulls first; an uncommitted tree causes pull failures or partial reads. Therefore **advancing the cycle is always the final step**. `settle` itself never pins nodes or launches sessions—on threshold breach it only inserts maintenance nodes ahead of the next candidate, leaving pinning and dispatch to `advance`. Splitting `handoff` and `settle` also makes the intermediate state (\"ticket on disk, node not yet settled\") stable and inspectable if the chain breaks midway.",
      replace: "**Codex close order** Finish downstream artifacts, checks and authorized synchronization before filing the ticket. Use the delivery token for `handoff` then `settle`. The tool calls Core `advance` once on successful pipeline settlement. Do not call it again.",
    },
    {
      id: 'en-conduct-retry', file: 'skills/sw-conduct/docs/conduct-state.md',
      find: "**Unified retry path**: Roll back the ticket via `cycle retry <cycle> <node>` (add `--drop` if the session died while `started` remains on disk to clear the claim too), return the node to ready, re-pin with `hold`, and run `advance`. Verdicts append sequentially—the engine checks only current ownership.",
      replace: "**Retries** Inspect the target session and ledger first. This tool cannot rewind work or force-release claims. Preserve records and do not resend uncertain work.",
    },
    {
      id: 'en-conduct-fault', file: 'skills/sw-conduct/docs/conduct-state.md',
      find: "**Broken chains fail loudly**: Calling `settle` without a ticket fails immediately with `nothing_to_settle`; dispatch failures propagate their exact reason (shown in the panel UI or logged by auto-relay). `started` is the sole proof that a session opened: if absent, `plan` treats the cell as dispatchable; if present for a dead session, clear it first with `cycle retry <cycle> <node> --drop`, then re-hold and `advance`—never force a duplicate dispatch.",
      replace: "**Recovery** Settlement requires a ticket. A missing `started` marker together with an unresolved receipt may indicate a live session. Report acceptance and settlement separately and reconcile them before recovery.",
    },
    {
      id: 'en-conduct-sync', file: 'skills/sw-conduct/docs/git-and-worktree.md',
      find: "If `git push` is rejected, run `git pull --rebase` and push again; escalate conflicts to the user. If push remains blocked, stop and tell the user that once push is fixed they can resume with `advance --cycle <cycle>` (the node is already settled).",
      replace: "Push only with permission. If required synchronization fails, report the blocker and coordinate a pause before any further dispatch.",
    },
    {
      id: 'en-conduct-cleanup', file: 'skills/sw-conduct/docs/git-and-worktree.md',
      find: "4. **Clean up after `settle`** (close Step 6): settle succeeds, fails, or is stopped — the cleanup is the same, and `advance` must not run before it:",
      replace: "4. **When worktree cleanup must follow settlement**, arrange and verify a pause before settling. Confirm resumption with the user after cleanup.",
    },
    {
      id: 'en-route-commit', file: 'skills/sw-route/SKILL.md',
      find: "**Commit**: only commit \"do it now\" project outputs (`docs:` / `style:` / `chore:`). `.superworker/` is a local ledger (`init` adds it to `info/exclude`)—never `git add` it into the project repo; use `.superworker/.git` for ledger history.",
      replace: "**Commit scope** Include only approved project artifacts. Keep the local `.superworker/` ledger outside the project repository.",
    },
    {
      id: 'en-route-init', file: 'skills/sw-route/SKILL.md',
      find: "2. **Cold-start initialization**: if `.superworker/` is missing, run `init` first (confirm the workspace root with the user first if a subfolder is ambiguous).",
      replace: "2. **Check the workspace** If `.superworker/` is missing, stop and ask the user to confirm the workspace and initialization arrangements.",
    },
  ],
}

export function bannerFor(lang) {
  if (lang === 'zh') return ZH_BANNER
  if (lang === 'en') return EN_BANNER
  throw new Error(`unsupported skill language: ${lang} (expected en or zh)`)
}

export function patchesFor(lang) {
  const patches = PATCHES[lang]
  if (patches === undefined) throw new Error(`unsupported skill language: ${lang} (expected en or zh)`)
  return patches
}

/** Every file under `overlays/<lang>/`, keyed by its slash-separated path relative to that dir. */
export function readReplacements(lang, repoRoot = REPO_ROOT) {
  if (!SUPPORTED_LANGS.includes(lang)) throw new Error(`unsupported skill language: ${lang} (expected ${SUPPORTED_LANGS.join(' or ')})`)
  const root = join(repoRoot, 'overlays', lang)
  if (!existsSync(root) || !statSync(root).isDirectory()) {
    throw new Error(`overlay directory not found for language ${lang}: ${root}`)
  }
  const out = new Map()
  const walk = (dir) => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const entry of entries) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.isFile()) {
        const rel = relative(root, full).split(sep).join('/')
        out.set(rel, { sourcePath: full, relativeSource: `overlays/${lang}/${rel}`, bytes: readFileSync(full) })
      }
    }
  }
  walk(root)
  return out
}

/** Insert a banner right after the SKILL.md YAML frontmatter closes. */
export function insertAfterFrontmatter(text, banner, label = 'SKILL.md') {
  if (!text.startsWith('---\n')) throw new Error(`${label}: missing opening frontmatter fence`)
  const close = text.indexOf('\n---\n', 4)
  if (close < 0) throw new Error(`${label}: missing closing frontmatter fence`)
  const insertAt = close + '\n---\n'.length
  return `${text.slice(0, insertAt)}\n${banner}\n${text.slice(insertAt)}`
}
