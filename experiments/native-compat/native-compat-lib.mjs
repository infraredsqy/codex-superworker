/**
 * native-compat 判定库：共享启动（方案 A）下 codex_app 原生工具与工作区审批的纯函数判定。
 *
 * 三态口径（全仓本实验统一）：
 *   verified   — 有具体证据（读到的清单/manifest/文件系统事实）直接支撑的结论；
 *   unavailable— 有具体证据证明该层在当前连接形态下不可用（拒绝、缺失、空清单）；
 *   unknown    — 证据不足或读取失败，禁止下任何结论。
 *
 * 两条铁律（来自节点 spec，测试锁定）：
 *   1. 仅凭进程启动（只有 initialize 成功）或空工具清单，永远不得判 verified；
 *   2. 工具清单被拒且拒绝原因指向桌面提供的连接通道（CODEX_APP_TOOLS_PIPE_PATH）时，
 *      可列层判 unavailable，理由必须保留原始通道名。
 */

export const STATE = Object.freeze({ VERIFIED: 'verified', UNAVAILABLE: 'unavailable', UNKNOWN: 'unknown' })

/** 安装层判定：目录探测结果 → 三态。dir 信息由探测脚本以只读方式收集。 */
export function classifyInstall({ dirFound, version, serverFileExists, manifestReadable, error = null }) {
  if (error !== null) return { state: STATE.UNKNOWN, reason: `install probe error: ${error}` }
  if (!dirFound) return { state: STATE.UNAVAILABLE, reason: 'no codex-app-tools plugin cache directory found' }
  if (!serverFileExists) return { state: STATE.UNKNOWN, reason: `cache ${version ?? ''} carries no server.mjs entry` }
  if (!manifestReadable) return { state: STATE.UNKNOWN, reason: `.mcp.json manifest unreadable in ${version ?? ''}` }
  return { state: STATE.VERIFIED, reason: `installed cache ${version} with server.mjs and a readable .mcp.json manifest` }
}

/** 注册层判定：.mcp.json manifest 内容 → 事实集合（不推断桌面进程内状态）。 */
export function classifyManifest(manifest) {
  if (manifest === null || typeof manifest !== 'object') {
    return { state: STATE.UNKNOWN, reason: 'manifest is not an object' }
  }
  const server = manifest.mcpServers?.codex_app
  if (server === null || typeof server !== 'object') {
    return { state: STATE.UNKNOWN, reason: 'manifest carries no codex_app server entry' }
  }
  const envVars = Array.isArray(server.env_vars) ? server.env_vars.map(String) : []
  const tools = server.tools !== null && typeof server.tools === 'object' && !Array.isArray(server.tools) ? server.tools : {}
  const promptTools = Object.entries(tools).filter(([, conf]) => conf?.approval_mode === 'prompt').map(([name]) => name)
  return {
    state: STATE.VERIFIED,
    serverName: 'codex_app',
    enabledDefault: server.enabled === true,
    defaultApprovalMode: typeof server.default_tools_approval_mode === 'string' ? server.default_tools_approval_mode : null,
    promptTools,
    requiresDesktopPipeEnv: envVars.includes('CODEX_APP_TOOLS_PIPE_PATH'),
    requiresCallerHostId: envVars.includes('CODEX_APP_TOOLS_CALLER_HOST_ID'),
    parentBindingId: server.env?.CODEX_MCP_PARENT_BINDING_ID ?? null,
    reason: `manifest parsed: enabled=${server.enabled === true}, ${promptTools.length} prompt-approval tools, pipe env ${envVars.includes('CODEX_APP_TOOLS_PIPE_PATH') ? 'required' : 'absent'}`,
  }
}

/**
 * 共享形态注册生效判定：classifyManifest 读到的 manifest 事实 → 共享启动（方案 A）下
 * codex_app 注册是否「已被 manifest 证明不生效」。与注册层三态正交：state=verified 只说
 * manifest 事实读取成立，不等于注册生效——下游 ⑨⑩ 读探针 JSON 时用本判定，避免把
 * verified 误读成「插件已注册可用」。返回口径：
 *   false — manifest 事实（默认关闭，或要求桌面注入的通道环境变量）证明共享形态注册不生效；
 *   null  — 现有事实不足以结论，生效与否只能靠线上 mcpServerStatus/list 实测。
 * 离线 manifest 事实永远给不出 true——这正是「不得仅凭清单宣称恢复」在注册层的落点。
 */
export function classifyRegistrationActiveInSharedMode(registration) {
  if (registration?.state !== STATE.VERIFIED) return null
  if (registration.enabledDefault !== true) return false
  if (registration.requiresDesktopPipeEnv === true || registration.requiresCallerHostId === true) return false
  return null
}

/**
 * 可列层判定：离线 stdio 对照（无桌面、无凭据）的握手与清单结果 → 三态。
 * `initializeOk` 仅为流程前提；判定只看清单本身——这正是「不得仅凭进程启动宣称恢复」的落点。
 */
export function classifyToolsListing({ initializeOk, listingError, listing, error = null }) {
  if (error !== null) return { state: STATE.UNKNOWN, reason: `offline control error: ${error}` }
  if (!initializeOk) return { state: STATE.UNKNOWN, reason: 'the stdio entry did not answer initialize; no conclusion about the tool surface' }
  if (typeof listingError === 'string' && listingError.length > 0) {
    const namesDesktopChannel = listingError.includes('CODEX_APP_TOOLS_PIPE_PATH')
    return {
      state: STATE.UNAVAILABLE,
      reason: namesDesktopChannel
        ? 'tools/list refused naming the desktop-provided channel (CODEX_APP_TOOLS_PIPE_PATH): the tool process alone cannot list tools'
        : `tools/list refused: ${listingError}`,
      desktopChannelRefused: namesDesktopChannel,
    }
  }
  const count = Array.isArray(listing?.tools) ? listing.tools.length : null
  if (count === null) return { state: STATE.UNKNOWN, reason: 'tools/list answered no tools array; no conclusion' }
  if (count === 0) return { state: STATE.UNAVAILABLE, reason: 'tools/list answered an empty list: an empty inventory is not a recovery' }
  return { state: STATE.VERIFIED, reason: `tools/list answered ${count} tool(s) outside the desktop`, toolCount: count }
}

/**
 * `:workspace` 交付建档应答判定（原始协议形状，与 dispatch.mjs 的产品不变量同口径）：
 * 名义档案必须是 ':workspace'、审批 on-request、审批人 user、沙箱 workspaceWrite、网络关闭；
 * writableRoots 必须是数组，出现的每个条目都得落在本工作区内（空数组意味着
 * 「额外可写根留空」，cwd 沙箱仍然生效——产品门就是这个口径）。任何一项不符 → mismatch
 * （客户端拒发，不发一个字节）。
 */
export function evaluateWorkspaceStartAnswer(answer, workspaceRoot) {
  const policy = answer?.sandbox
  const writableRoots = Array.isArray(policy?.writableRoots) ? policy.writableRoots : null
  const profileOk = answer?.activePermissionProfile?.id === ':workspace'
  const approvalOk = answer?.approvalPolicy === 'on-request'
  const reviewerOk = answer?.approvalsReviewer === 'user'
  const sandboxOk = policy?.type === 'workspaceWrite' && policy?.networkAccess === false
    && writableRoots !== null && writableRoots.every((root) => typeof root === 'string' && isSamePath(root, workspaceRoot))
  const problems = []
  if (!profileOk) problems.push(`activePermissionProfile.id=${JSON.stringify(answer?.activePermissionProfile?.id ?? null)}`)
  if (!approvalOk) problems.push(`approvalPolicy=${JSON.stringify(answer?.approvalPolicy ?? null)}`)
  if (!reviewerOk) problems.push(`approvalsReviewer=${JSON.stringify(answer?.approvalsReviewer ?? null)}`)
  if (!sandboxOk) problems.push(`sandbox=${JSON.stringify(policy ?? null)}`)
  return {
    verdict: profileOk && approvalOk && reviewerOk && sandboxOk ? 'confirmed' : 'mismatch',
    problems,
    answer: {
      activePermissionProfile: answer?.activePermissionProfile ?? null,
      approvalPolicy: answer?.approvalPolicy ?? null,
      approvalsReviewer: answer?.approvalsReviewer ?? null,
      sandbox: policy ?? null,
    },
  }
}

/**
 * 旧字段沙箱应答判定：请求只带 `sandbox: 'workspace-write'`（不带命名档案）时，
 * 宿主实际生效的沙箱类型。readOnly 即「旧字段被静默降级」——这正是必须改用
 * 命名档案并在发送前核对的实证依据。
 */
export function classifyLegacySandboxAnswer(answer) {
  const type = answer?.sandbox?.type ?? null
  if (type === 'workspaceWrite') return { effective: 'workspace-write', hazard: false, reason: 'legacy field answered workspaceWrite on this build' }
  if (type === 'readOnly') return { effective: 'read-only', hazard: true, reason: 'legacy workspace-write field was silently mapped to read-only: named profiles are mandatory' }
  return { effective: 'unknown', hazard: null, reason: `legacy field answered sandbox type ${JSON.stringify(type)}` }
}

/**
 * 审批网关判定核：reviewer 原始连线的裁决器。只应答「本线程 + 本工作区 + 命令携带本实验标记」
 * 的 item/commandExecution/requestApproval；其余一概 cancel（counted），绝不 accept。
 * `decision` 选 accept（同意场景）或 cancel（拒绝场景）；同一请求 id 只裁一次。
 * decision 由调用方写回连线；本核不做任何 I/O。
 */
export function createApprovalGate({ threadId, workspaceRoot, tag, decision = 'accept' }) {
  const state = { accepted: 0, cancelled: 0, decidedIds: new Set(), arrivals: [], nonApprovalRequests: [] }
  return {
    get accepted() { return state.accepted },
    get cancelled() { return state.cancelled },
    arrivals: state.arrivals,
    nonApprovalRequests: state.nonApprovalRequests,
    /** 处理一条来自服务的消息；返回 true 表示本核已裁决（调用方应写回，不再转发给会话层）。 */
    inspect(message) {
      if (message === null || typeof message !== 'object') return false
      if (message.method === 'item/commandExecution/requestApproval' && message.id !== undefined && message.id !== null) {
        state.arrivals.push({ at: Date.now(), id: message.id, params: message.params ?? null })
        if (state.decidedIds.has(message.id)) return false
        state.decidedIds.add(message.id)
        const params = message.params ?? {}
        const matches = params.threadId === threadId
          && typeof params.cwd === 'string' && isSamePath(params.cwd, workspaceRoot)
          && typeof params.command === 'string' && params.command.includes(tag)
        if (matches) {
          if (decision === 'accept') { state.accepted += 1; return { decision: 'accept' } }
          state.cancelled += 1
          return { decision: 'cancel' }
        }
        state.cancelled += 1
        return { decision: 'cancel' }
      }
      if (message.method !== undefined && message.id !== undefined && message.id !== null) {
        state.nonApprovalRequests.push({ method: message.method, id: message.id })
      }
      return false
    },
  }
}

/**
 * 审批四态观察结果 → 三态（协议模拟证据标注由报告层负责，这里只判证据强度）。
 * `ran` 落在文件系统上：fixture 亲手写下的标记行，比模型的自述更可信。
 */
export function classifyApprovalOutcome({ requestSeen, decided, commandRan, turnTerminal }) {
  if (!requestSeen) {
    return {
      state: turnTerminal === true ? STATE.VERIFIED : STATE.UNKNOWN,
      reason: turnTerminal === true
        ? 'no approval request arrived and the turn reached a terminal state: on this build this command shape was not gated (recorded as an observation, not an approval verdict)'
        : 'no approval request arrived and the turn never reached a terminal state; the gating behavior is unknown',
    }
  }
  if (!decided) return { state: STATE.UNKNOWN, reason: 'an approval request arrived but no decision was recorded' }
  if (commandRan === null || commandRan === undefined) {
    return { state: STATE.UNKNOWN, reason: 'a decision was recorded but the filesystem shows no evidence of whether the command ran' }
  }
  return {
    state: STATE.VERIFIED,
    reason: commandRan
      ? 'request seen, decision recorded, fixture marker present: the decision took effect on the filesystem'
      : 'request seen, decision recorded, fixture marker absent: the refusal took effect on the filesystem',
  }
}

function isSamePath(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string') return false
  const a = left.replaceAll('\\', '/').toLowerCase()
  const b = right.replaceAll('\\', '/').toLowerCase()
  return a === b
}
