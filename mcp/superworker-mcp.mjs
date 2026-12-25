#!/usr/bin/env node
/**
 * The Codex SuperWorker plugin's only MCP server: one stdio tool named `superworker`.
 *
 * Phase 1 is deliberately read-only. The tool answers help, `version`, `doctor`, `plan`, the
 * read-only planning surface (graph queries, `hosts` discovery with targeted per-host model
 * catalogs, `cycle preflight` selection checks and the no-side-effect `dispatch <cycle>
 * --dry-run` rehearsal) by calling the bundled DSH engine in this process. Every other word or
 * sub-verb is refused here by the read-only policy, before the engine or any child process is
 * touched: help flags and `help:true` never authorize a refused word, and there is no session
 * opener, no sidecar discovery for forwarding, no HTTP forwarding, no queue and no placeholder
 * record.
 */
import { spawn } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createHostsProbe } from './hosts-probe.mjs'

const MODULE_DIR = dirname(fileURLToPath(import.meta.url))
const PLUGIN_ROOT = resolve(MODULE_DIR, '..')
const DEFAULT_VENDOR_ROOT = join(PLUGIN_ROOT, 'vendor', 'superworker-core')
const PROTOCOL_VERSION = '2025-03-26'
const TOOL_NAME = 'superworker'
const HELP_WORDS = new Set(['help', '--help', '-h'])

/** Top-level words that never write and never touch a host. */
export const READ_ONLY_TOP = Object.freeze(['version', 'doctor', 'plan', 'hosts'])

/** The only sub-verbs exposed per group/plugin command in phase 1. */
export const READ_ONLY_SUBVERBS = Object.freeze({
  dag: Object.freeze(['list', 'info', 'context', 'search', 'open', 'validate', 'help']),
  cycle: Object.freeze(['list', 'current', 'show', 'preflight']),
  config: Object.freeze(['list', 'get', 'describe']),
  session: Object.freeze(['show', 'list']),
  instruction: Object.freeze(['list']),
  spark: Object.freeze(['list']),
})

/**
 * The read-only sub-verbs for `word`, or undefined. This allowlist is a plain object with
 * `Object.prototype`, so every lookup must be an own-property check: names such as
 * `constructor`, `toString`, `hasOwnProperty` or `__proto__` are untrusted input and unknown
 * words, never a read-only group.
 */
function readOnlySubverbsOf(word) {
  return typeof word === 'string' && Object.hasOwn(READ_ONLY_SUBVERBS, word) ? READ_ONLY_SUBVERBS[word] : undefined
}

/** Words whose effects are intentionally refused in phase 1 (for a precise refusal message). */
const SIDE_EFFECT_WORDS = new Set([
  'init', 'register', 'migrate', 'hold', 'settle', 'advance', 'clean-temp',
  'handoff', 'merge-ledger', 'roster', 'issue',
])

const INPUT_SCHEMA = {
  type: 'object',
  properties: {
    word: {
      type: 'string',
      description: 'The SuperWorker word to answer or run ("help" answers the index). Only phase-1 read-only words and their listed sub-verbs are accepted; omitted with help:true answers the index.',
    },
    args: {
      type: 'array',
      items: { type: 'string' },
      description: 'The rest of the word line. Never use --project here: the workspace is always the cwd argument.',
    },
    help: {
      type: 'boolean',
      description: 'true answers help for the read-only surface: the phase-1 notice plus upstream reference for the index (no word), a read-only word, or a read-only sub-verb. A help request for a refused word/sub-verb is refused too.',
    },
    cwd: {
      type: 'string',
      description: 'Absolute path to the active workspace root. Required for workspace-scoped words; help and version can be answered without it.',
    },
  },
  additionalProperties: false,
}

function objectOf(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : null
}

function jsonRpcResult(id, result) {
  return { jsonrpc: '2.0', id, result }
}

function jsonRpcError(id, code, message) {
  return { jsonrpc: '2.0', id, error: { code, message } }
}

/** A tool-level refusal/error: the protocol call succeeds, the result carries an explicit error. */
export function toolError(text) {
  return { content: [{ type: 'text', text }], isError: true }
}

/**
 * Validate the single tool's arguments strictly. Bad types or unknown properties are answered as
 * explicit errors instead of being coerced or silently dropped.
 */
export function validateToolArguments(raw) {
  if (raw === undefined || raw === null) return { ok: true, value: {} }
  const value = objectOf(raw)
  if (value === null) return { ok: false, error: 'superworker arguments must be a JSON object' }
  for (const key of Object.keys(value)) {
    if (!['word', 'args', 'help', 'cwd'].includes(key)) {
      return { ok: false, error: `unknown superworker argument "${key}" (allowed: word, args, help, cwd)` }
    }
  }
  const out = {}
  if (value.word !== undefined) {
    if (typeof value.word !== 'string' || value.word.trim() === '') {
      return { ok: false, error: 'word must be a non-empty string' }
    }
    out.word = value.word
  }
  if (value.args !== undefined) {
    if (!Array.isArray(value.args) || value.args.some((item) => typeof item !== 'string')) {
      return { ok: false, error: 'args must be an array of strings' }
    }
    out.args = [...value.args]
  }
  if (value.help !== undefined) {
    if (typeof value.help !== 'boolean') return { ok: false, error: 'help must be true or false' }
    out.help = value.help
  }
  if (value.cwd !== undefined) {
    if (typeof value.cwd !== 'string') return { ok: false, error: 'cwd must be a string containing an absolute directory path' }
    out.cwd = value.cwd
  }
  if (out.args !== undefined && out.args.length > 0 && out.word === undefined) {
    return { ok: false, error: 'args were given without word' }
  }
  return { ok: true, value: out }
}

/** Map the tool arguments onto the argv line the engine's `answer` reads. */
export function argvOf(args = {}) {
  const word = typeof args.word === 'string' && args.word !== '' ? args.word : undefined
  const rest = Array.isArray(args.args) ? args.args.filter((item) => typeof item === 'string') : []
  if (args.help === true) {
    if (word === undefined) return ['help']
    const last = rest[rest.length - 1]
    return last === '--help' || last === '-h' ? [word, ...rest] : [word, ...rest, '--help']
  }
  if (word === undefined) return ['help']
  return [word, ...rest]
}

function isHelpToken(token) {
  return token === '--help' || token === '-h'
}

/**
 * Whether the caller asked for help. This is a presentation request only and never an
 * authorization: `help:true`, the top-level help word, or a standalone help flag in the raw
 * arguments before `--`. A help token that a parser might consume as an option value cannot be
 * told apart here without trusting that parser, so it still counts as a help request; the policy
 * below then refuses any non-read-only word/sub-verb regardless, and an allowed read-only call
 * only ever gets its passive help page.
 */
export function isHelpRequest(args = {}) {
  if (args.help === true) return true
  const word = typeof args.word === 'string' && args.word !== '' ? args.word : undefined
  if (word === undefined || HELP_WORDS.has(word)) return true
  const rest = Array.isArray(args.args) ? args.args : []
  const subverbs = readOnlySubverbsOf(word)
  if (subverbs !== undefined) {
    const pluginWord = word === 'instruction' || word === 'spark'
    const first = pluginWord ? rest[0] : firstCoreSubverb(rest)
    if (first === 'help') return true
  }
  for (const item of rest) {
    if (item === '--') break
    if (isHelpToken(item)) return true
  }
  return false
}

/** The engine's group router takes the first token not starting with `-` as the sub-verb. */
function firstCoreSubverb(rest) {
  for (const item of rest) {
    if (typeof item === 'string' && !item.startsWith('-')) return item
  }
  return undefined
}

function refusedSubverb(word, subverbs, sub, kind) {
  return {
    allowed: false,
    scope: 'refused',
    reason: `\`${word} ${sub}\` is not a read-only ${kind}; phase 1 exposes only ${word} ${subverbs.join('/')}`,
  }
}

/** The dispatch options that take one value word (the engine reads the next token as the value). */
const DISPATCH_VALUE_FLAGS = new Set(['--model', '--project'])

/** The token the no-side-effect rehearsal is spelled with, bare and nowhere else. */
const REHEARSAL_FLAG = '--dry-run'

/**
 * One token's flag shape, mirroring the engine's own token reading (`words/argparse.ts`):
 * `--name`, `--name=value` and `-x` short spellings are flags; a negative number is a value.
 */
function dispatchFlagOf(token) {
  const at = token.indexOf('=')
  if (/^--/.test(token)) return { flag: at < 0 ? token : token.slice(0, at), inline: at < 0 ? undefined : token.slice(at + 1) }
  if (/^-[A-Za-z]/.test(token) && !/^-\d/.test(token)) return { flag: token, inline: undefined }
  return null
}

/**
 * Where the rehearsal marker sits on one `dispatch` line under the engine's own grammar —
 * judged by the parsed result, never by a raw token scan. The engine reads a value-taking
 * option's next token as its value even when that token spells a flag, and reads every word
 * after `--` as a positional, so a marker swallowed into a value slot or parked after the
 * terminator is not the rehearsal flag at all: it is a pseudo-rehearsal that a raw-token
 * whitelist would wrongly let through as the no-side-effect surface. Only the bare flag —
 * `--dry-run`, standing alone, consuming no value, before any `--` — is the rehearsal;
 * every other spelling (`--dry-run=true`, `--dryrun`) is absent.
 */
export function dispatchRehearsalReading(argv = []) {
  const list = Array.isArray(argv) ? argv : []
  let afterEnd = false
  let expectValue = false
  for (const token of list.slice(1)) {
    if (afterEnd) {
      if (token === REHEARSAL_FLAG) return 'pseudo-terminator'
      continue
    }
    if (token === '--') {
      afterEnd = true
      expectValue = false
      continue
    }
    const shape = dispatchFlagOf(token)
    if (shape === null) {
      expectValue = false
      continue
    }
    if (expectValue) {
      // The engine consumes this token as the pending option's value: a marker read here is
      // swallowed, so the line is a real dispatch wearing a rehearsal word.
      if (token === REHEARSAL_FLAG) return 'pseudo-value'
      expectValue = false
      continue
    }
    if (shape.flag === REHEARSAL_FLAG) return shape.inline === undefined ? 'rehearsal' : 'absent'
    if (DISPATCH_VALUE_FLAGS.has(shape.flag) && shape.inline === undefined) expectValue = true
  }
  return 'absent'
}

/**
 * Phase-1 policy for one raw argv line. `allowed` is true only for the explicit read-only
 * surface, regardless of `--help`/`-h` or `help:true`: help never widens the allowlist. `scope`
 * is `help`, `cwd-free` or `workspace`, telling the handler which seams an allowed call needs.
 */
export function evaluatePolicy(argv = []) {
  const list = Array.isArray(argv) ? argv : []
  const word = list[0]
  if (word === undefined || HELP_WORDS.has(word)) {
    return { allowed: true, scope: 'help' }
  }
  if (word === 'version') return { allowed: true, scope: 'cwd-free' }
  if (word === 'doctor') {
    if (list.slice(1).some((item) => item === '--fix' || (typeof item === 'string' && item.startsWith('--fix=')))) {
      return { allowed: false, scope: 'refused', reason: `\`doctor --fix\` writes to the checkout and is disabled in the read-only phase-1 entry` }
    }
    return { allowed: true, scope: 'workspace' }
  }
  if (word === 'plan') return { allowed: true, scope: 'workspace' }
  if (word === 'hosts') return { allowed: true, scope: 'hosts' }
  if (word === 'dispatch') {
    // Only the engine's own rehearsal is exposed: `dispatch <cycle> --dry-run` opens nothing,
    // claims nothing and writes nothing. A real dispatch — with or without any help flag — is
    // refused here. The rehearsal marker is judged by the parsed line: a marker the model or
    // project option swallowed as its value, or one parked after the `--` terminator, is a
    // pseudo-rehearsal refused here too, and every other spelling of the flag is refused with it.
    const rehearsal = dispatchRehearsalReading(list)
    if (rehearsal === 'pseudo-value') {
      return {
        allowed: false,
        scope: 'refused',
        reason: `\`dispatch\` was refused because its rehearsal marker \`${REHEARSAL_FLAG}\` was swallowed as an option's value (the option before it is missing its value), so this line is a real dispatch, not the no-side-effect rehearsal; pass the option a value or drop it, and spell the rehearsal as \`dispatch <cycle> --dry-run\``,
      }
    }
    if (rehearsal === 'pseudo-terminator') {
      return {
        allowed: false,
        scope: 'refused',
        reason: `\`dispatch\` was refused because its rehearsal marker \`${REHEARSAL_FLAG}\` appears after the options terminator \`--\`, where it is a positional word, not the rehearsal flag; only the no-side-effect rehearsal \`dispatch <cycle> --dry-run\` is exposed`,
      }
    }
    if (rehearsal !== 'rehearsal') {
      return {
        allowed: false,
        scope: 'refused',
        reason: '`dispatch` would open real sessions and is refused in the read-only phase-1 entry; only the no-side-effect rehearsal `dispatch <cycle> --dry-run` is exposed',
      }
    }
    return { allowed: true, scope: 'workspace', word, sub: 'dry-run' }
  }
  const subverbs = readOnlySubverbsOf(word)
  if (subverbs !== undefined) {
    const rest = list.slice(1)
    const pluginWord = word === 'instruction' || word === 'spark'
    const sub = pluginWord ? rest[0] : firstCoreSubverb(rest)
    if (sub === undefined || isHelpToken(sub) || sub === 'help') {
      // A group word with no sub-verb can only answer its listing/help or a usage error.
      return { allowed: true, scope: 'help' }
    }
    if (subverbs.includes(sub)) return { allowed: true, scope: 'workspace', word, sub }
    return refusedSubverb(word, subverbs, String(sub), pluginWord ? 'plugin command' : 'query')
  }
  if (SIDE_EFFECT_WORDS.has(word)) {
    return {
      allowed: false,
      scope: 'refused',
      reason: `\`${word}\` is unavailable in the read-only phase-1 entry: it can write records, open or relay sessions, or probe other hosts`,
    }
  }
  return {
    allowed: false,
    scope: 'refused',
    reason: `unknown or unavailable word \`${word}\`; the phase-1 entry is read-only`,
  }
}

/**
 * `isHelpOnly` is a presentation predicate over an authorized line: true only when the call asks
 * for help and the read-only policy also allows its word/sub-verb. It is never authorization.
 */
export function isHelpOnly(args = {}, argv = []) {
  if (!isHelpRequest(args)) return false
  return evaluatePolicy(argv).allowed
}

/** The clean engine argv for an already-authorized help request. */
function helpArgvOf(args = {}) {
  const word = typeof args.word === 'string' && args.word !== '' ? args.word : undefined
  const rest = Array.isArray(args.args) ? args.args.filter((item) => typeof item === 'string') : []
  if (word === undefined || HELP_WORDS.has(word)) return ['help']
  const subverbs = readOnlySubverbsOf(word)
  if (subverbs === undefined) return [word, '--help']
  const pluginWord = word === 'instruction' || word === 'spark'
  const sub = pluginWord ? rest[0] : firstCoreSubverb(rest)
  if (sub === 'help') return [word, 'help']
  if (sub !== undefined && subverbs.includes(sub)) return [word, sub, '--help']
  return [word, '--help']
}

/** The phase-1 allowed/refused notice placed ahead of upstream help reference text. */
export function phaseOneHelpNotice(language = 'zh') {
  if (typeof language === 'string' && language.toLowerCase().startsWith('en')) {
    return '> **Codex phase-1 read-only help (takes precedence over the upstream reference below)**: this plugin production entry currently exposes only these read-only capabilities — help (`help:true` / `word:"help"`), `version`, `doctor` (without `--fix`), `plan` (graph reading: upstream / ready items / next step / blocking reasons), `dag list|info|context|search|open|validate|help`, `cycle list|current|show|preflight`, `config list|get|describe`, `session show|list`, `instruction list`, `spark list`, `hosts` (discover reachable hosts first) and `hosts --models <host>` (targeted model catalog of one named host only, never fanned out), and `dispatch <cycle> --dry-run` (a no-side-effect dispatch rehearsal: nothing claimed, nothing written, no session opened). Every other word and sub-verb (including `init`, `register`, `migrate`, `hold`, `settle`, `advance`, `dispatch` without `--dry-run`, `clean-temp`, `handoff`, `merge-ledger`, `roster`, `issue`, `doctor --fix`, `config set`, `config unset`, `dag add`, `dag update`, `dag rm`, `dag split`, `cycle create`, `cycle start`, `cycle add`, `instruction add`, `instruction resolve`, `instruction rm`, `instruction revive`, `spark add`, `spark promote`, `spark done`, `spark drop` and any unlisted writing/dispatching sub-verb) is refused in this phase: no ledger write, no claim or placeholder, no session opened, nothing queued or forwarded. A help request for a refused word or sub-verb is refused too. Host and model listings are planning readings only: listing a model does not mean execution capability exists, and this entry never dispatches anything. The text below is the bundled upstream engine\'s help verbatim, kept only as read-only reference; it does not mean those capabilities are exposed. Installing the plugin, reading help or inspecting a workspace never authorizes running tasks.'
  }
  return '> **Codex 第一阶段只读帮助（优先于下方上游参考）**：本插件生产入口目前只开放以下只读能力——帮助（`help:true` / `word:"help"`）、`version`、`doctor`（不含 `--fix`）、`plan`（读图：上游 / 就绪项 / 下一步 / 阻塞原因）、`dag list|info|context|search|open|validate|help`、`cycle list|current|show|preflight`、`config list|get|describe`、`session show|list`、`instruction list`、`spark list`、`hosts`（先发现可达宿主）与 `hosts --models <host>`（只向点名宿主定向查询模型，不群发拉取），以及 `dispatch <cycle> --dry-run`（无副作用的派发预演：不认领、不落盘、不开会话）。其余词与子词（包括 `init`、`register`、`migrate`、`hold`、`settle`、`advance`、不带 `--dry-run` 的 `dispatch`、`clean-temp`、`handoff`、`merge-ledger`、`roster`、`issue`、`doctor --fix`、`config set`、`config unset`、`dag add`、`dag update`、`dag rm`、`dag split`、`cycle create`、`cycle start`、`cycle add`、`instruction add`、`instruction resolve`、`instruction rm`、`instruction revive`、`spark add`、`spark promote`、`spark done`、`spark drop` 及未列出的写入/派发子词）在本阶段一律被拒绝：不写台账、不认领或占位、不开会话、不排队、不转发。对未开放的词或子词请求帮助也会被拒绝。宿主与模型清单只是规划读数：列得出模型不代表已具备执行能力，本入口不会派发任何任务。下方是随包上游引擎的帮助原文，仅作只读参照，不代表这些能力已经开放；安装插件、读取帮助或探查工作区都不构成运行任务的授权。'
}

/**
 * The hidden-window git runner the engine's read-only `doctor` uses to ask repository facts. It
 * never opens a shell or a console window; a missing git answers 127 with the reason on stderr.
 */
export function hostGitRunner() {
  return {
    run(cwd, args) {
      return new Promise((resolveRun) => {
        let stdout = ''
        let stderr = ''
        let finished = false
        const finish = (result) => {
          if (finished) return
          finished = true
          clearTimeout(timer)
          resolveRun(result)
        }
        let child
        try {
          child = spawn('git', [...args], { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
        } catch (error) {
          resolveRun({ code: 127, stdout: '', stderr: `${error instanceof Error ? error.message : String(error)}\n` })
          return
        }
        const timer = setTimeout(() => {
          try { child.kill() } catch { /* already gone */ }
          finish({ code: 1, stdout, stderr: `${stderr}git timed out\n` })
        }, 5000)
        child.stdout.on('data', (chunk) => { stdout += chunk.toString() })
        child.stderr.on('data', (chunk) => { stderr += chunk.toString() })
        child.on('error', (error) => finish({ code: 127, stdout, stderr: `${stderr}${error.message}\n` }))
        child.on('close', (code) => finish({ code: code ?? 1, stdout, stderr }))
      })
    },
  }
}

async function readPluginMetadata() {
  let version = '0.1.0'
  let language = 'zh'
  try {
    const manifest = JSON.parse(readFileSync(join(PLUGIN_ROOT, 'plugin.json'), 'utf8'))
    if (typeof manifest?.version === 'string' && manifest.version.length > 0) version = manifest.version
  } catch { /* keep the packaged fallback */ }
  try {
    const syncManifest = JSON.parse(readFileSync(join(PLUGIN_ROOT, 'sync-manifest.json'), 'utf8'))
    if (typeof syncManifest?.language === 'string' && syncManifest.language.length > 0) language = syncManifest.language
  } catch { /* keep the packaged fallback */ }
  return { version, language }
}

function validateAbsoluteDirectory(raw, label) {
  if (typeof raw !== 'string' || raw.trim() === '') return { ok: false, error: `${label} must be a non-empty absolute directory path` }
  if (!isAbsolute(raw)) return { ok: false, error: `${label} must be an absolute path: ${JSON.stringify(raw)}` }
  let info
  try {
    info = statSync(raw)
  } catch (error) {
    return { ok: false, error: `${label} does not exist or cannot be read: ${raw} (${error?.code ?? 'error'})` }
  }
  if (!info.isDirectory()) return { ok: false, error: `${label} is not a directory: ${raw}` }
  return { ok: true, path: raw }
}

/**
 * Collect `--project <path>` / `--project=<path>` tokens. They are allowed only when they merely
 * repeat the workspace already supplied in cwd (or its resolved main-tree root), never to jump to
 * another repository.
 */
function projectOverridesOf(argv) {
  const values = []
  for (let i = 0; i < argv.length; i += 1) {
    const item = argv[i]
    if (item === '--project') {
      values.push(argv[i + 1])
      i += 1
    } else if (item.startsWith('--project=')) {
      values.push(item.slice('--project='.length))
    }
  }
  return values
}

/**
 * Build one MCP handler. Tests can hand in an isolated `homeDir`, `vendorRoot` and `language`;
 * the production stdio entry uses the packaged vendor root and the engine's normal home default.
 */
export function createMcpHandler({ vendorRoot = DEFAULT_VENDOR_ROOT, homeDir, language, pluginRoot = PLUGIN_ROOT, gitRunner = hostGitRunner(), hostsProbe } = {}) {
  let enginePromise
  const getEngine = () => {
    if (enginePromise === undefined) {
      enginePromise = import(pathToFileURL(join(vendorRoot, 'dist', 'index.mjs')).href)
    }
    return enginePromise
  }
  const metadataPromise = readPluginMetadata()
  const pluginsDir = join(vendorRoot, 'plugins')
  const neutralRoot = pluginRoot
  // One probe per handler: door discovery, targeted per-host model catalogs (the driving host's
  // local Codex catalog included) and the read-only preflight checks `cycle preflight` asks for.
  // Tests may hand a complete probe in; production builds the real one.
  const probe = hostsProbe ?? createHostsProbe(homeDir === undefined ? {} : { homeDir })

  async function callTool(rawArguments) {
    const validated = validateToolArguments(rawArguments)
    if (!validated.ok) return { result: toolError(`Invalid arguments for superworker: ${validated.error}. Nothing was run.`) }
    const args = validated.value
    const argv = argvOf(args)
    // Authorization comes first and depends only on the read-only word/sub-verb surface. Help
    // flags, `help:true`, trailing option values and synthetic `--help` never skip this gate.
    const policy = evaluatePolicy(argv)
    if (!policy.allowed) {
      return { result: toolError(
        `Refused by the Codex SuperWorker read-only phase-1 entry: ${policy.reason}. Nothing was changed, no session was opened, nothing was queued or forwarded to another host. Use help:true to see the phase-1 allowed read-only words and the upstream reference.`,
      ) }
    }

    const metadata = await metadataPromise
    const engine = await getEngine()
    const chosenLanguage = language ?? metadata.language

    if (isHelpRequest(args)) {
      let root = neutralRoot
      if (args.cwd !== undefined && args.cwd.trim() !== '') {
        const dir = validateAbsoluteDirectory(args.cwd, 'cwd')
        if (!dir.ok) return { result: toolError(`Invalid arguments for superworker: ${dir.error}. Nothing was run.`) }
        root = dir.path
      }
      const outcome = await engine.answer(helpArgvOf(args), {
        root,
        pluginsDir,
        packageRoot: vendorRoot,
        drivingHost: 'codex',
        language: chosenLanguage,
        homeDir: join(vendorRoot, '.help-neutral-home'),
        readInput: () => Promise.reject(new Error('an MCP tool call has no input stream')),
      })
      return { result: helpResult(outcome, chosenLanguage) }
    }

    if (policy.scope === 'cwd-free') {
      let root = neutralRoot
      if (args.cwd !== undefined && args.cwd.trim() !== '') {
        const dir = validateAbsoluteDirectory(args.cwd, 'cwd')
        if (!dir.ok) return { result: toolError(`Invalid arguments for superworker: ${dir.error}. Nothing was run.`) }
        root = dir.path
      }
      const outcome = await engine.answer(argv, {
        root,
        pluginsDir,
        packageRoot: vendorRoot,
        drivingHost: 'codex',
        language: chosenLanguage,
        homeDir: join(vendorRoot, '.help-neutral-home'),
        readInput: () => Promise.reject(new Error('an MCP tool call has no input stream')),
      })
      return { result: engineResult(outcome) }
    }

    // Host discovery and targeted model catalogs: machine-level planning reads. cwd is optional —
    // given, it only feeds the workspace's own route settings into the effort warnings.
    if (policy.scope === 'hosts') {
      let root = neutralRoot
      if (args.cwd !== undefined && args.cwd.trim() !== '') {
        const dir = validateAbsoluteDirectory(args.cwd, 'cwd')
        if (!dir.ok) return { result: toolError(`Invalid arguments for superworker: ${dir.error}. Nothing was run.`) }
        root = dir.path
      }
      const outcome = await engine.answer(argv, {
        root,
        pluginsDir,
        packageRoot: vendorRoot,
        drivingHost: 'codex',
        language: chosenLanguage,
        hostsProbe: probe,
        preflightHost: probe.preflight,
        readInput: () => Promise.reject(new Error('an MCP tool call has no input stream')),
        ...(homeDir === undefined ? {} : { homeDir }),
      })
      return { result: engineResult(outcome) }
    }

    if (policy.scope === 'help') {
      let root = neutralRoot
      if (args.cwd !== undefined && args.cwd.trim() !== '') {
        const dir = validateAbsoluteDirectory(args.cwd, 'cwd')
        if (!dir.ok) return { result: toolError(`Invalid arguments for superworker: ${dir.error}. Nothing was run.`) }
        root = dir.path
      }
      const outcome = await engine.answer(argv, {
        root,
        pluginsDir,
        packageRoot: vendorRoot,
        drivingHost: 'codex',
        language: chosenLanguage,
        homeDir: join(vendorRoot, '.help-neutral-home'),
        readInput: () => Promise.reject(new Error('an MCP tool call has no input stream')),
      })
      return { result: engineResult(outcome) }
    }

    // Workspace-scoped read-only queries: cwd is mandatory and must be a real SuperWorker root.
    if (args.cwd === undefined) {
      return { result: toolError('Invalid arguments for superworker: cwd is required for workspace-scoped words. Pass the absolute path of the project root that owns .superworker; no fallback to the user home or another repository was attempted.') }
    }
    const dir = validateAbsoluteDirectory(args.cwd, 'cwd')
    if (!dir.ok) return { result: toolError(`Invalid arguments for superworker: ${dir.error}. Nothing was run; no fallback to the user home or another repository was attempted.`) }
    const projectRoot = engine.projectRootOf(undefined, dir.path)
    let recordOk = false
    try { recordOk = statSync(join(projectRoot, '.superworker')).isDirectory() } catch { recordOk = false }
    if (!recordOk) {
      return { result: toolError(
        `Not a SuperWorker workspace: no .superworker record directory under ${projectRoot}${projectRoot !== dir.path ? ` (resolved from cwd ${dir.path})` : ''}. Nothing was read from the user home or another repository; pass the project root whose .superworker directory exists.`,
      ) }
    }
    // Never let an argument line redirect the query to another project or user directory. A
    // --project spelling that merely repeats cwd (or its linked-worktree main root) is accepted
    // because upstream skill lines such as `instruction list --project <root>` write it that way.
    const projectOverrides = projectOverridesOf(argv)
    for (const override of projectOverrides) {
      const resolvedOverride = typeof override === 'string' && override.trim() !== '' && isAbsolute(override) ? resolve(override) : null
      if (resolvedOverride === null || (resolvedOverride !== resolve(dir.path) && resolvedOverride !== resolve(projectRoot))) {
        return { result: toolError(`Invalid arguments for superworker: --project may only repeat the workspace root already passed in cwd (${dir.path}); redirecting to another repository or directory is not accepted. Nothing was run.`) }
      }
    }
    const io = {
      root: dir.path,
      pluginsDir,
      packageRoot: vendorRoot,
      drivingHost: 'codex',
      language: chosenLanguage,
      hostsProbe: probe,
      preflightHost: probe.preflight,
      git: gitRunner,
      readInput: () => Promise.reject(new Error('an MCP tool call has no input stream')),
      ...(homeDir === undefined ? {} : { homeDir }),
    }
    const outcome = await engine.answer(argv, io)
    return { result: engineResult(outcome) }
  }

  return async function handleMessage(message) {
    const object = objectOf(message)
    if (object === null) return jsonRpcError(null, -32600, 'Invalid Request')
    const hasId = Object.prototype.hasOwnProperty.call(object, 'id')
    const id = hasId ? object.id : null
    const method = object.method
    const params = objectOf(object.params) ?? {}
    if (!hasId) return null
    if (method === 'initialize') {
      const protocolVersion = typeof params.protocolVersion === 'string' && params.protocolVersion.length > 0
        ? params.protocolVersion
        : PROTOCOL_VERSION
      const metadata = await metadataPromise
      return jsonRpcResult(id, {
        protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: 'codex-superworker', version: metadata.version },
      })
    }
    if (method === 'ping') return jsonRpcResult(id, {})
    if (method === 'tools/list') {
      const engine = await getEngine()
      const index = engine.describe()
      const what = (index.shape.split('\n')[0] ?? 'superworker - the pipeline words').trim()
      return jsonRpcResult(id, {
        tools: [{
          name: TOOL_NAME,
          title: 'SuperWorker (read-only)',
          description: `${what}. One read-only planning tool for the active workspace passed in cwd. Phase 1 exposes only help, workspace checks (version/doctor without --fix), the read-only query allowlist, host discovery with targeted per-host model catalogs (hosts, hosts --models <host>), selection preflight (cycle preflight) and the no-side-effect dispatch rehearsal (dispatch <cycle> --dry-run). help:true answers the phase-1 allowed/refused notice plus the upstream reference for the read-only index, a read-only word, or a read-only sub-verb; a help request for a refused word or sub-verb is refused as well. Real dispatch, claim, write and relay words are refused whatever flags or help fields accompany them; host and model listings are planning readings only and never mean anything was dispatched.`,
          inputSchema: INPUT_SCHEMA,
          annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
        }],
      })
    }
    if (method === 'tools/call') {
      const name = params.name
      if (name !== TOOL_NAME) {
        return jsonRpcResult(id, toolError(`Unknown tool: ${String(name ?? '')}. This server exposes only the single \`${TOOL_NAME}\` tool.`))
      }
      try {
        const { result } = await callTool(params.arguments)
        return jsonRpcResult(id, result)
      } catch (error) {
        return jsonRpcResult(id, toolError(error instanceof Error ? error.message : String(error)))
      }
    }
    return jsonRpcError(id, -32601, `Method not found: ${String(method ?? '')}`)
  }
}

function engineResult(outcome) {
  const stdout = outcome.stdout ?? ''
  const stderr = outcome.stderr ?? ''
  const text = `${stdout}${stderr}${outcome.code === 0 ? '' : `\n(exit code ${outcome.code})`}`
  return {
    content: [{ type: 'text', text }],
    ...(outcome.code === 0 ? {} : { isError: true }),
  }
}

function helpResult(outcome, language) {
  if (outcome.code !== 0) return engineResult(outcome)
  const body = `${outcome.stdout ?? ''}${outcome.stderr ?? ''}`
  return {
    content: [{ type: 'text', text: `${phaseOneHelpNotice(language)}\n\n${body}` }],
  }
}

function isMainModule() {
  const entry = process.argv[1]
  if (entry === undefined) return false
  const self = resolve(fileURLToPath(import.meta.url))
  const target = resolve(entry)
  return process.platform === 'win32' ? self.toLowerCase() === target.toLowerCase() : self === target
}

if (isMainModule()) {
  const vendorRoot = process.env.SW_MCP_VENDOR_ROOT || DEFAULT_VENDOR_ROOT
  const handle = createMcpHandler({ vendorRoot })
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
  let queue = Promise.resolve()
  const write = (payload) => {
    try { process.stdout.write(`${JSON.stringify(payload)}\n`) } catch { /* closed pipe */ }
  }
  rl.on('line', (line) => {
    const trimmed = line.trim()
    if (trimmed.length === 0) return
    queue = queue.then(async () => {
      let message
      try {
        message = JSON.parse(trimmed)
      } catch {
        write(jsonRpcError(null, -32700, 'Parse error'))
        return
      }
      const response = await handle(message)
      if (response !== null) write(response)
    }).catch((error) => {
      process.stderr.write(`[codex-superworker-mcp] ${error instanceof Error ? error.stack || error.message : String(error)}\n`)
    })
  })
}
