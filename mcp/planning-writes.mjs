/**
 * The planning-side node-document helper: the one write the single MCP tool performs itself,
 * because the shared engine has no word for it. Upstream, the routing skill writes each node's
 * `intention.md` / `spec.md` straight after `dag add --from-file` returns the fresh ids; a Codex
 * host has only the one audited tool, so the same step runs through it as
 * `{ word: "node", args: ["docs"], cwd, docs: { <nodeId>: { intention?, spec? } } }`.
 *
 * The write is a planning-surface write with the same guarantees as the engine words behind it:
 * it only ever touches `.superworker/nodes/<id>/` under the project root the caller's `cwd`
 * resolves to, it only accepts nodes that exist on the graph and have not started (not held by
 * any line, walked in no line's path, not completed — the same seam `dag split` refuses past), a
 * payload naming one unknown or started node refuses the whole call before a byte moves, and
 * nothing here opens a session, claims a node or dispatches anything.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/** The two node documents a docs entry may carry; any other key is a typo the call refuses for. */
const DOC_FIELDS = Object.freeze(['intention', 'spec'])

/**
 * Validate one raw `docs` tool argument. Returns `{ ok: false, error }` for anything but a plain
 * object mapping node ids to plain objects whose only optional keys are `intention` / `spec`
 * holding non-empty strings; on success returns the entries in payload order.
 */
export function validateDocsPayload(docs) {
  if (docs === null || typeof docs !== 'object' || Array.isArray(docs)) {
    return { ok: false, error: 'docs must be a JSON object mapping node ids to { intention?, spec? }' }
  }
  const ids = Object.keys(docs)
  if (ids.length === 0) {
    return { ok: false, error: 'docs must name at least one node id (an empty payload writes nothing)' }
  }
  const entries = []
  for (const id of ids) {
    if (typeof id !== 'string' || id.trim() === '') {
      return { ok: false, error: 'every docs key must be a non-empty node id string' }
    }
    const body = docs[id]
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
      return { ok: false, error: `docs["${id}"] must be an object with optional "intention" and "spec" string fields` }
    }
    for (const key of Object.keys(body)) {
      if (!DOC_FIELDS.includes(key)) {
        return { ok: false, error: `docs["${id}"] carries unknown field "${key}" (allowed: ${DOC_FIELDS.join(', ')})` }
      }
    }
    const entry = { id }
    for (const field of DOC_FIELDS) {
      const value = body[field]
      if (value === undefined) continue
      if (typeof value !== 'string' || value.trim() === '') {
        return { ok: false, error: `docs["${id}"].${field} must be a non-empty string` }
      }
      entry[field] = value
    }
    if (entry.intention === undefined && entry.spec === undefined) {
      return { ok: false, error: `docs["${id}"] carries no document: give "intention", "spec", or both` }
    }
    entries.push(entry)
  }
  return { ok: true, entries }
}

/** Read a JSON file, folding an unreadable or non-object record into one refusal for the call. */
function readJsonObject(path, label) {
  let parsed
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    return { ok: false, error: `cannot read the ${label} record at ${path}: ${error?.message ?? String(error)}` }
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: `the ${label} record at ${path} is not a JSON object` }
  }
  return { ok: true, value: parsed }
}

/** The ids one line holds right now, reading both on-disk holding shapes ({id} items and bare ids). */
function holdingIdsOf(record) {
  const holding = record.holding
  if (!Array.isArray(holding)) return []
  return holding.flatMap((item) => {
    if (typeof item === 'string') return [item]
    if (item !== null && typeof item === 'object' && typeof item.id === 'string') return [item.id]
    return []
  })
}

/** The node ids one line's path already walked (a step is `{ node: <id> }`). */
function walkedIdsOf(record) {
  const path = record.path
  if (!Array.isArray(path)) return []
  return path.flatMap((step) => (step !== null && typeof step === 'object' && typeof step.node === 'string' ? [step.node] : []))
}

/**
 * Resolve one raw id against the graph: the exact key wins, otherwise a unique prefix resolves
 * the way the engine's own id reading does; zero or several matches refuse.
 */
function resolveNodeId(rawId, nodes) {
  if (Object.hasOwn(nodes, rawId)) return { ok: true, id: rawId }
  const matches = Object.keys(nodes).filter((key) => key.startsWith(rawId))
  if (matches.length === 1) return { ok: true, id: matches[0] }
  if (matches.length === 0) return { ok: false, error: `node "${rawId}" is not on this workspace's graph; run dag list to see the ids, and pass the full id dag add returned` }
  return { ok: false, error: `node "${rawId}" is ambiguous: it prefixes ${matches.slice(0, 4).join(', ')}${matches.length > 4 ? `, and ${matches.length - 4} more` : ''}` }
}

/**
 * Run one `node docs` call against an already-resolved project root. Every entry is validated and
 * gated before the first byte lands; the answer text reports each document with its absolute path
 * and byte count. Returns `{ ok: true, text }` or `{ ok: false, error }` (the caller turns an
 * error into a tool error that states nothing was written).
 */
export function runNodeDocs({ projectRoot, docs }) {
  const validated = validateDocsPayload(docs)
  if (!validated.ok) return validated
  const recordDir = join(projectRoot, '.superworker')
  const ideas = readJsonObject(join(recordDir, 'ideas.json'), 'graph (ideas.json)')
  if (!ideas.ok) return ideas
  const nodes = ideas.value.nodes
  if (nodes === null || typeof nodes !== 'object' || Array.isArray(nodes)) {
    return { ok: false, error: `the graph record at ${join(recordDir, 'ideas.json')} carries no nodes table` }
  }
  const state = readJsonObject(join(recordDir, 'state.json'), 'line (state.json)')
  if (!state.ok) return state
  const cycles = Array.isArray(state.value.cycles) ? state.value.cycles : []

  // Gate every entry first: node present, not completed, held by no line, walked in no path —
  // the same "not started yet" seam the engine's own graph surgeries refuse past. One bad entry
  // refuses the whole call, so a batch of documents lands whole or not at all.
  const resolved = []
  for (const entry of validated.entries) {
    const target = resolveNodeId(entry.id, nodes)
    if (!target.ok) return target
    const record = nodes[target.id]
    const status = typeof record?.status === 'string' && record.status !== '' ? record.status : 'todo'
    if (status === 'completed') {
      return { ok: false, error: `node ${target.id} is already delivered (status=completed); its planning documents are history and this entry refuses to rewrite them` }
    }
    for (const cycle of cycles) {
      if (!(cycle !== null && typeof cycle === 'object')) continue
      const cycleId = typeof cycle.id === 'string' ? cycle.id : '(unknown line)'
      if (holdingIdsOf(cycle).includes(target.id)) {
        return { ok: false, error: `node ${target.id} is held by cycle "${cycleId}" right now: the work is in hand, so its planning documents refuse to change under the worker` }
      }
      if (walkedIdsOf(cycle).includes(target.id)) {
        return { ok: false, error: `node ${target.id} has already been walked in cycle "${cycleId}"'s path; its planning documents refuse to change after the fact` }
      }
    }
    resolved.push({ ...entry, id: target.id })
  }

  // Nothing refused: write the documents, one UTF-8 file per provided field.
  const lines = []
  let documents = 0
  for (const entry of resolved) {
    const nodeDir = join(recordDir, 'nodes', entry.id)
    for (const field of DOC_FIELDS) {
      const body = entry[field]
      if (body === undefined) continue
      const target = join(nodeDir, `${field}.md`)
      const existed = existsSync(target)
      try {
        mkdirSync(nodeDir, { recursive: true })
        writeFileSync(target, body, 'utf8')
      } catch (error) {
        return { ok: false, error: `writing ${target} failed after ${documents} document(s) already landed: ${error?.message ?? String(error)}` }
      }
      documents += 1
      lines.push(`- ${entry.id} ${field}.md -> ${target} (${Buffer.byteLength(body, 'utf8')} bytes, ${existed ? 'updated' : 'created'})`)
    }
  }
  const text = [
    `node docs: wrote ${documents} document(s) for ${resolved.length} node(s)`,
    ...lines,
    'planning documents only: nothing was claimed, no session was opened, nothing was dispatched',
  ].join('\n')
  return { ok: true, text }
}

/** The plugin-authored usage page for `node` / `node docs` (the engine has no word here). */
export function nodeHelpText(language = 'zh') {
  if (typeof language === 'string' && language.toLowerCase().startsWith('en')) {
    return [
      'usage: node docs  (with the tool\'s `docs` field)',
      '',
      'Write the planning documents of graph nodes: `docs` maps node id -> { "intention"?, "spec"? },',
      'each a non-empty markdown body written to `.superworker/nodes/<id>/intention.md` / `spec.md`.',
      'Every named node must exist on the graph and not have started yet (todo or shelved, held by no',
      'line, walked in no line\'s path, not completed); one bad id or one bad field refuses the whole',
      'call before a byte moves. The write stays inside the workspace passed in `cwd`; `--project` may',
      'only repeat that workspace. Run it right after `dag add --from-file` returns the fresh ids.',
      'This word is the Codex plugin\'s own planning helper: the bundled upstream engine has no `node`',
      'word, so the page above is the whole truth — there is no upstream reference below.',
      'Planning documents only: nothing is claimed, no session is opened, nothing is dispatched.',
    ].join('\n')
  }
  return [
    'usage: node docs（配合工具的 `docs` 字段使用）',
    '',
    '写入图节点的规划文档：`docs` 以节点 id 为键，值为 { "intention"?, "spec"? }，两个字段都是',
    '非空 Markdown 正文，分别落到 `.superworker/nodes/<id>/intention.md` 与 `spec.md`。',
    '每个点名的节点必须已在图上且尚未开跑（todo 或 shelved，未被任何线认领、未走过任何线的',
    'path、未交付）；一个坏 id 或一个坏字段会在落盘前拒绝整次调用。写入只作用于 `cwd` 指定的',
    '工作区；`--project` 只能重复该工作区。通常紧跟 `dag add --from-file` 返回的新 id 一起调用。',
    '本词是 Codex 插件自己的规划辅助词：随包上游引擎没有 `node` 词，本页即全部语义，下方没有',
    '上游参考可附。只写规划文档：不认领、不开会话、不派发。',
  ].join('\n')
}

/** The plugin-authored usage page for the restricted whole-line advance faces (`advance`). */
export function advanceHelpText(language = 'zh') {
  if (typeof language === 'string' && language.toLowerCase().startsWith('en')) {
    return [
      'usage: advance <cycle> [--preview] [--stop] [--json]',
      'External waves require execute-only-v1. A manual-handoff refusal opens no session on that door.',
      '',
      'The restricted whole-line advance faces of this entry, built on the cycle-advance module',
      '(docs/cycle-advance-contract.md). They are NOT the upstream engine\'s unlimited advance:',
      'every wave runs only inside one explicit whole-line authorization ("cycle grant") that names',
      'every node\'s host/model(/effort), a concurrency ceiling and stop semantics.',
      '',
      '  advance <cycle> --preview   strictly read-only: what one authorized wave would do right',
      '                              now (scope, concurrency, budget, cost owner, the Codex human',
      '                              gate, pending checks and every blocking reason). Writes nothing.',
      '  advance <cycle>             run exactly one authorized wave: pin/dispatch the planned',
      '                              nodes per dependencies and the grant. Needs an active grant',
      '                              bound to this entry\'s dispatcher (codex-planning-entry);',
      '                              receipts are acceptance only, a pending-check stops the line,',
      '                              and nothing auto-continues — each wave is one explicit call.',
      '  advance <cycle> --stop      revoke the whole-line authorization; the `grant` payload must',
      '                              name its owning dispatcher ({ "dispatcherId": "...", "reason"? })',
      '                              — only the owner can stop it, and relays latch on revocation.',
      '',
      'Nodes routed at the codex host stay two-step even here: a wave only creates the desktop chat',
      '(no model request); your visible confirmation, the bare --visible send of the single turn and',
      'the workspace approval prompts remain yours. The drill switch DSH_CONDUCT_SPAWN_DRY_RUN',
      'refuses a real advance. A grant bound to another dispatcher (the desktop relay\'s, say) is',
      'reported as dispatcher-mismatch, not adopted. The upstream engine help below describes the',
      'unlimited upstream advance and is reference only.',
    ].join('\n')
  }
  return [
    'usage: advance <cycle> [--preview] [--stop] [--json]',
    '整线外派要求目标门牌支持 execute-only-v1。遇到 manual-handoff 时，该门牌未开会话。',
    '',
    '本入口的受限整线推进面，构建在 cycle-advance 模块上（docs/cycle-advance-contract.md）。',
    '它们不是上游引擎那份无限制的 advance：每一波都必须在一份显式整线授权（`cycle grant`）内',
    '运行——授权逐节点点名 host/model(/effort)、并发上限与停手语义。',
    '',
    '  advance <cycle> --preview   严格只读：读回「现在推进一波会做什么」——执行范围、并发、',
    '                              预算、费用归属、codex 人工门、待核对项与全部阻断原因。零写入。',
    '  advance <cycle>             恰好推进一个授权波次：按依赖与授权认领/派发计划内节点。',
    '                              需要一份绑定本入口调度方（codex-planning-entry）的有效授权；',
    '                              回执只是接单回执，遇 pending-check 整线停手，绝不自动继续——',
    '                              下一波永远是你下一次显式调用。',
    '  advance <cycle> --stop      撤销整线授权；`grant` 载荷必须点名归属调度方',
    '                              （{ "dispatcherId": "...", "reason"? }）——只有归属方可以停，',
    '                              接力方遇撤销即锁存停机。',
    '',
    '路由在 codex 宿主的节点在这里也保持两步：一波只创建桌面聊天（尚无模型请求）；侧栏可见',
    '确认、加 `--visible` 发送唯一一轮、工作区审批弹窗仍归你。演练开关 DSH_CONDUCT_SPAWN_DRY_RUN',
    '开启时真实推进拒绝。绑定其他调度方（如桌面接力）的授权只报 dispatcher-mismatch，不会被',
    '本入口冒用。下方上游引擎帮助描述的是无限制的上游 advance，仅作参照。',
  ].join('\n')
}

/** The plugin-authored usage page for the whole-line authorization word (`cycle grant`). */
export function cycleGrantHelpText(language = 'zh') {
  if (typeof language === 'string' && language.toLowerCase().startsWith('en')) {
    return [
      'usage: cycle grant <cycle> [--json]  (with the tool\'s `grant` field)',
      '',
      'Issue the ONE whole-line authorization of a line: the `grant` payload names the owning',
      'scheduler, every unfinished cycle node\'s exact selection, the concurrency ceiling and the',
      'stop semantics — { "dispatcherId": "...", "nodes": { "<node id>": { "host": "dsh|antigravity|codex",',
      '"model": "<explicit id>", "effort"? } }, "maxConcurrent": <n>, "maxDispatches"?, "whenShelved"?:',
      '"stop|continue", "expiresAt"?: "<ISO|null>", "supersedeRevoked"?: true }.',
      '',
      'Strictly distinct from a single-node dispatch authorization: no wildcard node keys, no empty',
      'node map, no human-bypass fields (visible / autoApprove / token / proxy / ...), and every',
      'unfinished cycle node must be covered exactly as the live engine resolves it — one drifted',
      'selection refuses the whole issuance. An active grant refuses replacement; a revoked one',
      'needs supersedeRevoked: true for a fresh grantId. The grant file lives under',
      '.superworker/meta/cycle-advance/grants/<cycle>.json with an audit line; stop it with',
      '`advance <cycle> --stop` naming the same dispatcher. This entry only runs waves bound to',
      'codex-planning-entry; a grant naming the desktop relay\'s dispatcher is that relay\'s to run.',
      'A desktop-launcher-relay grant requires this launch to be listening for the workspace and',
      'cycle. It may start work immediately. After a full exit, revoke the old grant and authorize',
      'again on the new launch. External waves require execute-only-v1 or stop for manual handoff.',
    ].join('\n')
  }
  return [
    'usage: cycle grant <cycle> [--json]（配合工具的 `grant` 字段使用）',
    '',
    '签发一条线的唯一整线授权：`grant` 载荷点名归属调度方、线内每个未完成节点的精确选型、',
    '并发上限与停手语义——{ "dispatcherId": "...", "nodes": { "<节点 id>": { "host": "dsh|antigravity|codex",',
    '"model": "<显式模型 id>", "effort"? } }, "maxConcurrent": <n>, "maxDispatches"?, "whenShelved"?:',
    '"stop|continue", "expiresAt"?: "<ISO|null>", "supersedeRevoked"?: true }。',
    '',
    '与单节点派发授权严格分开：不许通配节点键、不许空 nodes、不许任何绕过人工门的字段',
    '（visible / autoApprove / token / proxy / ...），且每个未完成线节点都必须按引擎实时解析',
    '逐一显式覆盖——一处选型漂移即整体拒绝签发。已有 active 授权拒绝覆盖；已撤销的授权须显式',
    '传 supersedeRevoked: true 才签发新 grantId。授权落在',
    '.superworker/meta/cycle-advance/grants/<cycle>.json 并写审计行；随时用',
    '`advance <cycle> --stop` 点名同一调度方撤销。本入口只运行绑定 codex-planning-entry 的',
    '授权。desktop-launcher-relay 要求本次共享桌面已监听同一工作区和管线，授权后可能立即派单。',
    '桌面完全退出后须撤销旧授权，在新启动中重新授权。外派缺少 execute-only-v1 时停在人工交接点。',
  ].join('\n')
}
