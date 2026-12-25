#!/usr/bin/env node
/**
 * The Codex SuperWorker plugin's only MCP server: one stdio tool named `superworker`.
 *
 * The entry is a planning surface. It answers help, `version`, `doctor`, `plan`, the read-only
 * planning surface (graph queries, `hosts` discovery with targeted per-host model catalogs,
 * `cycle preflight` selection checks and the no-side-effect `dispatch <cycle> --dry-run`
 * rehearsal) and the planning-write surface (line creation `cycle create`, node creation and
 * batch creation `dag add`, edge wiring `dag depend`, in-workspace selection writes
 * `config set` — never the `--global` home layer — the plugin-side `node docs` helper for node
 * intention/spec documents, and the claim write `hold` that pins the selected task) by calling
 * the bundled DSH engine in this process. One authorized delivery exists beside the planning
 * surface: `dispatch <cycle>` with the explicit `authorize` payload naming exactly one held node
 * opens that one node's session through the bundled DSH executor at the local DSH inbound door —
 * an acceptance receipt only, never a settlement. Every other word or sub-verb — launch, relay,
 * close-out, settlement — is refused here by the policy, before the engine or any child process
 * is touched: help flags and `help:true` never authorize a refused word, an unauthorized real
 * dispatch is refused like every other side-effect word, and there is no sidecar discovery for
 * forwarding, no HTTP forwarding, no queue and no placeholder record.
 */
import { spawn } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { DESKTOP_HOST_WORD, createDesktopExecutor, deliveryRecordPathOf, patchDeliveryRecord, readDeliveryRecord, verifyDeliveryToken } from './desktop/executor.mjs'
import { verifyWorktreeAssociation } from './desktop/dispatch.mjs'
import { sameFilePath } from './desktop/session.mjs'
import { createDshExecutor, defaultDshDeps } from './dsh/dsh-dispatch.mjs'
import { createHostsProbe, resolveCodexExeDefault } from './hosts-probe.mjs'
import { nodeHelpText, runNodeDocs } from './planning-writes.mjs'

const MODULE_DIR = dirname(fileURLToPath(import.meta.url))
const PLUGIN_ROOT = resolve(MODULE_DIR, '..')
const DEFAULT_VENDOR_ROOT = join(PLUGIN_ROOT, 'vendor', 'superworker-core')
const PROTOCOL_VERSION = '2025-03-26'
const TOOL_NAME = 'superworker'
const HELP_WORDS = new Set(['help', '--help', '-h'])

/** Top-level words that never write and never touch a host. */
export const READ_ONLY_TOP = Object.freeze(['version', 'doctor', 'plan', 'hosts'])

/** The read-only sub-verbs exposed per group/plugin command (the never-writes tier). */
export const READ_ONLY_SUBVERBS = Object.freeze({
  dag: Object.freeze(['list', 'info', 'context', 'search', 'open', 'validate', 'help']),
  cycle: Object.freeze(['list', 'current', 'show', 'preflight']),
  config: Object.freeze(['list', 'get', 'describe']),
  session: Object.freeze(['show', 'list']),
  instruction: Object.freeze(['list']),
  spark: Object.freeze(['list']),
})

/**
 * The planning-write sub-verbs per group: ledger writes that shape the plan itself and stay
 * inside the workspace `cwd` names — creating a line, creating nodes (single and `--from-file`
 * batch, birth coloring with `--cycle`), wiring dependency edges, and writing selection knobs
 * (host/model/effort and friends) at the project, cycle or node layer only. The `--global`
 * layer of `config set` writes the user home and is refused separately; every other write
 * sub-verb stays refused for the downstream dispatch/relay work.
 */
export const PLANNING_WRITE_SUBVERBS = Object.freeze({
  dag: Object.freeze(['add', 'depend']),
  cycle: Object.freeze(['create']),
  config: Object.freeze(['set']),
})

/** The plugin-side planning helper word: `node docs` writes node intention/spec documents. */
export const PLANNING_HELPER_WORD = 'node'
export const PLANNING_HELPER_SUBVERBS = Object.freeze(['docs'])

/**
 * The read-only sub-verbs for `word`, or undefined. This allowlist is a plain object with
 * `Object.prototype`, so every lookup must be an own-property check: names such as
 * `constructor`, `toString`, `hasOwnProperty` or `__proto__` are untrusted input and unknown
 * words, never a read-only group.
 */
function readOnlySubverbsOf(word) {
  return typeof word === 'string' && Object.hasOwn(READ_ONLY_SUBVERBS, word) ? READ_ONLY_SUBVERBS[word] : undefined
}

/** The planning-write sub-verbs for `word`, or undefined — own-property checks only. */
function planningWriteSubverbsOf(word) {
  return typeof word === 'string' && Object.hasOwn(PLANNING_WRITE_SUBVERBS, word) ? PLANNING_WRITE_SUBVERBS[word] : undefined
}

/** Words whose effects are intentionally refused (for a precise refusal message). `hold` left the
 * set: the claim write that pins the selected task is an open planning write now. `handoff` and
 * `settle` left the set too: the close-out of a desktop-delivered node is open behind the
 * delivery credential that only its dispatched chat received — every other use is still refused
 * by the delivery gate below. */
const SIDE_EFFECT_WORDS = new Set([
  'init', 'register', 'migrate', 'advance', 'clean-temp',
  'merge-ledger', 'roster', 'issue',
])

/** The bare flag that carries the user's visible confirmation on the send step of a desktop
 * delivery. It never takes a value and never rides a dsh line. */
const DESKTOP_VISIBLE_FLAG = '--visible'

/** The machine-wide drill switch (`DSH_CONDUCT_SPAWN_DRY_RUN`), read with the engine's own rule:
 * trimmed, blank off, `0`/`false`/`False` off, everything else on. */
function envSpawnDrillSwitch(env = process.env) {
  const stated = typeof env.DSH_CONDUCT_SPAWN_DRY_RUN === 'string' ? env.DSH_CONDUCT_SPAWN_DRY_RUN.trim() : ''
  return stated !== '' && !['0', 'false', 'False'].includes(stated)
}

const INPUT_SCHEMA = {
  type: 'object',
  properties: {
    word: {
      type: 'string',
      description: 'The SuperWorker word to answer or run ("help" answers the index). Only the planning words are accepted: read-only words, the planning-write sub-verbs (dag add/dag depend, cycle create, config set at the project/cycle/node layers), the plugin-side helper word "node" with its "docs" sub-verb, and the delivery-scoped close-out words "handoff"/"settle" for a desktop-delivered node (they need the delivery credential); omitted with help:true answers the index.',
    },
    args: {
      type: 'array',
      items: { type: 'string' },
      description: 'The rest of the word line. Never use --project here: the workspace is always the cwd argument.',
    },
    help: {
      type: 'boolean',
      description: 'true answers help for the planning surface: the notice plus upstream reference for the index (no word), an open word, or an open sub-verb (the plugin-side "node docs" answers its own page). A help request for a refused word/sub-verb is refused too.',
    },
    cwd: {
      type: 'string',
      description: 'Absolute path to the active workspace root. Required for workspace-scoped words; help and version can be answered without it.',
    },
    authorize: {
      type: 'object',
      description: 'The dispatch authorization, only beside word:"dispatch" without --dry-run: { "node": "<node id>" } names exactly one node the user explicitly picked. One authorization covers that one node; the node must be pinned (held) by the named cycle and route at the dsh host (one-step door open) or the codex host (two-step desktop delivery: create, visible confirmation, then the same line with --visible sends the single turn). Without this payload a real dispatch is refused; the rehearsal never takes it.',
      additionalProperties: false,
      required: ['node'],
      properties: {
        node: { type: 'string', description: 'The selected node id (the one task this authorization covers).' },
      },
    },
    delivery: {
      type: 'object',
      description: 'The close-out credential, only beside word:"handoff" or word:"settle": { "token": "<delivery token>" } presents the token the dispatched desktop chat received in its prompt, authorizing the close-out of exactly that one node. Without it (or with a wrong token) the close-out is refused; on any other line it is a smuggled credential.',
      additionalProperties: false,
      required: ['token'],
      properties: {
        token: { type: 'string', description: 'The delivery token minted when the node was dispatched to the desktop.' },
      },
    },
    docs: {
      type: 'object',
      description: 'Only with word:"node", args:["docs"]: node id -> { "intention"?, "spec"? }, non-empty markdown bodies written to .superworker/nodes/<id>/{intention,spec}.md. Every named node must exist on the graph and not have started yet; one bad id or bad field refuses the whole call before anything is written.',
      additionalProperties: { type: 'object' },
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
    if (!['word', 'args', 'help', 'cwd', 'authorize', 'docs', 'delivery'].includes(key)) {
      return { ok: false, error: `unknown superworker argument "${key}" (allowed: word, args, help, cwd, authorize, docs, delivery)` }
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
  if (value.docs !== undefined) {
    const payload = value.docs
    if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
      return { ok: false, error: 'docs must be a JSON object mapping node ids to { intention?, spec? }' }
    }
    const shaped = {}
    for (const [id, body] of Object.entries(payload)) {
      if (body === null || typeof body !== 'object' || Array.isArray(body)) {
        return { ok: false, error: `docs["${id}"] must be an object with optional "intention" and "spec" string fields` }
      }
      const entry = {}
      for (const [field, text] of Object.entries(body)) {
        if (typeof text !== 'string' || text.trim() === '') {
          return { ok: false, error: `docs["${id}"].${field} must be a non-empty string` }
        }
        entry[field] = text
      }
      shaped[id] = entry
    }
    out.docs = shaped
  }
  if (value.authorize !== undefined) {
    const payload = value.authorize
    if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
      return { ok: false, error: 'authorize must be a JSON object { "node": "<node id>" }' }
    }
    const keys = Object.keys(payload)
    if (keys.length !== 1 || !keys.includes('node')) {
      return { ok: false, error: 'authorize names exactly one field, "node": the selected task this authorization covers' }
    }
    if (typeof payload.node !== 'string' || payload.node.trim() === '') {
      return { ok: false, error: 'authorize["node"] must be a non-empty string naming the selected node' }
    }
    out.authorize = { node: payload.node }
  }
  if (value.delivery !== undefined) {
    const payload = value.delivery
    if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
      return { ok: false, error: 'delivery must be a JSON object { "token": "<delivery token>" }' }
    }
    const keys = Object.keys(payload)
    if (keys.length !== 1 || !keys.includes('token')) {
      return { ok: false, error: 'delivery names exactly one field, "token": the close-out credential of a desktop-delivered node' }
    }
    if (typeof payload.token !== 'string' || payload.token.trim() === '') {
      return { ok: false, error: 'delivery["token"] must be a non-empty string' }
    }
    out.delivery = { token: payload.token }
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
    reason: `\`${word} ${sub}\` is not an open ${kind}; the planning entry exposes only ${word} ${subverbs.join('/')}`,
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
 * Planning-entry policy for one raw argv line. `allowed` is true only for the explicit
 * read-only and planning-write surface, regardless of `--help`/`-h` or `help:true`: help never
 * widens the allowlist. `scope` is `help`, `cwd-free`, `hosts`, `workspace` or `workspace-write`,
 * telling the handler which seams an allowed call needs.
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
      return { allowed: false, scope: 'refused', reason: '`doctor --fix` writes to the checkout and is disabled in the planning entry' }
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
      // A real dispatch line. It stays gated one step down: the tool answers only when the call
      // carries the explicit `authorize` payload naming one held node (and never when a help
      // flag rides along — help is a presentation request, never an authorization).
      if (list.slice(1).some((item) => isHelpToken(item))) {
        return {
          allowed: false,
          scope: 'refused',
          reason: '`dispatch` would open real sessions and a help request never authorizes one; only the no-side-effect rehearsal `dispatch <cycle> --dry-run` answers help, and a real dispatch needs the explicit `authorize` payload naming one held node',
        }
      }
      return { allowed: true, scope: 'dispatch', word, sub: 'real' }
    }
    return { allowed: true, scope: 'workspace', word, sub: 'dry-run' }
  }
  const subverbs = readOnlySubverbsOf(word)
  const writeSubverbs = planningWriteSubverbsOf(word)
  if (subverbs !== undefined || writeSubverbs !== undefined) {
    const rest = list.slice(1)
    const pluginWord = word === 'instruction' || word === 'spark'
    const sub = pluginWord ? rest[0] : firstCoreSubverb(rest)
    if (sub === undefined || isHelpToken(sub) || sub === 'help') {
      // A group word with no sub-verb can only answer its listing/help or a usage error.
      return { allowed: true, scope: 'help' }
    }
    if (subverbs !== undefined && subverbs.includes(sub)) return { allowed: true, scope: 'workspace', word, sub }
    if (writeSubverbs !== undefined && writeSubverbs.includes(sub)) {
      if (word === 'config' && sub === 'set') {
        // The global layer writes the user home (~/.superworker/config.json), outside every
        // workspace this entry may touch; only the project/cycle/node layers are planning
        // writes. Any spelling of the flag before the `--` terminator is the refusal, judged on
        // the token names — a `--global` parked after the terminator is a positional the engine
        // refuses as a usage error, never a layer choice.
        let afterEnd = false
        for (const item of rest) {
          if (item === '--') { afterEnd = true; continue }
          if (afterEnd) continue
          const shape = dispatchFlagOf(item)
          if (shape !== null && shape.flag === '--global') {
            return {
              allowed: false,
              scope: 'refused',
              reason: '`config set --global` writes the user home (~/.superworker/config.json) and is refused: this entry writes selection knobs only at the project, `--cycle <id>` or `--node <id>` layer of the workspace passed in cwd',
            }
          }
        }
      }
      return { allowed: true, scope: 'workspace-write', word, sub }
    }
    if (subverbs !== undefined) {
      return refusedSubverb(word, subverbs, String(sub), pluginWord ? 'plugin command' : 'query')
    }
    return {
      allowed: false,
      scope: 'refused',
      reason: `\`${word} ${sub}\` is not an open planning write; this entry writes only ${word} ${writeSubverbs.join('/')} inside the workspace passed in cwd`,
    }
  }
  if (word === PLANNING_HELPER_WORD) {
    const rest = list.slice(1)
    const sub = rest[0]
    if (sub === undefined || isHelpToken(sub) || sub === 'help') {
      // The helper word answers its own plugin-authored usage page.
      return { allowed: true, scope: 'help' }
    }
    if (PLANNING_HELPER_SUBVERBS.includes(sub)) return { allowed: true, scope: 'workspace-write', word, sub }
    return {
      allowed: false,
      scope: 'refused',
      reason: `\`node ${String(sub)}\` is not an open planning write; the plugin helper word \`node\` exposes only ${PLANNING_HELPER_SUBVERBS.join('/')}`,
    }
  }
  if (SIDE_EFFECT_WORDS.has(word)) {
    return {
      allowed: false,
      scope: 'refused',
      reason: `\`${word}\` is unavailable in the planning entry: it claims, launches, closes or relays work, and this entry leaves that to the downstream execution work`,
    }
  }
  if (word === 'hold') {
    // The claim write: pin the selected task onto the named line (coloring it in with the same
    // write). It shapes the plan; it opens nothing — the session is the authorized dispatch's act.
    return { allowed: true, scope: 'workspace-write', word, sub: 'hold' }
  }
  if (word === 'handoff' || word === 'settle') {
    // The close-out of one desktop-delivered node: allowed as a word, gated one step down by the
    // delivery credential minted for that node at dispatch time (the handler proves the token
    // against the workspace's delivery record). Without it the same refusal face as every other
    // side-effect word applies; help requests answer the passive page like every open word.
    return { allowed: true, scope: 'delivery', word, sub: word }
  }
  return {
    allowed: false,
    scope: 'refused',
    reason: `unknown or unavailable word \`${word}\`; the planning entry only answers its open words`,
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
  const writeSubverbs = planningWriteSubverbsOf(word)
  if (subverbs === undefined && writeSubverbs === undefined) return [word, '--help']
  const pluginWord = word === 'instruction' || word === 'spark'
  const sub = pluginWord ? rest[0] : firstCoreSubverb(rest)
  if (sub === 'help') return [word, 'help']
  if (sub !== undefined && ((subverbs !== undefined && subverbs.includes(sub)) || (writeSubverbs !== undefined && writeSubverbs.includes(sub)))) return [word, sub, '--help']
  return [word, '--help']
}

/** The planning-surface allowed/refused notice placed ahead of upstream help reference text. */
export function planningHelpNotice(language = 'zh') {
  if (typeof language === 'string' && language.toLowerCase().startsWith('en')) {
    return '> **Codex planning-entry help (takes precedence over the upstream reference below)**: this production entry is a planning surface. It reads back — help (`help:true` / `word:"help"`), `version`, `doctor` (without `--fix`), `plan` (graph reading: upstream / ready items / next step / blocking reasons), `dag list|info|context|search|open|validate|help`, `cycle list|current|show|preflight`, `config list|get|describe`, `session show|list`, `instruction list`, `spark list`, `hosts` (discover reachable hosts first) and `hosts --models <host>` (targeted model catalog of one named host only, never fanned out), plus the no-side-effect rehearsal `dispatch <cycle> --dry-run` — and it writes the plan itself: `cycle create` (create a line), `dag add` (one node or a `--from-file` batch, birth coloring with `--cycle`), `dag depend` (wire dependency edges), `config set` (selection knobs at the project, `--cycle <id>` or `--node <id>` layer; `--global` writes the user home and is refused), and `node docs` (the plugin helper word: its `docs` field writes `.superworker/nodes/<id>/intention.md` / `spec.md` for not-yet-started nodes), plus `hold <node> --cycle <line>` (pin the selected task onto the line; it opens no session). Planning writes act only on the workspace passed in `cwd`; a `--from-file` batch must be an absolute path inside that workspace. Real dispatch opens only on an explicit user authorization: `dispatch <cycle>` must carry the `authorize` payload (`{ "node": "<node id>" }`, naming exactly one held node) — one authorization covers that one node, and the request\'s own host word picks the face: the `dsh` host opens the chat through the shared engine claim, material and DSH executor path against the local DSH inbound door, while the `codex` host (the driving host) runs a two-step desktop delivery — the first call creates and names one new chat on the running desktop (no model request yet, and the shared service must have broadcast the creation), then, after the user confirms the chat is visible in the sidebar, the same line plus the bare `--visible` flag starts the single turn. Receipts are acceptance receipts, never settlements; an unclear receipt stays pending check, and nothing is ever re-dispatched automatically or polled. The close-out of a desktop-delivered node is the one scoped settlement: `handoff` and `settle` answer only when they carry the `delivery` credential (`{ "token": "..." }` — the token the dispatched chat received in its prompt, checked against the workspace\'s delivery record), so one chat can close out exactly its own node and nothing else; every other `handoff`/`settle` call is refused with the same face as the other side-effect words. Every other word and sub-verb is refused — including `init`, `register`, `migrate`, `advance`, `dispatch` without the `authorize` payload, `clean-temp`, `merge-ledger`, `roster`, `issue`, `doctor --fix`, `config unset`, `config set --global`, `dag update`, `dag rm`, `dag split`, `dag status`, `dag approve`, `dag revive`, `dag undepend`, `cycle start`, `cycle add`, `cycle pause`, `cycle resume`, `cycle rename`, `cycle close`, `cycle retry`, `cycle rm`, `instruction add`, `instruction resolve`, `instruction rm`, `instruction revive`, `spark add`, `spark promote`, `spark done`, `spark drop`, and every unlisted write/dispatch sub-verb: launch, unattended relay and close-out beyond the scoped delivery credential are downstream work this entry does not do — no session is opened (outside the authorized single-node dispatch), nothing is queued, nothing is forwarded. A help request for a refused word or sub-verb is refused as well. Host and model listings are planning reads only: listing a model does not mean execution capability exists; without the user\'s explicit authorization this entry dispatches nothing. The upstream engine help below is a read-only reference; installing the plugin, reading help or probing the workspace never authorizes running tasks.'
  }
  return '> **Codex 规划入口帮助（优先于下方上游参考）**：本生产入口是规划面。读回——帮助（`help:true` / `word:"help"`）、`version`、`doctor`（不含 `--fix`）、`plan`（读图：上游 / 就绪项 / 下一步 / 阻塞原因）、`dag list|info|context|search|open|validate|help`、`cycle list|current|show|preflight`、`config list|get|describe`、`session show|list`、`instruction list`、`spark list`、`hosts`（先发现可达宿主）与 `hosts --models <host>`（只向点名宿主定向查询模型，不群发拉取），外加无副作用的派发预演 `dispatch <cycle> --dry-run`；规划写入——建线 `cycle create`、建点与批量建点 `dag add`（含 `--from-file` 批量与 `--cycle` 出生染线）、连边 `dag depend`、选型写入 `config set`（仅项目 / `--cycle <id>` / `--node <id>` 层；`--global` 写用户主目录，一律拒绝）、节点意图与规格 `node docs`（插件辅助词：用 `docs` 字段为未开跑节点写 `.superworker/nodes/<id>/intention.md` 与 `spec.md`）、认领选中任务 `hold <node> --cycle <线名>`（把选中的点钉到线上，不开会话）。规划写入只作用于 `cwd` 指定的工作区；`--from-file` 批量文件必须是该工作区内的绝对路径。真实派发只在用户明确授权时开放：`dispatch <cycle>` 必须带 `authorize` 载荷（`{ "node": "<节点 id>" }`，点名恰好一个已认领节点）——一次授权只覆盖这一个节点，由请求自己的宿主词选择通道：`dsh` 宿主走共享引擎的认领、材料与 DSH 执行器，由本机 DSH 入站门牌接单；`codex` 宿主（驱动宿主）走两步桌面交付——第一次调用在正在运行的桌面上新建并命名一个聊天（尚无模型请求，且共享服务须已广播创建事件），待用户确认该聊天在桌面侧栏可见后，同一行再加裸旗标 `--visible` 才发出唯一一轮。回执只是接单回执、不是完成结算，回执不完整时保持待核对，绝不自动重发、不轮询。桌面派发节点的收尾是唯一放开的结算：`handoff` 与 `settle` 只在携带 `delivery` 凭据（`{ "token": "..." }`，即被派聊天在提示里收到的交付令牌，入口对照工作区的交付记录核验）时放行，一个聊天只能收尾它自己那个节点；其余任何 `handoff`/`settle` 调用都与其余副作用词一样被拒绝。其余词与子词一律被拒绝——包括 `init`、`register`、`migrate`、`advance`、不带 `authorize` 授权载荷的 `dispatch`、`clean-temp`、`merge-ledger`、`roster`、`issue`、`doctor --fix`、`config unset`、`config set --global`、`dag update`、`dag rm`、`dag split`、`dag status`、`dag approve`、`dag revive`、`dag undepend`、`cycle start`、`cycle add`、`cycle pause`、`cycle resume`、`cycle rename`、`cycle close`、`cycle retry`、`cycle rm`、`instruction add`、`instruction resolve`、`instruction rm`、`instruction revive`、`spark add`、`spark promote`、`spark done`、`spark drop` 及未列出的写入/派发子词：起跑、无人值守接力与超出交付凭据范围的收尾结算是下游工作，本入口不做——不开会话（用户明确授权的单节点派发除外）、不排队、不转发。对未开放的词或子词请求帮助也会被拒绝。宿主与模型清单只是规划读数：列得出模型不代表已具备执行能力，更不代表已派发；未经用户的明确授权本入口不派发任何任务。下方是随包上游引擎的帮助原文，仅作只读参照，不代表这些能力已经开放；安装插件、读取帮助或探查工作区都不构成运行任务的授权。'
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

/** Collect `--from-file <path>` / `--from-file=<path>` batch input paths from one argv line. */
function fromFileValuesOf(argv) {
  const values = []
  for (let i = 0; i < argv.length; i += 1) {
    const item = argv[i]
    if (item === '--from-file') {
      values.push(argv[i + 1])
      i += 1
    } else if (typeof item === 'string' && item.startsWith('--from-file=')) {
      values.push(item.slice('--from-file='.length))
    }
  }
  return values
}

/** Whether `child` names a path inside `parent` (case-insensitive where the platform does). */
function pathInside(parent, child) {
  const a = resolve(child)
  const b = resolve(parent)
  const norm = (value) => (process.platform === 'win32' ? value.toLowerCase() : value)
  const base = norm(b)
  const target = norm(a)
  return target === base || target.startsWith(`${base}\\`) || target.startsWith(`${base}/`)
}

/**
 * The entry's strict DSH executor: whatever the engine hands a dispatch request, this wrapper
 * proves the node's own route names `dsh` before the adapter is asked for anything at all — an
 * unselected host (the chain falls back to the driving host, which this executor cannot serve) is
 * refused with the same words the selection gate uses, before any door is touched. The adapter
 * face (`probe` / `preflight` / `auditTrail`) rides through unchanged for the entry's own reads.
 */
function strictDshExecutorOf(base) {
  return {
    adapter: base.adapter,
    async dispatch(request = {}) {
      const host = typeof request.host === 'string' ? request.host.trim() : ''
      if (host !== 'dsh') {
        throw new Error(
          `dsh-dispatch-refused host-mismatch: this entry delivers the selected node to the dsh host only, and the node's route names ${host === '' ? 'no host (unselected — the driving host would speak, which this executor cannot serve)' : `"${host}"`}; name the selection first (config set host dsh --node <id>) — nothing was dispatched`,
        )
      }
      return base.dispatch(request)
    },
  }
}

/** The `dispatch <cycle> [--model <route>] [--json]` line's own cells, read by the parsed-token
 * rules the rehearsal reader uses (a value flag consumes the next token; `--` ends the options). */
function dispatchLineOf(argv = []) {
  const list = Array.isArray(argv) ? argv : []
  let cycle
  let model
  let expectValue = false
  let pendingModel = false
  for (const token of list.slice(1)) {
    if (token === '--') break
    const shape = dispatchFlagOf(token)
    if (expectValue) {
      if (pendingModel) model = token
      expectValue = false
      pendingModel = false
      continue
    }
    if (shape === null) {
      if (cycle === undefined) cycle = token
      continue
    }
    if (shape.flag === '--model') {
      if (shape.inline !== undefined) model = shape.inline
      else {
        expectValue = true
        pendingModel = true
      }
    } else if (DISPATCH_VALUE_FLAGS.has(shape.flag) && shape.inline === undefined) {
      expectValue = true
    }
  }
  return { cycle, model }
}

/** Whether the line spells the structured answer flag before the options terminator. */
function dispatchJsonFlagOf(argv = []) {
  for (const token of (Array.isArray(argv) ? argv : []).slice(1)) {
    if (token === '--') return false
    if (token === '--json') return true
  }
  return false
}

/**
 * Whether the line spells the desktop send's bare `--visible` confirmation flag before the
 * options terminator, under the same parsed-token rules as the rehearsal reader: a flag an
 * option swallowed as its value, or one parked after `--`, is not this flag; an inline value
 * (`--visible=true`) is not the bare flag either — the confirmation is spelled `--visible`
 * and nothing else.
 */
export function dispatchVisibleFlagOf(argv = []) {
  const list = Array.isArray(argv) ? argv : []
  let expectValue = false
  for (const token of list.slice(1)) {
    if (token === '--') return false
    const shape = dispatchFlagOf(token)
    if (expectValue) {
      expectValue = false
      continue
    }
    if (shape === null) continue
    if (shape.flag === DESKTOP_VISIBLE_FLAG) return shape.inline === undefined
    if (DISPATCH_VALUE_FLAGS.has(shape.flag) && shape.inline === undefined) expectValue = true
  }
  return false
}

/**
 * Build one MCP handler. Tests can hand in an isolated `homeDir`, `vendorRoot`, `language`,
 * `dshDeps` (the machine seams of the DSH executor), `dshEnv` (the door-discovery environment)
 * and `desktop` (the desktop delivery seams: exe, sockPath, codexHome, env, connect…);
 * the production stdio entry uses the packaged vendor root, the engine's normal home default,
 * the process environment and the default local-Codex connection seams.
 */
export function createMcpHandler({ vendorRoot = DEFAULT_VENDOR_ROOT, homeDir, language, pluginRoot = PLUGIN_ROOT, gitRunner = hostGitRunner(), hostsProbe, dshDeps, dshEnv, dshTimeouts, desktop } = {}) {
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
  // One DSH executor per served workspace root, built lazily on the first authorized dispatch and
  // pinned to that root: its audit file lives in the workspace's own record tree, so the checking
  // clue of every attempt survives this process.
  const dshExecutors = new Map()
  const executorOf = (projectRoot) => {
    const auditFile = join(projectRoot, '.superworker', 'meta', 'dsh-dispatch-audit.jsonl')
    let executor = dshExecutors.get(auditFile)
    if (executor === undefined) {
      executor = strictDshExecutorOf(createDshExecutor(dshDeps ?? defaultDshDeps(), {
        ...(dshEnv === undefined ? {} : { env: dshEnv }),
        ...(homeDir === undefined ? {} : { homeDir }),
        workspaceRoot: projectRoot,
        auditFile,
        ...(dshTimeouts ?? {}),
      }))
      dshExecutors.set(auditFile, executor)
    }
    return executor
  }
  // A single ledger can serve multiple checkouts. Bind the chat directory per dispatch
  // request. Only the delivery record (stored in the main tree) survives between calls.
  const desktopExecutorOf = (projectRoot, threadCwd) => {
    const seams = { workspaceRoot: projectRoot, threadCwd, ...(desktop ?? {}) }
    if (seams.connect === undefined) {
      const env = desktop?.env ?? process.env
      seams.codexHome = desktop?.codexHome
        ?? (homeDir !== undefined ? join(homeDir, '.codex') : undefined)
        ?? desktopHomeDefault(env)
      seams.exe = desktop?.exe ?? resolveCodexExeDefault(env) ?? undefined
      seams.sockPath = desktop?.sockPath
        ?? (typeof env.SW_DESKTOP_SOCK === 'string' && env.SW_DESKTOP_SOCK.trim() !== '' ? env.SW_DESKTOP_SOCK.trim() : undefined)
        ?? join(seams.codexHome, 'app-server-control', 'app-server-control.sock')
    }
    return createDesktopExecutor(seams)
  }
  /**
   * The routing executor the engine receives: the request's own host word picks the face —
   * `dsh` at the local DSH door, `codex` (the driving host) as a new chat on the running
   * desktop. Any other host is refused before anything is claimed or created.
   */
  const routingExecutorOf = (projectRoot, desktopExecutor) => {
    const dsh = executorOf(projectRoot)
    return {
      adapter: dsh.adapter,
      async dispatch(request = {}) {
        const host = typeof request.host === 'string' ? request.host.trim() : ''
        if (host === 'dsh') return dsh.dispatch(request)
        if (host === DESKTOP_HOST_WORD) return desktopExecutor.dispatch(request)
        throw new Error(
          `dispatch-refused host-unsupported: this entry delivers only at the dsh host (the local DSH inbound door) and the ${DESKTOP_HOST_WORD} host (a new chat on the running desktop), and the request names ${host === '' ? 'no host' : `"${host}"`} — nothing was dispatched`,
        )
      },
    }
  }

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
        `Refused by the Codex SuperWorker planning entry: ${policy.reason}. Nothing was changed, no session was opened, nothing was queued or forwarded to another host. Use help:true to see the open planning words and the upstream reference.`,
      ) }
    }
    // A write payload is only ever accepted on its own line: `docs` riding on any other word or
    // on a help request is a smuggled write, refused before anything is read or written.
    if (args.docs !== undefined && (policy.scope !== 'workspace-write' || policy.word !== PLANNING_HELPER_WORD || isHelpRequest(args))) {
      return { result: toolError(
        'Invalid arguments for superworker: the `docs` argument is the write payload of `node docs` only; on this line it is a smuggled write and was refused. Nothing was read or written.',
      ) }
    }
    // The dispatch authorization rides its one line only: on a rehearsal, a help request or any
    // other word it is a smuggled authorization, refused before anything is read.
    if (args.authorize !== undefined && (policy.scope !== 'dispatch' || isHelpRequest(args))) {
      return { result: toolError(
        'Invalid arguments for superworker: the `authorize` argument is the dispatch authorization of a real `dispatch <cycle>` line only; on this line it is a smuggled authorization and was refused. Nothing was read, dispatched or written.',
      ) }
    }
    // The close-out credential rides the handoff/settle line only: on any other word (or on a
    // help request) it is a smuggled delivery credential, refused before anything is read.
    if (args.delivery !== undefined && (policy.scope !== 'delivery' || isHelpRequest(args))) {
      return { result: toolError(
        'Invalid arguments for superworker: the `delivery` argument is the close-out credential of `handoff`/`settle` only; on this line it is a smuggled delivery credential and was refused. Nothing was read, closed out or written.',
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
      // The plugin-side helper word has no upstream help page: any `node ...` help request
      // answers its own plugin-authored usage page (still behind the entry-wide notice).
      if (argv[0] === PLANNING_HELPER_WORD) {
        return { result: helpResult({ code: 0, stdout: nodeHelpText(chosenLanguage), stderr: '' }, chosenLanguage) }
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

    // Workspace-scoped calls — planning reads (`workspace`) and planning writes
    // (`workspace-write`) share the same seams: cwd is mandatory and must be a real SuperWorker
    // root, and no argument line may redirect the call to another project or user directory.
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

    // Planning writes: the `node docs` helper runs here (the engine has no word for node
    // documents); engine-word writes first prove their batch input lives inside the selected
    // workspace, so a batch can never be fed from another repository or the user home.
    if (policy.scope === 'workspace-write') {
      if (policy.word === PLANNING_HELPER_WORD) {
        const answer = runNodeDocs({ projectRoot, docs: args.docs })
        if (!answer.ok) {
          const partial = answer.error.startsWith('writing ')
          return { result: toolError(`node docs was refused: ${answer.error}${partial ? '' : ' Nothing was written.'}`) }
        }
        return { result: { content: [{ type: 'text', text: answer.text }] } }
      }
      for (const raw of fromFileValuesOf(argv)) {
        if (typeof raw !== 'string' || raw.trim() === '' || !isAbsolute(raw) || !(pathInside(dir.path, raw) || pathInside(projectRoot, raw))) {
          return { result: toolError(`Invalid arguments for superworker: --from-file must be an absolute path inside the selected workspace (${dir.path}${projectRoot !== dir.path ? ` or its main tree ${projectRoot}` : ''}); reading a batch from another repository or the user home is not accepted. Nothing was run.`) }
        }
      }
    }

    // The one authorized delivery: `dispatch <cycle>` with `authorize: { node }`. The shared
    // engine runs the whole path — the dispatch plan read, the claim placeholder, the launch
    // material, the host/selection resolution and the executor — and this entry binds the
    // executor to two faces by the request's own host word: `dsh` at the local DSH door, and
    // `codex` (the driving host) as a two-step desktop delivery. The same read-only gates as the
    // rehearsal judge the line first, so a missing selection or an unsupported host is refused
    // before the claim.
    if (policy.scope === 'dispatch') {
      if (args.authorize === undefined) {
        return { result: toolError(
          'Refused by the Codex SuperWorker planning entry: `dispatch` without `--dry-run` would open real sessions and is refused without an explicit dispatch authorization; only the no-side-effect rehearsal `dispatch <cycle> --dry-run` is exposed without one. To dispatch the selected task, pass the `authorize` payload naming exactly one held node ({ "node": "<node id>" }) — one authorization covers one node, routed at the dsh host (the local DSH door) or the codex host (a new chat on the running desktop), and judged by the same gates as the rehearsal. Nothing was changed, no session was opened, nothing was queued or forwarded to another host.',
        ) }
      }
      const drill = envSpawnDrillSwitch(dshEnv ?? process.env)
      if (drill) {
        return { result: toolError(
          'Refused by the Codex SuperWorker planning entry: the machine-wide drill switch DSH_CONDUCT_SPAWN_DRY_RUN is on, so an authorized dispatch would silently degrade into a drill. An explicit dispatch is either real or refused — unset the switch or rehearse with `dispatch <cycle> --dry-run`. Nothing was changed, no session was opened, nothing was queued or forwarded to another host.',
        ) }
      }
      const line = dispatchLineOf(argv)
      if (line.cycle === undefined || line.cycle === '') {
        return { result: toolError('Invalid arguments for superworker: `dispatch` names the cycle whose held node it opens (dispatch <cycle> --authorize). Nothing was run.') }
      }
      const authorizedNode = args.authorize.node
      const desktopExecutor = desktopExecutorOf(projectRoot, dir.path)
      const handle = engine.open(projectRoot, {
        executor: routingExecutorOf(projectRoot, desktopExecutor),
        pluginsDir,
        packageRoot: vendorRoot,
        drivingHost: 'codex',
        language: chosenLanguage,
        hostsProbe: probe,
        preflightHost: probe.preflight,
        ...(homeDir === undefined ? {} : { homeDir }),
      })
      const started = await handle.conductor.startedHolding({ cycle: line.cycle })
      const asJson = dispatchJsonFlagOf(argv)
      const deliveryRecord = desktopExecutor.deliveryRecordOf(authorizedNode)
      if (started.includes(authorizedNode)) {
        // A desktop delivery continues here: the create step landed its record, and the send
        // step (the same authorization re-presented with `--visible`) starts the single turn.
        if (deliveryRecord !== null && deliveryRecord.cycle === line.cycle) {
          if (deliveryRecord.status === 'sent') {
            const payload = {
              action: 'already_sent',
              cycle: deliveryRecord.cycle,
              node_id: authorizedNode,
              thread_id: deliveryRecord.threadId,
              turn_id: deliveryRecord.turnId ?? null,
            }
            const text = [
              `dispatch skipped: the desktop delivery of ${authorizedNode} was already sent (turn ${deliveryRecord.turnId ?? 'unknown'} in chat ${deliveryRecord.threadId})`,
              'nothing was sent again — one delivery sends one turn; reconcile read-only instead of re-sending',
            ].join('\n')
            return { result: asJson ? { content: [{ type: 'text', text: `${JSON.stringify(payload, null, 2)}\n` }] } : { content: [{ type: 'text', text }] } }
          }
          if (deliveryRecord.status === 'unknown') {
            return { result: toolError([
              'dispatch outcome UNKNOWN: this desktop delivery is pending check (待核对) — the record says the send never reached a confirmed turn',
              `delivery record: ${deliveryRecordPathOf(projectRoot, authorizedNode)}`,
              deliveryRecord.error === undefined ? '' : `recorded error: ${deliveryRecord.error}`,
              'this entry never re-sends on its own: reconcile read-only (chat, turns, the mock/host record) and only then decide a fresh dispatch',
            ].filter((line) => line !== '').join('\n')) }
          }
          if (deliveryRecord.status === 'created-pending-visible') {
            if (!sameFilePath(deliveryRecord.threadCwd, dir.path) || !sameFilePath(deliveryRecord.workspaceRoot, projectRoot)) {
              return { result: toolError('desktop-dispatch-refused workspace-mismatch: confirm from the same checkout used to create this chat. Nothing was sent.') }
            }
            if (!dispatchVisibleFlagOf(argv)) {
              const payload = {
                action: 'pending_visible',
                cycle: deliveryRecord.cycle,
                node_id: authorizedNode,
                thread_id: deliveryRecord.threadId,
                thread_name: deliveryRecord.threadName,
                broadcast_observed: deliveryRecord.broadcastObserved === true,
              }
              const text = [
                `dispatch pending visible confirmation: the chat "${deliveryRecord.threadName}" (${deliveryRecord.threadId}) is created on the running desktop and carries no input yet`,
                deliveryRecord.broadcastObserved === true
                  ? 'the shared service broadcast the creation and naming events (the precondition for the sidebar to show it)'
                  : 'the shared service has not confirmed broadcasting the chat yet; the send gate stays closed',
                'ask the user to confirm the chat is visible in the desktop sidebar; then re-run the very same line with --visible beside the authorize payload to start the single turn',
                'no model request has been made; nothing was queued, nothing will be sent without the confirmation',
              ].join('\n')
              return { result: asJson ? { content: [{ type: 'text', text: `${JSON.stringify(payload, null, 2)}\n` }] } : { content: [{ type: 'text', text }] } }
            }
            const association = verifyWorktreeAssociation({ workspaceRoot: dir.path, repoRoot: projectRoot, requireBacklink: true })
            if (!association.ok) {
              return { result: toolError(`desktop-dispatch-refused workspace-association: ${association.reason}. Nothing was sent.`) }
            }
            let sent
            try {
              sent = await desktopExecutor.sendDelivery({ node: authorizedNode, cycle: line.cycle, visible: true })
            } catch (error) {
              const message = error instanceof Error ? error.message : String(error)
              if (/^desktop-dispatch-unknown\b/.test(message)) {
                try {
                  await engine.recordRelayFault(projectRoot, {
                    node: authorizedNode,
                    cycle: line.cycle,
                    code: 'desktop-dispatch-unknown',
                    detail: message,
                    source: 'codex-superworker-mcp',
                    host: DESKTOP_HOST_WORD,
                  })
                } catch { /* the doubt lives in this answer and the delivery record */ }
                return { result: toolError([
                  'dispatch outcome UNKNOWN: whether the turn was started in the desktop chat is unsettled — the node stays pending check (待核对)',
                  message,
                  `delivery record: ${deliveryRecordPathOf(projectRoot, authorizedNode)}`,
                  'this entry never re-sends on its own: reconcile read-only (thread/read by threadId, the turn items against the delivery record) and only then decide a fresh dispatch',
                ].join('\n')) }
              }
              if (/^desktop-dispatch-refused send-claimed\b/.test(message)) {
                return { result: toolError('This call sent nothing. The original delivery may be in progress. Reconcile it without re-sending.') }
              }
              if (/^desktop-dispatch-refused\b/.test(message)) {
                return { result: toolError([
                  'dispatch send refused — provably nothing was sent (a retry after fixing the named reason is safe):',
                  message,
                ].join('\n')) }
              }
              throw error
            }
            if (sent.alreadySent) {
              const prior = { action: 'already_sent', cycle: deliveryRecord.cycle, node_id: authorizedNode, thread_id: sent.threadId, turn_id: sent.turnId }
              return { result: { content: [{ type: 'text', text: asJson ? JSON.stringify(prior) : 'Already sent by another caller. No new turn was started.' }] } }
            }
            const payload = {
              action: 'sent',
              cycle: deliveryRecord.cycle,
              node_id: authorizedNode,
              thread_id: sent.threadId,
              turn_id: sent.turnId,
              delivery_record: deliveryRecordPathOf(projectRoot, authorizedNode),
              receipt_note: 'acceptance only — the turn was started; completion and settlement belong to the executing chat',
            }
            const text = [
              `dispatch sent: turn ${sent.turnId} started in chat ${sent.threadId} (${deliveryRecord.threadName})`,
              'receipt: acceptance only — the executing chat now runs the node and will close it out (handoff, then settle) with its delivery token',
              'read the result back with plan / cycle show / dag info once the executing chat has settled — this entry does not poll',
            ].join('\n')
            return { result: asJson ? { content: [{ type: 'text', text: `${JSON.stringify(payload, null, 2)}\n` }] } : { content: [{ type: 'text', text }] } }
          }
        }
        const text = [
          `dispatch skipped: ${authorizedNode} on cycle ${line.cycle} already has its session out (the started claim is on disk)`,
          'nothing was opened again — one node carries one session; check the running session or the record instead of dispatching a second one',
        ].join('\n')
        return { result: asJson ? { content: [{ type: 'text', text: `${JSON.stringify({ action: 'already_open', cycle: line.cycle, node_id: authorizedNode }, null, 2)}\n` }] } : { content: [{ type: 'text', text }] } }
      }
      // The rehearsal gates, run as a question first: the same plan read, the same host and
      // selection resolution the real dispatch will use — a missing selection (a host left
      // unselected or naming anything but dsh) or a blocked schedule refuses before the claim.
      const preview = await handle.conductor.dispatchPreview({ cycle: line.cycle, node: authorizedNode, ...(line.model === undefined ? {} : { model: line.model }) })
      if (preview.host === DESKTOP_HOST_WORD) {
        const association = verifyWorktreeAssociation({ workspaceRoot: dir.path, repoRoot: projectRoot, requireBacklink: true })
        if (!association.ok) {
          return { result: toolError(`desktop-dispatch-refused workspace-association: ${association.reason}. Nothing was created.`) }
        }
        if (deliveryRecord !== null) {
          return { result: toolError(
            `dispatch refused before the claim (nothing was created): node ${authorizedNode} already carries a desktop delivery record in status "${deliveryRecord.status}" — one node carries one delivery; read ${deliveryRecordPathOf(projectRoot, authorizedNode)} and reconcile instead of re-dispatching.`,
          ) }
        }
        if (preview.ready !== true) {
          return { result: toolError(
            `dispatch refused before the claim (nothing was created): the engine's own gates block this node on cycle ${line.cycle}\n${preview.blocked.map((reason) => `  - ${reason}`).join('\n')}`,
          ) }
        }
        const faults = await engine.readRelayFaults(projectRoot)
        const priorFault = faults[authorizedNode]
        const priorFaultNote = priorFault === undefined ? null : `note: this node still carries an unresolved dispatch fault (code ${priorFault.code}, last at ${priorFault.at}, count ${priorFault.count}) — verify it against the delivery record before treating any new dispatch as fresh`
        let receipt
        try {
          receipt = await handle.conductor.dispatch({ cycle: line.cycle, node: authorizedNode, ...(line.model === undefined ? {} : { model: line.model }) })
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          if (/^desktop-dispatch-refused\b/.test(message)) {
            return { result: toolError([
              'dispatch refused — provably nothing was created and no model request was made (a retry after fixing the named reason is safe):',
              message,
            ].join('\n')) }
          }
          if (/^desktop-dispatch-unknown\b/.test(message)) {
            return { result: toolError([
              'dispatch outcome UNKNOWN: whether the desktop chat was created is unsettled — the node stays pending check (待核对)',
              message,
              ...(priorFaultNote !== null ? [priorFaultNote] : []),
              'this entry never re-dispatches on its own: check the sidebar and the delivery record first; a second dispatch is a fresh, explicit decision',
            ].join('\n')) }
          }
          throw error
        }
        const session = receipt.session ?? {}
        const delivery = session.delivery ?? {}
        const createdRecord = desktopExecutor.deliveryRecordOf(authorizedNode)
        const payload = {
          action: receipt.action,
          cycle: receipt.cycle,
          node_id: receipt.node_id,
          node_title: receipt.node_title,
          thread_id: session.sessionId,
          thread_name: createdRecord?.threadName ?? null,
          delivery: {
            dispatch_id: delivery.dispatchId ?? createdRecord?.dispatchId ?? null,
            status: delivery.status ?? createdRecord?.status ?? 'created-pending-visible',
            broadcast_observed: delivery.broadcastObserved === true || createdRecord?.broadcastObserved === true,
            record: delivery.record ?? deliveryRecordPathOf(projectRoot, authorizedNode),
          },
          receipt_note: 'created only — no model request has been made; the single turn waits for the visible confirmation',
          ...(priorFaultNote !== null ? { warnings: [priorFaultNote] } : {}),
        }
        if (asJson) return { result: { content: [{ type: 'text', text: `${JSON.stringify(payload, null, 2)}\n` }] } }
        const text = [
          `dispatch created: chat "${createdRecord?.threadName ?? ''}" for ${receipt.node_id} "${receipt.node_title}" on cycle ${receipt.cycle}`,
          delivery.broadcastObserved === true
            ? 'the shared service broadcast the creation and naming events (the precondition for the sidebar to show it)'
            : 'the shared service has not confirmed broadcasting the chat yet; the send gate stays closed',
          'no model request has been made. Next: ask the user to confirm the chat is visible in the desktop sidebar, then re-run the same line with --visible beside the authorize payload to send the single turn',
          `delivery record: ${delivery.record ?? deliveryRecordPathOf(projectRoot, authorizedNode)}`,
          ...(priorFaultNote !== null ? [priorFaultNote] : []),
        ].join('\n')
        return { result: { content: [{ type: 'text', text }] } }
      }
      if (preview.host !== 'dsh') {
        return { result: toolError(
          `dispatch refused before the claim (nothing was dispatched, nothing was claimed): the authorized node routes at ${preview.host === undefined ? 'no host' : `the host "${preview.host}"`}; this entry delivers only at the dsh host (the local DSH inbound door) and the ${DESKTOP_HOST_WORD} host (a new chat on the running desktop). Name the selection first — config set host dsh|codex --node ${authorizedNode} — or rehearse with dispatch ${line.cycle} --dry-run.`,
        ) }
      }
      if (dispatchVisibleFlagOf(argv)) {
        return { result: toolError(
          `dispatch refused before the claim (nothing was dispatched): --visible belongs to the desktop delivery of a ${DESKTOP_HOST_WORD}-routed node, and this node routes at dsh — the DSH path opens its session in one step and has no send step. Nothing was dispatched, nothing was claimed.`,
        ) }
      }
      if (preview.ready !== true) {
        return { result: toolError(
          `dispatch refused before the claim (nothing was dispatched, nothing was claimed): the engine's own gates block this node on cycle ${line.cycle}\n${preview.blocked.map((reason) => `  - ${reason}`).join('\n')}`,
        ) }
      }
      // An unresolved dispatch fault on this node rides the answer as a warning: the doubt stays
      // pending check until a successful dispatch or a settle washes it — never silently dropped.
      const faults = await engine.readRelayFaults(projectRoot)
      const priorFault = faults[authorizedNode]
      const priorFaultNote = priorFault === undefined ? null : `note: this node still carries an unresolved dispatch fault (code ${priorFault.code}, last at ${priorFault.at}, count ${priorFault.count}) — verify it against the DSH record before treating any new dispatch as fresh`
      let receipt
      try {
        receipt = await handle.conductor.dispatch({
          cycle: line.cycle,
          node: authorizedNode,
          ...(line.model === undefined ? {} : { model: line.model }),
        })
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        if (/^dsh-dispatch-unknown\b/.test(message)) {
          let faultWriteWarning = null
          try {
            await engine.recordRelayFault(projectRoot, {
              node: authorizedNode,
              cycle: line.cycle,
              code: 'dsh-dispatch-unknown',
              detail: message,
              source: 'codex-superworker-mcp',
              host: 'dsh',
            })
          } catch (faultError) {
            faultWriteWarning = `the relay-fault record could not be written (${faultError instanceof Error ? faultError.message : String(faultError)}); the doubt lives in this answer and in the executor's audit trail only`
          }
          const trail = executorOf(projectRoot).adapter.auditTrail()
          const last = trail[trail.length - 1]
          const auditWriteWarning = last?.auditWriteFailed === true
            ? 'the audit line could not be appended to its file in this workspace; the checking clue survives in this process\u2019s in-memory trail only'
            : null
          const text = [
            'dispatch outcome UNKNOWN: whether the DSH host opened a chat is unsettled — the node stays pending check (待核对)',
            message,
            ...(priorFaultNote !== null ? [priorFaultNote] : []),
            ...(faultWriteWarning !== null ? [faultWriteWarning] : []),
            ...(auditWriteWarning !== null ? [auditWriteWarning] : []),
            'this entry never re-dispatches on its own: a second dispatch is a fresh, explicit decision made after checking the DSH record and the audit line',
          ].join('\n')
          return { result: toolError(text) }
        }
        if (/^dsh-dispatch-refused\b/.test(message)) {
          return { result: toolError([
            'dispatch refused — provably nothing was dispatched (a retry after fixing the named reason is safe):',
            message,
          ].join('\n')) }
        }
        throw error
      }
      if (receipt.action === 'already_open') {
        const text = [
          `dispatch skipped: ${authorizedNode} on cycle ${line.cycle} already has its session out`,
          'nothing was opened again — one node carries one session',
        ].join('\n')
        return { result: { content: [{ type: 'text', text }] } }
      }
      const session = receipt.session ?? {}
      // The audit line of this very dispatch is one of its checking clues: when its append
      // failed (the audit target unwritable), the opened answer says so — the disclosure rides
      // the text and the JSON `warnings` alike and is never swallowed on the happy path.
      const auditPath = join(projectRoot, '.superworker', 'meta', 'dsh-dispatch-audit.jsonl')
      const openedTrail = executorOf(projectRoot).adapter.auditTrail()
      const openedLastAudit = openedTrail[openedTrail.length - 1]
      const auditWriteWarning = openedLastAudit?.auditWriteFailed === true
        ? `the audit line could not be appended to ${auditPath}; the checking clues of this dispatch live in this process\u2019s in-memory trail and the DSH-side records only`
        : null
      const notes = [
        ...(Array.isArray(receipt.warnings) ? receipt.warnings : []),
        ...(priorFaultNote !== null ? [priorFaultNote] : []),
        ...(auditWriteWarning !== null ? [auditWriteWarning] : []),
      ]
      const payload = {
        action: receipt.action,
        cycle: receipt.cycle,
        node_id: receipt.node_id,
        node_title: receipt.node_title,
        prompt: receipt.prompt,
        session,
        receipt_note: 'acceptance only — the host opened the chat; settlement is the execution host\u2019s close-out and this entry settles nothing',
        ...(notes.length > 0 ? { warnings: notes } : {}),
      }
      if (asJson) return { result: { content: [{ type: 'text', text: `${JSON.stringify(payload, null, 2)}\n` }] } }
      const text = [
        `dispatch opened: ${receipt.node_id} "${receipt.node_title}" on cycle ${receipt.cycle}`,
        `session: ${session.sessionId} (host: ${session.host})`,
        `prompt material: ${receipt.prompt}`,
        'receipt: acceptance only — the host opened the chat; settlement is the execution host\u2019s close-out, and this planning entry settles nothing',
        'read the result back with plan / cycle show / session list once the execution host has filed its ticket — this entry does not poll',
        ...notes,
      ].join('\n')
      return { result: { content: [{ type: 'text', text }] } }
    }

    // The one scoped close-out: `handoff`/`settle` for a node that was delivered to the desktop,
    // authenticated by the delivery credential its dispatched chat received. The record lives in
    // THIS workspace's record tree, so another workspace, another node, or a chat without the
    // token can close out nothing. The engine's own gates still apply (ticket on disk, line
    // state), and the engine still refuses a second settlement by itself.
    if (policy.scope === 'delivery') {
      if (args.delivery === undefined) {
        return { result: toolError(
          `Refused by the Codex SuperWorker planning entry: \`${policy.word}\` writes the pipeline record and is refused without the delivery credential ({ "token": "..." }) minted when this node was dispatched to the desktop — the executing chat presents it to close out exactly its own node, and the planning surface settles nothing on its own. Nothing was changed, no session was opened, nothing was queued or forwarded to another host.`,
        ) }
      }
      const positional = (() => {
        const rest = argv.slice(1)
        const terminatorAt = rest.indexOf('--')
        return (terminatorAt === -1 ? rest : rest.slice(0, terminatorAt)).filter((item) => !item.startsWith('-'))
      })()
      const closeNode = policy.word === 'handoff' ? positional[1] : positional[0]
      if (typeof closeNode !== 'string' || closeNode === '') {
        return { result: toolError(`Invalid arguments for superworker: \`${policy.word}\` names the node to close out (settle <node> [--json]; handoff <cycle> <node> <status> -s <summary> -o <json>). Nothing was run.`) }
      }
      const record = readDeliveryRecord(projectRoot, closeNode)
      if (record === null) {
        return { result: toolError(
          `Refused by the Codex SuperWorker planning entry: no desktop delivery record for node ${closeNode} in this workspace — the planning entry closes out only a node it has delivered to the desktop, and only through the credential that node's chat received. Nothing was changed, no session was opened, nothing was queued or forwarded to another host.`,
        ) }
      }
      if (!verifyDeliveryToken(record, args.delivery.token)) {
        return { result: toolError(
          'Refused by the Codex SuperWorker planning entry: the delivery token does not match the record for this node — the close-out credential belongs to the dispatched chat\'s prompt alone. Nothing was changed, no session was opened, nothing was queued or forwarded to another host.',
        ) }
      }
      const namedCycle = policy.word === 'handoff' ? positional[0] : (() => {
        const rest = argv.slice(1)
        const terminatorAt = rest.indexOf('--')
        const bounded = terminatorAt === -1 ? rest : rest.slice(0, terminatorAt)
        for (let i = 0; i < bounded.length; i += 1) {
          if (bounded[i] === '--cycle') return bounded[i + 1]
          if (bounded[i].startsWith('--cycle=')) return bounded[i].slice('--cycle='.length)
        }
        return undefined
      })()
      if (namedCycle !== undefined && namedCycle !== record.cycle) {
        return { result: toolError(
          `Refused by the Codex SuperWorker planning entry: the delivery record for node ${closeNode} names cycle ${JSON.stringify(record.cycle)}, not ${JSON.stringify(namedCycle)} — one delivery belongs to one line. Nothing was changed, no session was opened, nothing was queued or forwarded to another host.`,
        ) }
      }
      const outcome = await engine.answer(argv, {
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
      })
      const result = engineResult(outcome)
      if (outcome.code !== 0) return { result }
      const patched = await patchDeliveryRecord(projectRoot, closeNode, policy.word === 'handoff'
        ? { ticketFiledAt: new Date().toISOString() }
        : { settled: true, settledAt: new Date().toISOString() })
      const note = `desktop delivery ${record.dispatchId}: ${policy.word} accepted for node ${closeNode} (delivery record updated${patched === null ? ' failed' : ''})`
      const text = (result.content ?? []).map((item) => item.text ?? '').join('')
      return { result: { content: [{ type: 'text', text: `${note}\n${text}` }] } }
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
          title: 'SuperWorker (planning)',
          description: `${what}. One planning tool for the active workspace passed in cwd. It reads the plan back (help, workspace checks version/doctor without --fix, the read-only query allowlist, host discovery with targeted per-host model catalogs via hosts / hosts --models <host>, selection preflight via cycle preflight, and the no-side-effect dispatch rehearsal dispatch <cycle> --dry-run) and it writes the plan itself: cycle create (create a line), dag add (one node or a --from-file batch, birth coloring with --cycle), dag depend (wire dependency edges), config set (selection knobs at the project, --cycle or --node layer of this workspace; --global writes the user home and is refused), hold (pin the selected task onto a line; opens no session), and the plugin helper word node with args ["docs"] plus a docs field ({ node id: { intention?, spec? } }) writing .superworker/nodes/<id>/intention.md and spec.md for not-yet-started nodes. Real dispatch opens only on an explicit user authorization: dispatch <cycle> with an authorize payload ({ "node": "<node id>" }) naming exactly one held node delivers that one node by its own host word — the dsh host opens the chat through the shared engine and the bundled DSH executor at the local DSH door, while the codex host (the driving host) runs a two-step desktop delivery: the first call creates and names one new chat on the running desktop with no model request (the shared service must have broadcast the creation), and after the user confirms the chat is visible in the sidebar the same line plus the bare --visible flag starts the single turn. Receipts are acceptance receipts, never settlements; an unclear receipt stays pending check and nothing is re-dispatched automatically or polled. The close-out of a desktop-delivered node is the one scoped settlement: handoff and settle answer only when they carry the delivery credential ({ "token": "..." } — the token the dispatched chat received in its prompt, verified against the workspace's delivery record), so one chat closes out exactly its own node; every other handoff/settle call is refused. help:true answers the allowed/refused notice plus the upstream reference for the index, an open word, or an open sub-verb (node answers its own plugin-authored page); a help request for a refused word or sub-verb is refused as well. Planning writes act only on the selected workspace: a --from-file batch must be an absolute path inside it, a docs payload is refused on any line that is not node docs, an authorize payload is refused on any line that is not a real dispatch, and a delivery credential is refused on any line that is not handoff/settle. Launch, unattended relay and close-out beyond the scoped delivery credential (advance, dispatch without the authorize payload, dag rm/update/split/status/approve/revive/undepend, cycle start/add/pause/resume/rename/close/retry/rm, instruction/spark writes, config unset, config set --global, doctor --fix, init/register/migrate, clean-temp, merge-ledger, roster, issue) are refused here before the engine or any child process is touched: no session is opened outside the authorized single-node dispatch, nothing is queued, nothing is forwarded, and an authorized dispatch never silently degrades into a drill when DSH_CONDUCT_SPAWN_DRY_RUN is on.`,
          inputSchema: INPUT_SCHEMA,
          annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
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
    content: [{ type: 'text', text: `${planningHelpNotice(language)}\n\n${body}` }],
  }
}

/**
 * The production desktop home default: `CODEX_HOME` when the environment carries one (a custom
 * or isolated configuration), `<user home>/.codex` otherwise — the home the user's own desktop
 * service answers from, in the same precedence the hosts probe applies to the catalog home.
 */
function desktopHomeDefault(env) {
  const codexHome = typeof env.CODEX_HOME === 'string' && env.CODEX_HOME.trim() !== '' ? env.CODEX_HOME.trim() : null
  const userHome = typeof env.HOME === 'string' && env.HOME.trim() !== '' ? env.HOME.trim()
    : typeof env.USERPROFILE === 'string' && env.USERPROFILE.trim() !== '' ? env.USERPROFILE.trim()
      : homedir()
  return codexHome ?? join(userHome, '.codex')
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
