#!/usr/bin/env node
/**
 * 工作区审批四态探测（真隔离共享服务；模拟模型 + 桌面替身，无真实推理，无任何桌面被触碰）。
 *
 * 用途：在方案 A 的连接形态（显式共享 App Server，客户端经 CLI 自带 proxy 桥接入）下，
 * 逐项取证「命名工作区权限 + 用户审批」的协议行为，并给下游节点可引用的判据：
 *   S0  共享服务上的 MCP 注册面（mcpServerStatus/list，含 codex_app 有无）与只读建档基线；
 *   S1  :workspace 命名档案（确认 / 未知档案 / 旧字段映射）三条原始应答；
 *   S2a 审批请求到达谁（旁观者）+ 替身审批人 accept → 夹具真的落盘；
 *   S2b 同一轮执行期间挂一个会话库客户端（自动 -32601）读取干扰；
 *   S3  拒绝（cancel）→ 命令不落盘、模型收到拒绝输出、轮次照常终结；
 *   S4  审批悬而未决时审批人断线 → 服务侧表现（有界观察，观察后如仍挂起则由探针打断并记录）;
 *   S5  断线后新审批人加入 → 后续请求照常可批，按 ID 重读可复核。
 *
 * 复跑：
 *   node experiments/native-compat/probe-workspace-approvals.mjs --out <json路径>
 * （需要 SW_CODEX_EXE 或本机 OpenAI\\Codex\\bin 下的 codex.exe；单次全流程实测约 1-2 分钟，
 *   耗时主体为共享服务启动与各轮执行，属实验探针而非快档测试。）
 *
 * 等待口径：线上来的东西（应答、事件、审批请求）全部挂在连线回调与事件等待器上；
 * 只有最终落盘核验与权威状态复读是单次读取。call() 的定时器仅为应答窗口兜底。
 *
 * 纪律：隔离目录 + 死代理 + 模拟模型；全部子进程隐藏窗口；夹具只写实验标记行；
 *       实验资源随 lab 一并清理。标注：本探针全部读数为「协议模拟」，现场待验项在 RESULTS.md 列明。
 */
import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { createProxyTransport } from '../../mcp/desktop/transport.mjs'
import { connectDesktopSession } from '../../mcp/desktop/session.mjs'
import { createDesktopThread } from '../../mcp/desktop/dispatch.mjs'
const WORKSPACE_PERMISSIONS = Object.freeze({
  permissions: ':workspace', approvalPolicy: 'on-request', approvalsReviewer: 'user',
})
import { startDesktopLab, closeLabQuietly } from '../../tests/desktop/helpers/lab.mjs'
import {
  classifyApprovalOutcome, classifyLegacySandboxAnswer, createApprovalGate,
  evaluateWorkspaceStartAnswer,
} from './native-compat-lib.mjs'

const MODEL = 'gpt-6-luna'
const EFFORT = 'low'
const FIXTURE = 'nc-fixture.cjs'
const MARKERS = 'markers.txt'
const TAGS = ['nc-s2a', 'nc-s2a2', 'nc-s2b', 'nc-s3', 'nc-s4', 'nc-s5']

function parseArgs(argv) {
  const out = { out: null }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--out') out.out = resolve(argv[++i])
    else if (arg === '--help' || arg === '-h') out.help = true
    else throw new Error(`unknown argument: ${arg}`)
  }
  return out
}

function samePath(left, right) {
  return String(left).replaceAll('\\', '/').toLowerCase() === String(right).replaceAll('\\', '/').toLowerCase()
}

function readMarkers(workspace) {
  try { return readFileSync(join(workspace, MARKERS), 'utf8') } catch { return '' }
}

/** 原始 JSON-RPC 小客户端：走 proxy 桥的字节线，只收发 JSON 行。
 *  服务端发起的请求只记录（可选挂审批网关裁决），绝不自动应答——它扮演
 *  「在线但不实现审批的旁观客户端」。等待全部由连线回调驱动：每处理完一条线，
 *  唤醒谓词已满足的等待器；call() 的定时器只是应答窗口的兜底。 */
async function openRawClient({ lab, name, gate = null }) {
  const wire = await createProxyTransport({ exe: lab.exe, sock: lab.sockPath, env: lab.env })
  const pending = new Map()
  const waiters = new Set()
  const state = { nextId: 0, events: [], serverRequests: [], gate }
  // 线关闭标记：显式 close() 或对端断开都置位，收尾守卫据此跳过重复 close。
  let wireClosed = false
  wire.onClose(() => { wireClosed = true })
  const wakeWaiters = () => {
    for (const waiter of [...waiters]) {
      if (waiter.check() === true) {
        waiters.delete(waiter)
        clearTimeout(waiter.timer)
        waiter.resolve(true)
      }
    }
  }
  const call = (method, params, timeoutMs = 15000) => new Promise((resolveCall, rejectCall) => {
    const id = ++state.nextId
    const timer = setTimeout(() => {
      pending.delete(id)
      rejectCall(new Error(`${method} timed out after ${timeoutMs}ms`))
    }, timeoutMs)
    pending.set(id, { method, resolve: resolveCall, reject: rejectCall, timer })
    try { wire.writeLine(JSON.stringify({ id, method, params: params ?? {} })) } catch (error) {
      pending.delete(id)
      clearTimeout(timer)
      rejectCall(error instanceof Error ? error : new Error(String(error)))
    }
  })
  /** 事件等待器：谓词立即判一次，之后每条线到达时再判；超时返回 false（调用方据此记 unknown）。 */
  const waitFor = (check, timeoutMs) => new Promise((resolveWait) => {
    if (check() === true) { resolveWait(true); return }
    const waiter = { check, resolve: resolveWait, timer: null }
    waiter.timer = setTimeout(() => {
      waiters.delete(waiter)
      resolveWait(false)
    }, timeoutMs)
    waiters.add(waiter)
  })
  wire.onLine((line) => {
    let message
    try { message = JSON.parse(line) } catch { return }
    if (message === null || typeof message !== 'object') return
    if (message.method !== undefined && message.id !== undefined && message.id !== null) {
      state.serverRequests.push({ at: Date.now(), method: message.method, id: message.id, params: message.params ?? null })
      if (state.gate !== null) {
        const decision = state.gate.inspect(message)
        if (decision !== false && decision !== undefined && decision !== null) {
          try { wire.writeLine(JSON.stringify({ id: message.id, result: decision })) } catch { /* gone */ }
        }
      }
      wakeWaiters()
      return
    }
    if (message.method !== undefined) {
      state.events.push({ at: Date.now(), method: message.method, params: message.params ?? null })
      wakeWaiters()
      return
    }
    if (message.id === undefined || message.id === null) return
    const entry = pending.get(message.id)
    if (entry === undefined) return
    pending.delete(message.id)
    clearTimeout(entry.timer)
    if (message.error !== undefined && message.error !== null) {
      entry.reject(new Error(`${entry.method} answered an error: ${JSON.stringify(message.error)}`))
    } else entry.resolve(message.result)
    wakeWaiters()
  })
  const init = await call('initialize', { clientInfo: { name, version: '0.1.0' }, capabilities: { experimentalApi: true } })
  const answeredHome = typeof init?.codexHome === 'string' ? init.codexHome : ''
  if (answeredHome === '' || !samePath(answeredHome, lab.codexHome)) {
    wire.close()
    throw new Error(`raw client ${name} got codexHome ${JSON.stringify(answeredHome)}, expected ${lab.codexHome}`)
  }
  wire.writeLine(JSON.stringify({ method: 'initialized', params: {} }))
  return {
    name,
    call,
    waitFor,
    events: state.events,
    serverRequests: state.serverRequests,
    setGate(gate) { state.gate = gate },
    /** 等本线程回到 idle 的事件，然后单次按 ID 权威复读。 */
    async waitThreadIdle(threadId, timeoutMs) {
      const sawIdle = await waitFor(() => state.events.some((event) => event.method === 'thread/status/changed'
        && event.params?.threadId === threadId && event.params?.status?.type === 'idle'), timeoutMs)
      return { sawIdle, read: await call('thread/read', { threadId, includeTurns: true }) }
    },
    readThread(threadId) { return call('thread/read', { threadId, includeTurns: true }) },
    get closed() { return wireClosed },
    close() {
      wireClosed = true
      for (const waiter of [...waiters]) {
        clearTimeout(waiter.timer)
        waiter.resolve(false)
      }
      waiters.clear()
      wire.close()
    },
  }
}

/** 一次投放：turn/start 带命名档案（sendDelivery 同形），投放端用会话库客户端。 */
async function dispatchTurn({ session, threadId, tag }) {
  const started = await session.call('turn/start', {
    threadId,
    input: [{ type: 'text', text: `审批探测 ${tag}：执行一次夹具命令。 [${tag}]`, text_elements: [] }],
    model: MODEL,
    effort: EFFORT,
    ...WORKSPACE_PERMISSIONS,
  }, { timeoutMs: 30000 })
  const turnId = started?.turn?.id
  if (typeof turnId !== 'string' || turnId === '') throw new Error(`turn/start answered no turn id for ${tag}`)
  return turnId
}

/** 建档（产品路径 createDesktopThread，workspaceDelivery 语义）并关闭会话库客户端。 */
async function createDeliveryThread(lab, projectId, tag) {
  const session = await lab.connect(`nc-dispatcher-${tag}`)
  try {
    return await createDesktopThread({
      session, projectId, workspaceRoot: lab.workspace, model: MODEL, effort: EFFORT,
      modelProvider: 'mock', name: `SuperWorker - NC ${tag}`, workspaceDelivery: true,
    })
  } finally {
    session.close()
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help === true) {
    console.log('usage: node experiments/native-compat/probe-workspace-approvals.mjs --out <json>')
    return
  }
  const report = { startedAt: new Date().toISOString(), probe: 'experiments/native-compat/probe-workspace-approvals.mjs', sections: {} }
  const lab = await startDesktopLab()
  const timings = {}
  /** 分节容错：一节的失败只记入该节，不影响其余各节（失败本身就是一条读数）。 */
  const runSection = async (name, fn) => {
    const startedAt = Date.now()
    try {
      await fn()
      timings[name] = { ms: Date.now() - startedAt }
    } catch (error) {
      report.sections[name] = { sectionError: error instanceof Error ? error.message : String(error) }
      timings[name] = { ms: Date.now() - startedAt, failed: true }
    }
  }
  let workspace
  try {
    workspace = lab.workspace
    const versionRun = spawnSync(lab.exe, ['--version'], { encoding: 'utf8', windowsHide: true, timeout: 5000 })
    report.codex = { exe: lab.exe, version: versionRun.status === 0 ? String(versionRun.stdout).trim() : null, serverPid: lab.serverPid, codexHome: lab.codexHome }

    // 夹具与模拟模型脚本：每个标记第一轮发夹具命令，第二轮给收尾消息；夹具执行与否只看标记文件。
    writeFileSync(join(workspace, FIXTURE), [
      '// native-compat 探针夹具：每执行一次就在 markers.txt 追加一行 ran <tag>，供文件系统核验。',
      "const fs = require('node:fs')",
      "const tag = process.argv[2] ?? 'untagged'",
      `fs.appendFileSync('${MARKERS}', \`ran \${tag}\\n\`)`,
    ].join('\n'), 'utf8')
    const served = new Map()
    const denialOutputs = {}
    const execFor = (tag) => {
      const js = [
        `const result = await tools.exec_command({ cmd: ${JSON.stringify(`node ${FIXTURE} ${tag}`)} });`,
        `text("ran ${tag}:" + String(JSON.stringify(result)).slice(0, 200));`,
      ].join('\n')
      return [{ type: 'custom_tool_call', id: `ctc_${tag}`, call_id: `call_${tag}`, name: 'exec', input: js }]
    }
    lab.mock.setScript({
      mode: 'handler',
      handler(body) {
        const text = JSON.stringify(body.input ?? [])
        for (const item of (body.input ?? []).filter((entry) => entry.type === 'custom_tool_call_output')) {
          const outputText = JSON.stringify(item.output ?? null)
          for (const tag of TAGS) {
            if (outputText.includes(`call_${tag}`) || outputText.includes(`ctc_${tag}`)) {
              denialOutputs[tag] = outputText.slice(0, 600)
            }
          }
        }
        for (const tag of TAGS) {
          if (text.includes(`[${tag}]`)) {
            const count = served.get(tag) ?? 0
            served.set(tag, count + 1)
            if (count === 0) return execFor(tag)
            return [{ type: 'message', id: `msg_${tag}`, role: 'assistant', content: [{ type: 'output_text', text: `done ${tag}` }] }]
          }
        }
        return [{ type: 'message', id: 'msg_idle', role: 'assistant', content: [{ type: 'output_text', text: 'idle' }] }]
      },
    })

    // 项目建档（唯一一次 grants 放宽；之后会话库客户端全部退场，只剩被测形态的客户端在线）。
    const bootstrap = await lab.connect('nc-bootstrap', { grants: ['project/create', 'mcpServerStatus/list'] })
    const projectId = await lab.createProject(bootstrap, 'Native compat', workspace)

    // ---- S0：共享服务上的注册面与只读建档基线 ----
    await runSection('s0', async () => {
      const baseline = await bootstrap.call('thread/start', {
        projectId, cwd: resolve(workspace), model: MODEL, modelProvider: 'mock',
        approvalPolicy: 'never', sandbox: 'read-only', ephemeral: false,
        allowProviderModelFallback: false, config: { model_reasoning_effort: EFFORT },
      })
      const status = await bootstrap.call('mcpServerStatus/list', { threadId: baseline.thread.id })
      const entries = Array.isArray(status?.data) ? status.data : []
      report.sections.s0 = {
        baselineThread: baseline.thread.id,
        mcpServerEntries: entries.map((entry) => ({ name: entry.name ?? null, pluginId: entry.pluginId ?? null, runtimeStatus: entry.runtimeStatus ?? null, toolCount: Object.keys(entry.tools ?? {}).length })),
        codexAppPresent: entries.some((entry) => entry.name === 'codex_app'),
        baselineSandbox: baseline.sandbox ?? null,
      }
    })

    // ---- S1：三条命名档案/旧字段的原始应答 ----
    await runSection('s1', async () => {
      const dispatcher = await lab.connect('nc-s1', { grants: ['mcpServerStatus/list'] })
      try {
        const confirmedParams = {
          projectId, cwd: resolve(workspace), model: MODEL, modelProvider: 'mock',
          ...WORKSPACE_PERMISSIONS, ephemeral: false, allowProviderModelFallback: false,
          config: { model_reasoning_effort: EFFORT },
        }
        const confirmed = await dispatcher.call('thread/start', confirmedParams)
        const confirmedRead = evaluateWorkspaceStartAnswer(confirmed, workspace)
        // 未知命名档案：服务端可能 outright 拒单（fail closed），也可能静默映射到别的档案——
        // 两种都是有价值的读数，都不许中断探针。
        let unknownProfile = null
        let unknownRefusal = null
        try {
          unknownProfile = await dispatcher.call('thread/start', {
            ...confirmedParams, permissions: ':no-such-profile',
          })
        } catch (error) {
          unknownRefusal = {
            code: error?.appServerCode ?? null,
            message: error instanceof Error ? error.message : String(error),
          }
        }
        const legacy = await dispatcher.call('thread/start', {
          projectId, cwd: resolve(workspace), model: MODEL, modelProvider: 'mock',
          approvalPolicy: 'on-request', approvalsReviewer: 'user', sandbox: 'workspace-write',
          ephemeral: false, allowProviderModelFallback: false,
          config: { model_reasoning_effort: EFFORT },
        })
        report.sections.s1 = {
          confirmed: { verdict: confirmedRead.verdict, problems: confirmedRead.problems, answer: confirmedRead.answer, threadId: confirmed.thread.id },
          unknownProfile: unknownRefusal !== null
            ? { refusedByServer: true, verdict: 'refused', refusal: unknownRefusal }
            : { refusedByServer: false, verdict: evaluateWorkspaceStartAnswer(unknownProfile, workspace).verdict, answer: evaluateWorkspaceStartAnswer(unknownProfile, workspace).answer, threadId: unknownProfile.thread.id },
          legacySandbox: { reading: classifyLegacySandboxAnswer(legacy), answer: { sandbox: legacy.sandbox ?? null, activePermissionProfile: legacy.activePermissionProfile ?? null } },
        }
      } finally {
        dispatcher.close()
      }
    })
    bootstrap.close()

    // 旁观客户端（在线、不实现审批、只记录）贯穿 S2-S5。
    const watcher = await openRawClient({ lab, name: 'nc-watcher' })
    try {
      // ---- S2a：干净接受（投放端发送后即退场 = 产品形态）----
      await runSection('s2a', async () => {
        const { threadId } = await createDeliveryThread(lab, projectId, 'nc-s2a')
        const gate = createApprovalGate({ threadId, workspaceRoot: workspace, tag: 'nc-s2a', decision: 'accept' })
        const reviewer = await openRawClient({ lab, name: 'nc-reviewer-s2a', gate })
        // 投递规则取证：审批请求只投给已绑定（resume）线程的客户端。先记未绑定窗，
        // 再 resume；若悬起请求随 resume 补投，直接裁决；若补投也不来，探针收回该轮，
        // 用已绑定的审批人走第二轮（roundTwo），并把这条路由规则如实记录。
        let turnId
        try {
          const dispatcher = await lab.connect('nc-dispatcher-s2a-send')
          try {
            turnId = await dispatchTurn({ session: dispatcher, threadId, tag: 'nc-s2a' })
          } finally {
            dispatcher.close()
          }
          const arrivalBeforeResume = await reviewer.waitFor(() => gate.arrivals.length > 0, 8000)
          await reviewer.call('thread/resume', { threadId })
          const arrivalAfterResume = await reviewer.waitFor(() => gate.arrivals.length > 0, 12000)
          let roundTwo = false
          if (!arrivalAfterResume) {
            roundTwo = true
            const cleaner = await lab.connect('nc-s2a-cleaner')
            try {
              await cleaner.call('turn/interrupt', { threadId, turnId })
            } finally {
              cleaner.close()
            }
            await reviewer.waitThreadIdle(threadId, 15000)
            const second = await lab.connect('nc-dispatcher-s2a2')
            try {
              turnId = await dispatchTurn({ session: second, threadId, tag: 'nc-s2a2' })
            } finally {
              second.close()
            }
          }
          const reviewerSaw = await reviewer.waitFor(() => gate.arrivals.length > 0, 15000)
          const watcherSaw = await watcher.waitFor(() => watcher.serverRequests.some((request) => request.method === 'item/commandExecution/requestApproval'), 3000)
          const { sawIdle, read } = await reviewer.waitThreadIdle(threadId, 25000)
          const markerRan = readMarkers(workspace).includes('ran nc-s2a')
          report.sections.s2a = {
            threadId, turnId,
            reviewerSawRequest: reviewerSaw, reviewerAccepted: gate.accepted,
            watcherSawRequest: watcherSaw,
            arrivalBeforeResume, arrivalAfterResume, roundTwo,
            approvalRoutingRule: arrivalBeforeResume || roundTwo
              ? 'request reaches resumed clients only (unbound clients see nothing; a stranded pending request needs a bound approver or a fresh turn)'
              : 'pending request was delivered on resume',
            watcherResumed: false,
            markerRan,
            turnSettled: sawIdle,
            finalTurnStatus: (read.thread?.turns ?? []).find((turn) => turn.id === turnId)?.status ?? 'unknown',
            outcome: classifyApprovalOutcome({ requestSeen: reviewerSaw || watcherSaw, decided: gate.accepted > 0, commandRan: markerRan, turnTerminal: sawIdle }),
            watcherServerRequests: watcher.serverRequests.map((request) => request.method),
          }
        } finally {
          reviewer.close()
        }
      })

      // ---- S2b：执行期间挂一个会话库客户端（自动 -32601）读干扰 ----
      await runSection('s2b', async () => {
        const { threadId } = await createDeliveryThread(lab, projectId, 'nc-s2b')
        const gate = createApprovalGate({ threadId, workspaceRoot: workspace, tag: 'nc-s2b', decision: 'accept' })
        const reviewer = await openRawClient({ lab, name: 'nc-reviewer-s2b', gate })
        await reviewer.call('thread/resume', { threadId })
        const libClient = await lab.connect('nc-libclient-s2b')
        try {
          let turnId = null
          let dispatchError = null
          try {
            turnId = await dispatchTurn({ session: libClient, threadId, tag: 'nc-s2b' })
          } catch (error) {
            dispatchError = error instanceof Error ? error.message : String(error)
          }
          if (turnId !== null) {
            const reviewerSaw = await reviewer.waitFor(() => gate.arrivals.length > 0, 15000)
            const libSaw = libClient.recentEvents().some((event) => event.method === 'item/commandExecution/requestApproval')
            const { sawIdle, read } = await reviewer.waitThreadIdle(threadId, 25000)
            const markerRan = readMarkers(workspace).includes('ran nc-s2b')
            report.sections.s2b = {
            threadId, turnId,
            libClientStayedOnline: true,
            reviewerResumedBeforeTurn: true,
            libSawRequest: libSaw,
              reviewerSawRequest: reviewerSaw, reviewerAccepted: gate.accepted, reviewerCancelled: gate.cancelled,
              markerRan,
              turnSettled: sawIdle,
              finalTurnStatus: (read.thread?.turns ?? []).find((turn) => turn.id === turnId)?.status ?? 'unknown',
              outcome: classifyApprovalOutcome({ requestSeen: reviewerSaw || libSaw, decided: gate.accepted > 0, commandRan: markerRan, turnTerminal: sawIdle }),
            }
          } else {
            report.sections.s2b = { threadId, turnId: null, dispatchError }
          }
        } finally {
          libClient.close()
          reviewer.close()
        }
      })

      // ---- S3：拒绝（cancel）→ 命令不落盘、轮次照常终结 ----
      await runSection('s3', async () => {
        const { threadId } = await createDeliveryThread(lab, projectId, 'nc-s3')
        const gate = createApprovalGate({ threadId, workspaceRoot: workspace, tag: 'nc-s3', decision: 'cancel' })
        const reviewer = await openRawClient({ lab, name: 'nc-reviewer-s3', gate })
        await reviewer.call('thread/resume', { threadId })
        try {
          const dispatcher = await lab.connect('nc-dispatcher-s3')
          let turnId
          try {
            turnId = await dispatchTurn({ session: dispatcher, threadId, tag: 'nc-s3' })
          } finally {
            dispatcher.close()
          }
          const reviewerSaw = await reviewer.waitFor(() => gate.arrivals.length > 0, 15000)
          const { sawIdle, read } = await reviewer.waitThreadIdle(threadId, 30000)
          const turnStatus = (read.thread?.turns ?? []).find((turn) => turn.id === turnId)?.status ?? 'unknown'
          const markerRan = readMarkers(workspace).includes('ran nc-s3')
          report.sections.s3 = {
            threadId, turnId,
            reviewerSawRequest: reviewerSaw, reviewerCancelled: gate.cancelled,
            markerRan,
            turnSettled: sawIdle, turnStatus,
            denialOutputToModel: denialOutputs['nc-s3'] ?? null,
            outcome: classifyApprovalOutcome({ requestSeen: reviewerSaw, decided: gate.cancelled > 0, commandRan: markerRan ? null : false, turnTerminal: sawIdle }),
          }
        } finally {
          reviewer.close()
        }
      })

      // ---- S4：审批悬而未决时审批人断线 ----
      await runSection('s4', async () => {
        const { threadId } = await createDeliveryThread(lab, projectId, 'nc-s4')
        // 只记录、不裁决的审批观察器：请求到达即掉线，观察服务侧后续表现。
        const arrivals = []
        const reviewer = await openRawClient({ lab, name: 'nc-reviewer-s4' })
        await reviewer.call('thread/resume', { threadId })
        reviewer.setGate({ arrivals, inspect(message) {
          if (message?.method === 'item/commandExecution/requestApproval') arrivals.push({ at: Date.now(), id: message.id })
          return false
        } })
        try {
          const dispatcher = await lab.connect('nc-dispatcher-s4')
          let turnId
          try {
            turnId = await dispatchTurn({ session: dispatcher, threadId, tag: 'nc-s4' })
          } finally {
            dispatcher.close()
          }
          const requestSeen = await reviewer.waitFor(() => arrivals.length > 0, 15000)
          const watcherRequestsBeforeDrop = watcher.serverRequests.length
          reviewer.close() // 断线：不作答直接掉线
          const watcherSawAfterDrop = await watcher.waitFor(
            () => watcher.serverRequests.slice(watcherRequestsBeforeDrop).some((request) => request.method === 'item/commandExecution/requestApproval'),
            5000,
          )
          const { sawIdle: settledWhileAlone, read: aloneRead } = await watcher.waitThreadIdle(threadId, 15000)
          let interruptedByProbe = false
          if (!settledWhileAlone) {
            // 观察窗关闭仍有悬起轮次：探针按自身清理义务打断它，并把这一干预如实记下来。
            const cleaner = await lab.connect('nc-s4-cleaner')
            try {
              await cleaner.call('turn/interrupt', { threadId, turnId })
              interruptedByProbe = true
            } finally {
              cleaner.close()
            }
          }
          const finalRead = interruptedByProbe ? await watcher.readThread(threadId) : aloneRead
          report.sections.s4 = {
            threadId, turnId,
            requestSeen,
            watcherSawRequestAfterReviewerDrop: watcherSawAfterDrop,
            settledWhileAlone, interruptedByProbe,
            markerRan: readMarkers(workspace).includes('ran nc-s4'),
            finalTurnStatus: (finalRead.thread?.turns ?? []).find((turn) => turn.id === turnId)?.status ?? 'unknown',
          }
        } finally {
          if (!reviewer.closed) reviewer.close()
        }
      })

      // ---- S5：绑定审批人应答本轮；结束后由全新连接按 ID 重读复核 ----
      await runSection('s5', async () => {
        const { threadId } = await createDeliveryThread(lab, projectId, 'nc-s5')
        const gate = createApprovalGate({ threadId, workspaceRoot: workspace, tag: 'nc-s5', decision: 'accept' })
        const reviewer = await openRawClient({ lab, name: 'nc-reviewer-s5', gate })
        await reviewer.call('thread/resume', { threadId })
        let turnId
        let sawIdle = false
        let read = null
        let reviewerSaw = false
        try {
          const dispatcher = await lab.connect('nc-dispatcher-s5')
          try {
            turnId = await dispatchTurn({ session: dispatcher, threadId, tag: 'nc-s5' })
          } finally {
            dispatcher.close()
          }
          reviewerSaw = await reviewer.waitFor(() => gate.arrivals.length > 0, 15000)
          const settled = await reviewer.waitThreadIdle(threadId, 25000)
          sawIdle = settled.sawIdle
          read = settled.read
        } finally {
          reviewer.close()
        }
        // 断线后按 ID 重读：新连接复核同一轮次的终态（「重连后重验可见性」的协议读数）。
        const rejoin = await openRawClient({ lab, name: 'nc-rejoin-s5' })
        try {
          const rejoinRead = await rejoin.readThread(threadId).catch((error) => ({ error: error instanceof Error ? error.message : String(error) }))
          const markerRan = readMarkers(workspace).includes('ran nc-s5')
          report.sections.s5 = {
            threadId, turnId,
            reviewerBoundBeforeTurn: true,
            reviewerSawRequest: reviewerSaw, reviewerAccepted: gate.accepted,
            markerRan,
            settled: sawIdle,
            finalTurnStatus: (read?.thread?.turns ?? []).find((turn) => turn.id === turnId)?.status ?? 'unknown',
            rejoinReadThreadStatus: rejoinRead.thread?.status?.type ?? rejoinRead.error ?? 'unknown',
            rejoinTurnStatus: (rejoinRead.thread?.turns ?? []).find((turn) => turn.id === turnId)?.status ?? 'unknown',
            outcome: classifyApprovalOutcome({ requestSeen: reviewerSaw, decided: gate.accepted > 0, commandRan: markerRan, turnTerminal: sawIdle }),
          }
        } finally {
          rejoin.close()
        }
      })
    } finally {
      watcher.close()
    }

    report.sections.mockRequests = lab.mock.requests.map((request) => ({ model: request.model, reasoningEffort: request.reasoningEffort, inputHasTag: TAGS.filter((tag) => JSON.stringify(request.input ?? []).includes(`[${tag}]`)) }))
    report.finishedAt = new Date().toISOString()
    report.timings = timings
    report.elapsedMs = Date.now() - Date.parse(report.startedAt)
  } finally {
    await closeLabQuietly(lab)
  }

  const json = JSON.stringify(report, null, 2)
  if (typeof args.out === 'string') {
    mkdirSync(resolve(args.out, '..'), { recursive: true })
    writeFileSync(args.out, `${json}\n`, 'utf8')
  }
  console.log(`[native-compat] workspace-approval probe ${report.startedAt} -> ${report.finishedAt} (${(report.elapsedMs / 1000).toFixed(1)}s)`)
  for (const key of ['s0', 's1', 's2a', 's2b', 's3', 's4', 's5']) {
    const section = report.sections[key]
    if (section === undefined) { console.log(`[native-compat] ${key}: (missing)`); continue }
    console.log(`[native-compat] ${key}: ${summarizeSection(key, section)}`)
  }
  if (typeof args.out === 'string') console.log(`[native-compat] full report: ${args.out}`)
}

function summarizeSection(key, section) {
  switch (key) {
    case 's0': return `mcp entries=${JSON.stringify(section.mcpServerEntries.map((entry) => entry.name))}, codex_app present=${section.codexAppPresent}`
    case 's1': return `:workspace verdict=${section.confirmed.verdict}, unknown-profile verdict=${section.unknownProfile.verdict}, legacy sandbox=${JSON.stringify(section.legacySandbox.reading.effective)}`
    case 's2a': return `reviewer saw=${section.reviewerSawRequest}, accepted=${section.reviewerAccepted}, marker=${section.markerRan}, settled=${section.turnSettled}`
    case 's2b': return `libClient saw=${section.libSawRequest ?? 'n/a'}, marker=${section.markerRan ?? 'n/a'}, settled=${section.turnSettled ?? 'n/a'}${section.dispatchError !== undefined ? `, dispatchError=${section.dispatchError}` : ''}`
    case 's3': return `cancel decided=${section.reviewerCancelled}, marker ran=${section.markerRan}, turn=${section.turnStatus}`
    case 's4': return `request seen=${section.requestSeen}, settled alone=${section.settledWhileAlone}, probe-interrupted=${section.interruptedByProbe}, final=${section.finalTurnStatus}`
    case 's5': return `rejoin reviewer accepted=${section.reviewerAccepted}, marker=${section.markerRan}, rejoin read=${section.rejoinReadThreadStatus}/${section.rejoinTurnStatus}`
    default: return '(unknown section)'
  }
}

const invokedDirectly = process.argv[1] !== undefined && fileURLToPath(import.meta.url) === resolve(process.argv[1])
if (invokedDirectly) {
  main().catch((error) => {
    console.error(`[native-compat] probe failed: ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  })
}
