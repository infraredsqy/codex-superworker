#!/usr/bin/env node
/**
 * codex_app 原生工具四层能力探测（离线、隔离、只读安装件；本探针不触碰桌面与日常配置）。
 *
 * 用途：对「共享启动（方案 A）」下桌面原生工具 codex_app 的四个层次逐一取证并给出三态结论：
 *   1. 安装   — 本机插件缓存里有没有 codex-app-tools（只读清单）；
 *   2. 注册   — .mcp.json manifest 的默认开关、所需环境变量、逐工具审批模式；
 *              （JSON 另附 registrationActiveInSharedMode：共享形态注册是否被 manifest 证明不生效）
 *   3. 可列   — 把安装件 stdio 入口放进一次性临时目录净环境启动，走 initialize + tools/list；
 *   4. 调用   — 需要桌面进程树（管道 + 宿主身份 + 父进程绑定），离线探针固定记 unavailable，
 *                并指向普通启动的现场阳性证据（主树 .tmp/b-compat/RESULTS.md）。
 *
 * 复跑：
 *   node experiments/native-compat/probe-native-tools.mjs [--app-tools-dir <缓存目录>] [--out <json路径>]
 * 安装层缺目录时三态记 unavailable/unknown，探针本身照常完成（exit 0）。
 *
 * 纪律：临时目录 + 死代理；子进程 windowsHide；不复制任何凭据；只读安装件。
 */
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  classifyInstall, classifyManifest, classifyRegistrationActiveInSharedMode, classifyToolsListing, STATE,
} from './native-compat-lib.mjs'

const PROBE_TIMEOUT_MS = 8000

function parseArgs(argv) {
  const out = { appToolsDir: process.env.SW_APP_TOOLS_DIR ?? null, out: null }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--app-tools-dir') out.appToolsDir = resolve(argv[++i])
    else if (arg === '--out') out.out = resolve(argv[++i])
    else if (arg === '--help' || arg === '-h') out.help = true
    else throw new Error(`unknown argument: ${arg}`)
  }
  return out
}

/** 定位安装件目录：显式目录或默认插件缓存；返回带 server.mjs 与 .mcp.json 的最新版本目录。 */
function resolveAppTools(explicit) {
  const root = typeof explicit === 'string' && explicit.length > 0 ? explicit : join(homedir(), '.codex', 'plugins', 'cache', 'openai-bundled', 'codex-app-tools')
  if (!existsSync(root) || !statSync(root).isDirectory()) return { found: false, root }
  const versions = readdirSync(root).filter((name) => existsSync(join(root, name, 'server.mjs'))).sort()
  if (versions.length === 0) return { found: true, root, version: null, dir: root, entry: null, manifest: null }
  const version = versions.at(-1)
  const dir = join(root, version)
  const entry = join(dir, 'server.mjs')
  const manifest = join(dir, '.mcp.json')
  return { found: true, root, version, dir, entry, manifest: existsSync(manifest) ? manifest : null }
}

function readManifest(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
}

/** 不拽住事件循环的休眠：仅用于清理竞速的兜底，超时与否都不妨碍进程正常退出。 */
const sleepLoose = (ms) => new Promise((resolveSleep) => {
  const timer = setTimeout(resolveSleep, ms)
  timer.unref()
})

/** 离线 stdio 对照：一次性临时目录 + 死代理净环境里走 initialize 与 tools/list。 */
async function offlineToolsListing(entry) {
  const home = mkdtempSync(join(tmpdir(), 'sw-native-compat-'))
  const env = {
    SystemRoot: process.env.SystemRoot,
    ComSpec: process.env.ComSpec,
    PATH: process.env.PATH,
    USERPROFILE: home,
    HOME: home,
    CODEX_HOME: home,
    APPDATA: home,
    LOCALAPPDATA: home,
    TEMP: home,
    TMP: home,
    HTTP_PROXY: 'http://127.0.0.1:1',
    HTTPS_PROXY: 'http://127.0.0.1:1',
  }
  let child
  let control = null
  let exitMs = null
  try {
    const phaseAt = { spawn: Date.now() }
    child = spawn(process.execPath, [entry], { cwd: home, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
    let stderrTail = ''
    child.stderr.on('data', (chunk) => { stderrTail = `${stderrTail}${chunk.toString('utf8')}`.slice(-2000) })
    const lines = createInterface({ input: child.stdout })
    const iterator = lines[Symbol.asyncIterator]()
    const write = (message) => { child.stdin.write(`${JSON.stringify(message)}\n`) }
    const waitFor = async (predicate) => {
      const deadline = Date.now() + PROBE_TIMEOUT_MS
      for (;;) {
        if (child.exitCode !== null) throw new Error(`stdio entry exited early (code ${child.exitCode}); stderr: ${stderrTail.slice(-300)}`)
        let settleTimer = null
        try {
          // 兜底定时器在应答到达时立即清除：拖住事件循环的只有真正需要的等待。
          const timeout = new Promise((resolveTimeout) => {
            settleTimer = setTimeout(() => resolveTimeout(null), Math.max(deadline - Date.now(), 50))
          })
          const next = await Promise.race([
            iterator.next().then((step) => step),
            timeout,
          ])
          if (next === null || next.done) throw new Error(`stdio entry stopped answering; stderr: ${stderrTail.slice(-300)}`)
          let message
          try { message = JSON.parse(next.value) } catch { continue }
          if (predicate(message)) return message
        } finally {
          if (settleTimer !== null) clearTimeout(settleTimer)
        }
      }
    }
    write({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'sw-native-compat-probe', version: '0.1.0' } } })
    const initMessage = await waitFor((message) => message.id === 1)
    phaseAt.initialize = Date.now()
    const initializeOk = initMessage.result?.serverInfo !== undefined
    write({ jsonrpc: '2.0', method: 'notifications/initialized' })
    write({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })
    const listMessage = await waitFor((message) => message.id === 2)
    phaseAt.listed = Date.now()
    const listingError = listMessage.error !== undefined ? String(listMessage.error.message ?? JSON.stringify(listMessage.error)) : null
    control = {
      initializeOk,
      serverInfo: initMessage.result?.serverInfo ?? null,
      listingError,
      listing: listMessage.result ?? null,
      phaseAt,
      error: null,
      cleanup: () => { try { child.stdin.end() } catch { /* already gone */ } },
    }
    return control
  } catch (error) {
    control = {
      initializeOk: false,
      serverInfo: null,
      listingError: null,
      listing: null,
      phaseAt: null,
      error: error instanceof Error ? error.message : String(error),
      cleanup: () => { /* nothing started or already gone */ },
    }
    return control
  } finally {
    if (child !== undefined) {
      // 收尾等的是子进程自己退出：EOF 让入口自行收摊（spawn 出的子进程也随它退场），
      // 硬杀只是兜底；两路都挂事件，靠竞速裁决，不做轮询。
      const exitStartedAt = Date.now()
      const exited = new Promise((resolveExit) => {
        if (child.exitCode !== null) resolveExit()
        else child.once('exit', resolveExit)
      })
      try { child.stdin.end() } catch { /* already gone */ }
      const hardStop = sleepLoose(1500).then(() => { try { child.kill() } catch { /* already gone */ } })
      await Promise.race([exited, hardStop])
      await Promise.race([exited, sleepLoose(500)])
      exitMs = Date.now() - exitStartedAt
    }
    for (let attempt = 0; attempt < 6; attempt += 1) {
      try { rmSync(home, { recursive: true, force: true, maxRetries: 1 }); break } catch { await sleepLoose(100) }
    }
    if (control !== null) control.exitMs = exitMs
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help === true) {
    console.log('usage: node experiments/native-compat/probe-native-tools.mjs [--app-tools-dir <dir>] [--out <json>]')
    return
  }
  const startedAt = new Date().toISOString()
  const resolved = resolveAppTools(args.appToolsDir)
  const install = classifyInstall({
    dirFound: resolved.found,
    version: resolved.version ?? null,
    serverFileExists: typeof resolved.entry === 'string' && existsSync(resolved.entry),
    manifestReadable: resolved.manifest !== null,
  })
  const manifest = resolved.manifest !== null ? readManifest(resolved.manifest) : null
  const registration = resolved.manifest !== null
    ? classifyManifest(manifest)
    : { state: STATE.UNKNOWN, reason: resolved.found ? 'no readable .mcp.json manifest in the cache' : 'no codex-app-tools cache on this machine' }
  // 注册层 JSON 的显式补充字段：manifest 事实在共享启动形态下能否生效（口径见 RESULTS.md 结论一览）。
  const registrationLayer = { ...registration, registrationActiveInSharedMode: classifyRegistrationActiveInSharedMode(registration) }

  let listable
  let offlineControl = null
  if (install.state === STATE.VERIFIED) {
    const control = await offlineToolsListing(resolved.entry)
    offlineControl = { initializeOk: control.initializeOk, serverInfo: control.serverInfo, listingError: control.listingError, tools: Array.isArray(control.listing?.tools) ? control.listing.tools.length : null, phaseAt: control.phaseAt ?? null, exitMs: control.exitMs ?? null, error: control.error }
    await control.cleanup()
    listable = classifyToolsListing(control)
  } else {
    listable = { state: STATE.UNKNOWN, reason: `install layer reads ${install.state}; the offline stdio control needs an installed entry (${install.reason})` }
  }

  const invocation = {
    state: STATE.UNAVAILABLE,
    reason: 'isolated probes cannot reach the desktop process tree (pipe + caller host id + parent binding), so the invocation layer stays out of reach here; the field positive control lives in the main-tree b-compat RESULTS (normal-start history read)',
  }

  const report = {
    probedAt: startedAt,
    probe: 'experiments/native-compat/probe-native-tools.mjs',
    environment: { node: process.version, platform: process.platform },
    appTools: {
      root: resolved.root,
      version: resolved.version ?? null,
      entry: typeof resolved.entry === 'string' && isAbsolute(resolved.entry) ? resolved.entry : null,
      manifestPath: resolved.manifest,
    },
    offlineControl,
    layers: { install, registration: registrationLayer, listable, invocation },
  }
  const json = JSON.stringify(report, null, 2)
  if (typeof args.out === 'string') {
    try {
      const { writeFileSync, mkdirSync } = await import('node:fs')
      mkdirSync(resolve(args.out, '..'), { recursive: true })
      writeFileSync(args.out, `${json}\n`, 'utf8')
    } catch (error) {
      console.error(`[native-compat] could not write the report file: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  console.log(`[native-compat] codex_app probe at ${startedAt} (node ${process.version}, ${process.platform})`)
  console.log(`[native-compat] install      : ${install.state} — ${install.reason}`)
  console.log(`[native-compat] registration : ${registration.state} — ${registration.reason}`)
  console.log(`[native-compat] registration (shared mode): ${registrationLayer.registrationActiveInSharedMode ?? 'unknown — activation is only decidable on a live connection'}`)
  console.log(`[native-compat] listable     : ${listable.state} — ${listable.reason}`)
  console.log(`[native-compat] invocation   : ${invocation.state} — ${invocation.reason}`)
  if (typeof args.out === 'string') console.log(`[native-compat] full report  : ${args.out}`)
}

const invokedDirectly = process.argv[1] !== undefined && fileURLToPath(import.meta.url) === resolve(process.argv[1])
if (invokedDirectly) {
  main().catch((error) => {
    console.error(`[native-compat] probe failed: ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  })
}
