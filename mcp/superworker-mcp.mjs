#!/usr/bin/env node
/**
 * The Codex SuperWorker plugin's only MCP server: one stdio tool named `superworker`.
 *
 * The entry is a planning surface. It answers help, `version`, `doctor`, `plan`, the read-only
 * planning surface (graph queries, `hosts` discovery with targeted per-host model catalogs,
 * `cycle preflight` selection checks, the no-side-effect `dispatch <cycle> --dry-run` rehearsal
 * and the read-only `advance <cycle> --preview` of one authorized whole-line wave) and the
 * planning-write surface (line creation `cycle create`, node creation and batch creation
 * `dag add`, edge wiring `dag depend`, in-workspace selection writes `config set` — never the
 * `--global` home layer — the plugin-side `node docs` helper for node intention/spec documents,
 * the claim write `hold` that pins the selected task, and the whole-line authorization
 * `cycle grant <cycle>` that is strictly distinct from the single-node `authorize` payload) by
 * calling the bundled DSH engine in this process. Two authorized delivery faces exist beside the
 * planning surface: `dispatch <cycle>` with the explicit `authorize` payload naming exactly one
 * held node selects the local DSH or Antigravity door, or the two-step Codex desktop delivery;
 * and `advance <cycle>` runs exactly one wave of a whole-line grant bound to this entry's own
 * dispatcher (the cycle-advance module gates, records and stops it). Only desktop nodes can close
 * out here and require the delivery credential.
 */
import { spawn } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { DESKTOP_HOST_WORD, createDesktopExecutor, deliveryRecordPathOf, patchDeliveryRecord, readDeliveryRecord, verifyDeliveryToken } from './desktop/executor.mjs'
import { verifyWorktreeAssociation } from './desktop/dispatch.mjs'
import { sameFilePath } from './desktop/session.mjs'
import { inspectInstalledLaunch, readDesktopBinding } from '../launcher/plugin-link.mjs'
import { DEFAULT_RELAY_DISPATCHER_ID } from '../launcher/relay.mjs'
import { CycleAdvanceError, advanceCycle, issueCycleGrant, previewCycleAdvance, readCycleGrant, revokeCycleGrant } from './cycle-advance.mjs'
import { createRelayExecutor } from './relay-executor.mjs'
import { createDshExecutor, defaultDshDeps } from './dsh/dsh-dispatch.mjs'
import { createAntigravityExecutor } from './antigravity-dispatch.mjs'
import { createHostsProbe } from './hosts-probe.mjs'
import { advanceHelpText, cycleGrantHelpText, nodeHelpText, runNodeDocs } from './planning-writes.mjs'

const MODULE_DIR = dirname(fileURLToPath(import.meta.url))
const PLUGIN_ROOT = resolve(MODULE_DIR, '..')
const DEFAULT_VENDOR_ROOT = join(PLUGIN_ROOT, 'vendor', 'superworker-core')
const PROTOCOL_VERSION = '2025-03-26'
const TOOL_NAME = 'superworker'
const HELP_WORDS = new Set(['help', '--help', '-h'])

/**
 * The fixed dispatcher identity of this entry's own restricted whole-line advance face. A cycle
 * grant binds exactly one owning scheduler; the entry runs `advance <cycle>` only against grants
 * bound to this id, and a grant bound to another dispatcher (the desktop relay's own id, say) is
 * that dispatcher's to run and to revoke — the entry reports the mismatch instead of fighting it.
 */
export const PLANNING_ENTRY_DISPATCHER_ID = 'codex-planning-entry'

// Bind to the live listener for this exact line. The caller cannot supply a
// launch identity, a pointer path or a substitute executable in a tool payload.
function relayForGrant(workspaceRoot, cycle) {
  const installed = readDesktopBinding()
  if (!installed.ok) return installed
  const matches = current => {
    const relay = current.record?.relay
    return current.ok && relay?.cycle === cycle && typeof relay.workspaceRoot === 'string'
      && isAbsolute(relay.workspaceRoot) && sameFilePath(relay.workspaceRoot, workspaceRoot)
  }
  const current = inspectInstalledLaunch(installed.binding)
  if (!current.ok) return current
  if (!matches(current)) {
    return { ok: false, code: 'relay-unavailable', reason: 'this desktop launch has no active relay for this workspace and cycle' }
  }
  return {
    ok: true, launchId: current.identity.launchId,
    isDispatchAllowed: () => matches(inspectInstalledLaunch(installed.binding, current.identity)),
  }
}

/** The advance line's own bare flags and value flag, spelled exactly like this and nowhere else. */
const ADVANCE_PREVIEW_FLAG = '--preview'
const ADVANCE_STOP_FLAG = '--stop'
const ADVANCE_JSON_FLAG = '--json'
const ADVANCE_CYCLE_FLAG = '--cycle'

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
 * by the delivery gate below. `advance` left the set as well: the word now spells this entry's
 * restricted whole-line faces (`--preview` read-only, one grant-gated wave, `--stop` revocation)
 * built on the cycle-advance module — the upstream engine's own unlimited advance stays
 * unreachable through this entry, and the word never reaches the generic side-effect refusal. */
const SIDE_EFFECT_WORDS = new Set([
  'init', 'register', 'migrate', 'clean-temp',
  'merge-ledger', 'roster', 'issue',
])

/** The bare flag that carries the user's visible confirmation on the send step of a desktop
 * delivery. It never takes a value and never rides an external delivery. */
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
      description: 'The SuperWorker word to answer or run ("help" answers the index). Accepted words include authorized single-node dispatch, hold, read-only words, the planning-write sub-verbs (dag add/dag depend, cycle create, config set at the project/cycle/node layers), the whole-line authorization word "cycle grant <cycle>" (with the grant payload, strictly distinct from the single-node authorize payload), the restricted whole-line advance faces "advance <cycle> [--preview|--stop]" (preview is read-only; a bare advance runs one grant-gated wave; --stop revokes the grant named by its grant payload), the plugin-side helper word "node" with its "docs" sub-verb, and the delivery-scoped close-out words "handoff"/"settle" for a desktop-delivered node (they need the delivery credential); omitted with help:true answers the index.',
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
      description: 'The dispatch authorization, only beside word:"dispatch" without --dry-run: { "node": "<node id>" } names exactly one node the user explicitly picked. One authorization covers that one node; the node must be pinned (held) by the named cycle and route at the dsh or antigravity host (one-step local door open, Antigravity requires a listed model ID with grade included) or the codex host (two-step desktop delivery: create, visible confirmation, then the same line with --visible sends the single turn). Without this payload a real dispatch is refused; the rehearsal never takes it.',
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
    grant: {
      type: 'object',
      description: 'The whole-line authorization payload, strictly distinct from the single-node authorize payload. On word:"cycle", args:["grant", "<cycle>"] it issues the authorization: { "dispatcherId": "<owning scheduler id>", "nodes": { "<node id>": { "host": "dsh|antigravity|codex", "model": "<explicit id>", "effort"? } }, "maxConcurrent": <integer>, "maxDispatches"?: <integer|null>, "whenShelved"?: "stop|continue", "expiresAt"?: "<ISO-8601|null>", "supersedeRevoked"?: true }. On word:"advance", args:["<cycle>", "--stop"] it names the grant to revoke: { "dispatcherId": "<owning scheduler id>", "reason"? }. Use codex-planning-entry for manual waves. A desktop-launcher-relay grant requires this launch to be listening for this exact workspace and cycle and may begin immediately. Wildcards, empty node maps, human-bypass fields (visible, autoApprove, token, proxy, ...) and single-node { node } shapes are refused. On any other line it is a smuggled whole-line authorization.',
      additionalProperties: true,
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
    if (!['word', 'args', 'help', 'cwd', 'authorize', 'docs', 'delivery', 'grant'].includes(key)) {
      return { ok: false, error: `unknown superworker argument "${key}" (allowed: word, args, help, cwd, authorize, docs, delivery, grant)` }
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
  if (value.grant !== undefined) {
    // Structural check only: the payload has two strict shapes by face (issuance on `cycle grant`,
    // revocation on `advance <cycle> --stop`), and each face validates its own shape in the
    // handler — including the forbidden-bypass fields the cycle-advance module refuses anyway.
    if (value.grant === null || typeof value.grant !== 'object' || Array.isArray(value.grant)) {
      return { ok: false, error: 'grant must be a JSON object: the whole-line authorization payload of `cycle grant` (issuance) or `advance <cycle> --stop` (revocation)' }
    }
    out.grant = { ...value.grant }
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
  if (word === 'cycle' && list[1] === 'grant') {
    // The whole-line authorization word, strictly distinct from the single-node `authorize`
    // payload of a real dispatch: it issues (or, never here — revocation spells `advance
    // --stop`) one grant whose shape the handler validates against the cycle-advance module.
    // A help request on the word or the line answers the plugin-authored page and never issues.
    const line = grantLineOf(list)
    if (line.error !== undefined) return { allowed: false, scope: 'refused', reason: line.error }
    const helpOnLine = list.slice(2).some((item) => isHelpToken(item))
    if (line.cycle === undefined || line.cycle === '') {
      if (helpOnLine) return { allowed: true, scope: 'help' }
      return { allowed: false, scope: 'refused', reason: '`cycle grant` names the cycle to authorize (cycle grant <cycle> [--json], with the `grant` payload)' }
    }
    if (helpOnLine) return { allowed: true, scope: 'help' }
    return { allowed: true, scope: 'grant', word, sub: 'grant' }
  }
  if (word === 'advance') {
    // The restricted whole-line advance faces (the cycle-advance module, never the upstream
    // engine's unlimited advance): `--preview` is strictly read-only; a bare advance runs one
    // grant-gated wave and refuses without a whole-line grant bound to this entry; `--stop`
    // revokes the grant its `grant` payload names. A help flag on a run/stop line is refused —
    // help never runs or stops an advance — while the word and the preview face answer help.
    const line = advanceLineOf(list)
    if (line.error !== undefined) return { allowed: false, scope: 'refused', reason: line.error }
    const helpOnLine = list.slice(1).some((item) => isHelpToken(item))
    if (line.cycle === undefined || line.cycle === '') {
      // The bare word answers its plugin-authored page like every group word with no sub-verb; a
      // line wearing flags but naming no cycle is a malformed invocation and refuses.
      if (helpOnLine || list.length === 1) return { allowed: true, scope: 'help' }
      return { allowed: false, scope: 'refused', reason: '`advance` names the cycle to preview, advance or stop (advance <cycle> [--preview] [--stop] [--json])' }
    }
    if (!line.preview && helpOnLine) {
      return {
        allowed: false,
        scope: 'refused',
        reason: line.stop
          ? '`advance --stop` stops a whole-line authorization and a help request never stops one; only the read-only preview `advance <cycle> --preview` answers a help flag'
          : '`advance` would run one authorized wave and a help request never runs one; only the read-only preview `advance <cycle> --preview` answers a help flag',
      }
    }
    if (line.preview) return { allowed: true, scope: 'advance-preview', word, sub: 'preview' }
    if (line.stop) return { allowed: true, scope: 'advance-stop', word, sub: 'stop' }
    return { allowed: true, scope: 'advance-run', word, sub: 'run' }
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
    return '> **Codex planning-entry help (takes precedence over the upstream reference below)**: this production entry is a planning surface. It reads back — help (`help:true` / `word:"help"`), `version`, `doctor` (without `--fix`), `plan` (graph reading: upstream / ready items / next step / blocking reasons), `dag list|info|context|search|open|validate|help`, `cycle list|current|show|preflight`, `config list|get|describe`, `session show|list`, `instruction list`, `spark list`, `hosts` (discover reachable hosts first) and `hosts --models <host>` (targeted model catalog of one named host only, never fanned out), plus the no-side-effect rehearsal `dispatch <cycle> --dry-run` and the read-only preview `advance <cycle> --preview` of one authorized whole-line wave — and it writes the plan itself: `cycle create` (create a line), `dag add` (one node or a `--from-file` batch, birth coloring with `--cycle`), `dag depend` (wire dependency edges), `config set` (selection knobs at the project, `--cycle <id>` or `--node <id>` layer; `--global` writes the user home and is refused), and `node docs` (the plugin helper word: its `docs` field writes `.superworker/nodes/<id>/intention.md` / `spec.md` for not-yet-started nodes), plus `hold <node> --cycle <line>` (pin the selected task onto the line; it opens no session). The whole-line authorization and its restricted advance faces — strictly separate in name and validation from the single-node `authorize` payload: `cycle grant <cycle>` issues the one whole-line authorization with the `grant` payload (every unfinished node\'s explicit host/model(/effort), a concurrency ceiling, stop semantics; wildcards, empty node maps and any human-bypass field are refused); `advance <cycle>` runs exactly one wave under an active grant bound to this entry\'s own dispatcher `codex-planning-entry` (receipts are acceptance only, a pending-check stops the line, nothing auto-continues — each wave is one explicit call); `advance <cycle> --stop` revokes the authorization its `grant` payload names by owning dispatcher. A desktop-launcher-relay grant can begin work immediately on the current listening launch. After exit, revoke the old grant and authorize again. External waves require execute-only-v1. Stop on manual-handoff. Planning writes act only on the workspace passed in `cwd`; a `--from-file` batch must be an absolute path inside that workspace. Real dispatch opens only on an explicit user authorization: `dispatch <cycle>` must carry the `authorize` payload (`{ "node": "<node id>" }`, naming exactly one held node) — one authorization covers that one node, and the request\'s own host word picks the face: the `dsh` and `antigravity` hosts open one chat through the shared engine claim and their own local doors (Antigravity needs a listed model ID with grade included, no separate effort), while the `codex` host (the driving host) runs a two-step desktop delivery — the first call creates and names one new chat on the running desktop (no model request yet, and the shared service must have broadcast the creation), then, after the user confirms the chat is visible in the sidebar, the same line plus the bare `--visible` flag starts the single turn. Receipts are acceptance receipts, never settlements; an unclear receipt stays pending check, and nothing is ever re-dispatched automatically or polled. The close-out of a desktop-delivered node is the one scoped settlement: `handoff` and `settle` answer only when they carry the `delivery` credential (`{ "token": "..." }` — the token the dispatched chat received in its prompt, checked against the workspace\'s delivery record), so one chat can close out exactly its own node and nothing else; every other `handoff`/`settle` call is refused with the same face as the other side-effect words. Every other word and sub-verb is refused — including `init`, `register`, `migrate`, `dispatch` without the `authorize` payload (the entry\'s `advance` opens only its three restricted faces; the upstream engine\'s unlimited advance and any unauthorized advance stay unreachable), `clean-temp`, `merge-ledger`, `roster`, `issue`, `doctor --fix`, `config unset`, `config set --global`, `dag update`, `dag rm`, `dag split`, `dag status`, `dag approve`, `dag revive`, `dag undepend`, `cycle start`, `cycle add`, `cycle pause`, `cycle resume`, `cycle rename`, `cycle close`, `cycle retry`, `cycle rm`, `instruction add`, `instruction resolve`, `instruction rm`, `instruction revive`, `spark add`, `spark promote`, `spark done`, `spark drop`, and every unlisted write/dispatch sub-verb: launching (`cycle start`/`cycle add`), settlement and automatic relay beyond the whole-line grant and the scoped delivery credential are downstream work this entry does not do — no session is opened (outside the authorized single-node dispatch and the restricted waves of a whole-line grant bound to this entry), nothing is queued, nothing is forwarded. A help request for a refused word or sub-verb is refused as well. Host and model listings are planning reads only: listing a model does not mean execution capability exists; without the user\'s explicit authorization this entry dispatches nothing. The upstream engine help below is a read-only reference; installing the plugin, reading help or probing the workspace never authorizes running tasks.'
  }
  return '> **Codex 规划入口帮助（优先于下方上游参考）**：本生产入口是规划面。读回——帮助（`help:true` / `word:"help"`）、`version`、`doctor`（不含 `--fix`）、`plan`（读图：上游 / 就绪项 / 下一步 / 阻塞原因）、`dag list|info|context|search|open|validate|help`、`cycle list|current|show|preflight`、`config list|get|describe`、`session show|list`、`instruction list`、`spark list`、`hosts`（先发现可达宿主）与 `hosts --models <host>`（只向点名宿主定向查询模型，不群发拉取），外加无副作用的派发预演 `dispatch <cycle> --dry-run` 与整线推进入口的只读预览 `advance <cycle> --preview`；规划写入——建线 `cycle create`、建点与批量建点 `dag add`（含 `--from-file` 批量与 `--cycle` 出生染线）、连边 `dag depend`、选型写入 `config set`（仅项目 / `--cycle <id>` / `--node <id>` 层；`--global` 写用户主目录，一律拒绝）、节点意图与规格 `node docs`（插件辅助词：用 `docs` 字段为未开跑节点写 `.superworker/nodes/<id>/intention.md` 与 `spec.md`）、认领选中任务 `hold <node> --cycle <线名>`（把选中的点钉到线上，不开会话）。整线授权与受限推进面（与单节点 `authorize` 授权严格分开命名与校验）：`cycle grant <cycle>` 以 `grant` 载荷签发整线授权（逐节点点名 host/model(/effort)、并发上限与停手语义；通配、空 nodes 与任何绕过人工门的字段一律拒绝）；`advance <cycle>` 在绑定本入口调度方 `codex-planning-entry` 的有效授权下恰好推进一波（回执只是接单回执，遇待核对停手，绝不自动继续，下一波永远是一次新的显式调用）；`advance <cycle> --stop` 以 `grant` 载荷点名归属调度方随时撤销授权——桌面接力 `desktop-launcher-relay` 只接受当前启动已监听的工作区和线，授权可能立即派单，退出后须重新授权。整线外派要求宿主支持 `execute-only-v1`，遇 `manual-handoff` 必须停下，禁止自动改走单节点派发。规划写入只作用于 `cwd` 指定的工作区；`--from-file` 批量文件必须是该工作区内的绝对路径。真实派发只在用户明确授权时开放：`dispatch <cycle>` 必须带 `authorize` 载荷（`{ "node": "<节点 id>" }`，点名恰好一个已认领节点）——一次授权只覆盖这一个节点，由请求自己的宿主词选择通道：`dsh` 和 `antigravity` 都走共享引擎的认领与材料，由各自的本机入站门牌接单（Antigravity 必须选目录中的模型 ID，档位随 ID，不另配 effort）；`codex` 宿主（驱动宿主）走两步桌面交付——第一次调用在正在运行的桌面上新建并命名一个聊天（尚无模型请求，且共享服务须已广播创建事件），待用户确认该聊天在桌面侧栏可见后，同一行再加裸旗标 `--visible` 才发出唯一一轮。回执只是接单回执、不是完成结算，回执不完整时保持待核对，绝不自动重发、不轮询。桌面派发节点的收尾是唯一放开的结算：`handoff` 与 `settle` 只在携带 `delivery` 凭据（`{ "token": "..." }`，即被派聊天在提示里收到的交付令牌，入口对照工作区的交付记录核验）时放行，一个聊天只能收尾它自己那个节点；其余任何 `handoff`/`settle` 调用都与其余副作用词一样被拒绝。其余词与子词一律被拒绝——包括 `init`、`register`、`migrate`、不带 `authorize` 授权载荷的 `dispatch`（入口 `advance` 只开放上述受限三面，上游引擎自身的无限制 advance 与无授权推进不可达）、`clean-temp`、`merge-ledger`、`roster`、`issue`、`doctor --fix`、`config unset`、`config set --global`、`dag update`、`dag rm`、`dag split`、`dag status`、`dag approve`、`dag revive`、`dag undepend`、`cycle start`、`cycle add`、`cycle pause`、`cycle resume`、`cycle rename`、`cycle close`、`cycle retry`、`cycle rm`、`instruction add`、`instruction resolve`、`instruction rm`、`instruction revive`、`spark add`、`spark promote`、`spark done`、`spark drop` 及未列出的写入/派发子词：起跑（`cycle start`、`cycle add`）、超出整线授权与交付凭据范围的结算和自动接力是下游工作，本入口不做——不开会话（用户明确授权的单节点派发、绑定本入口的整线授权下的受限推进除外）、不排队、不转发。对未开放的词或子词请求帮助也会被拒绝。宿主与模型清单只是规划读数：列得出模型不代表已具备执行能力，更不代表已派发；未经用户的明确授权本入口不派发任何任务。下方是随包上游引擎的帮助原文，仅作只读参照，不代表这些能力已经开放；安装插件、读取帮助或探查工作区都不构成运行任务的授权。'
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
  let version = '0.1.2'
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
 * The `advance <cycle> [--cycle <cycle>] [--preview] [--stop] [--json]` line's own cells, read by
 * the engine's token grammar (a value flag consumes the next token even when it spells a flag;
 * `--` ends the options and every token after it is a positional). The cycle is the first
 * positional or the `--cycle` value — exactly one spelling; `--preview`, `--stop` and `--json`
 * are bare flags before the terminator. Unknown flags, inline values on the bare flags, a cycle
 * named twice and extra positionals are refused by name in `error`.
 */
export function advanceLineOf(argv = []) {
  const list = Array.isArray(argv) ? argv : []
  const out = { cycle: undefined, preview: false, stop: false, json: false, help: false, error: undefined }
  const nameCycle = (token, how) => {
    if (out.cycle !== undefined) {
      out.error = `\`advance\` names the cycle twice (${JSON.stringify(out.cycle)} and ${JSON.stringify(token)}); pass one cycle name`
      return false
    }
    out.cycle = typeof token === 'string' ? token : undefined
    if (out.cycle === undefined || out.cycle === '') {
      out.error = `\`advance\` was refused because its ${how} is an empty token`
      return false
    }
    return true
  }
  let afterEnd = false
  let expectCycle = false
  let positionalSeen = false
  for (const token of list.slice(1)) {
    if (afterEnd) {
      if (positionalSeen || out.cycle !== undefined) {
        out.error = `\`advance\` takes at most one cycle name; ${JSON.stringify(token)} appeared after the options terminator \`--\``
        return out
      }
      if (!nameCycle(token, 'positional cycle after the options terminator')) return out
      positionalSeen = true
      continue
    }
    if (expectCycle) {
      // The engine consumes this token as --cycle's value even when it spells a flag.
      if (!nameCycle(token, '--cycle value')) return out
      positionalSeen = true
      expectCycle = false
      continue
    }
    if (token === '--') {
      afterEnd = true
      continue
    }
    const shape = dispatchFlagOf(token)
    if (shape === null) {
      if (positionalSeen) {
        out.error = `\`advance\` takes at most one cycle name; found a second positional (${JSON.stringify(token)})`
        return out
      }
      if (!nameCycle(token, 'positional cycle')) return out
      positionalSeen = true
      continue
    }
    if (shape.flag === ADVANCE_CYCLE_FLAG) {
      if (shape.inline !== undefined) {
        if (!nameCycle(shape.inline, '--cycle=<cycle> value')) return out
        positionalSeen = true
      } else {
        expectCycle = true
      }
      continue
    }
    if (shape.flag === ADVANCE_PREVIEW_FLAG || shape.flag === ADVANCE_STOP_FLAG || shape.flag === ADVANCE_JSON_FLAG || isHelpToken(shape.flag)) {
      if (shape.inline !== undefined) {
        out.error = `\`${shape.flag}\` is a bare flag and takes no value; drop ${JSON.stringify(token)}`
        return out
      }
      if (shape.flag === ADVANCE_PREVIEW_FLAG) out.preview = true
      else if (shape.flag === ADVANCE_STOP_FLAG) out.stop = true
      else if (isHelpToken(shape.flag)) out.help = true
      else out.json = true
      continue
    }
    out.error = `\`advance\` does not take the flag ${shape.flag}; the line spells advance [<cycle>] [--cycle <cycle>] [--preview] [--stop] [--json]`
    return out
  }
  if (expectCycle) {
    out.error = `\`advance --cycle\` is missing its value; name the cycle (advance <cycle> or advance --cycle <cycle>)`
    return out
  }
  if (out.preview && out.stop) {
    out.error = `\`advance\` cannot preview and stop at once: \`${ADVANCE_PREVIEW_FLAG}\` is the read-only preview and \`${ADVANCE_STOP_FLAG}\` revokes the whole-line authorization`
  }
  return out
}

/**
 * The `cycle grant <cycle> [--json]` line's own cells, judged by the same token grammar. The
 * cycle is the first positional; `--json` is the only bare flag; unknown flags, inline values and
 * extra positionals are refused by name in `error`.
 */
export function grantLineOf(argv = []) {
  const list = Array.isArray(argv) ? argv : []
  const out = { cycle: undefined, json: false, help: false, error: undefined }
  let afterEnd = false
  let positionalSeen = false
  for (const token of (list[0] === 'cycle' && list[1] === 'grant' ? list.slice(2) : list)) {
    if (afterEnd) {
      out.error = `\`cycle grant\` takes at most one positional (the cycle); ${JSON.stringify(token)} appeared after the options terminator \`--\``
      return out
    }
    if (token === '--') {
      afterEnd = true
      continue
    }
    const shape = dispatchFlagOf(token)
    if (shape === null) {
      if (positionalSeen) {
        out.error = `\`cycle grant\` takes at most one cycle name; found a second positional (${JSON.stringify(token)})`
        return out
      }
      if (typeof token !== 'string' || token.trim() === '') {
        out.error = '`cycle grant` was refused because its positional cycle is an empty token'
        return out
      }
      out.cycle = token
      positionalSeen = true
      continue
    }
    if (shape.flag === ADVANCE_JSON_FLAG || isHelpToken(shape.flag)) {
      if (shape.inline !== undefined) {
        out.error = `\`${shape.flag}\` is a bare flag and takes no value; drop ${JSON.stringify(token)}`
        return out
      }
      if (isHelpToken(shape.flag)) out.help = true
      else out.json = true
      continue
    }
    out.error = `\`cycle grant\` does not take the flag ${shape.flag}; the line spells cycle grant <cycle> [--json]`
    return out
  }
  return out
}

const GRANT_ISSUE_KEYS = Object.freeze(['dispatcherId', 'nodes', 'maxConcurrent', 'maxDispatches', 'whenShelved', 'expiresAt', 'supersedeRevoked'])
const GRANT_STOP_KEYS = Object.freeze(['dispatcherId', 'reason'])
const FORBIDDEN_GRANT_KEYS = new Set([
  'visible', 'skipVisibleConfirmation', 'autoApprove', 'approveAll', 'bypassHuman',
  'allowExtraNodes', 'allowModelDrift', 'wildcard', 'deliveryToken', 'token', 'proxy',
])
const SAFE_DISPATCHER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

/**
 * Validate one raw `grant` tool argument by face. `stop` accepts exactly `{ dispatcherId, reason? }`
 * — the caller must name the grant's owning scheduler, and the cycle-advance module re-proves
 * ownership against the stored grant. `issue` accepts the issuance shape and leaves the deep
 * checks (live graph coverage, selection equality, digest) to `issueCycleGrant`, which refuses
 * before anything is written. Returns `{ value }` or `{ error }`.
 */
export function validateGrantPayload(raw, face) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { error: 'the grant payload must be a JSON object' }
  }
  const keys = new Set(Object.keys(raw))
  if (face !== 'stop' && keys.has('node') && !keys.has('nodes')) {
    return { error: 'a single-node { node } authorization cannot be widened into a cycle grant; the whole-line `grant` payload names every node under "nodes" — it is strictly distinct from the dispatch `authorize` payload' }
  }
  for (const forbidden of FORBIDDEN_GRANT_KEYS) {
    if (keys.has(forbidden)) {
      return { error: `the grant payload carries the forbidden field "${forbidden}": whole-line grants never carry credentials, proxies or human-bypass fields` }
    }
  }
  const dispatcherIdOf = () => {
    const value = raw.dispatcherId
    if (typeof value !== 'string' || value.trim() === '' || !SAFE_DISPATCHER_PATTERN.test(value) || value.includes('..')) {
      return { error: 'grant.dispatcherId must be a safe identifier naming the grant\'s owning scheduler (the one `cycle grant` issued it to, e.g. codex-planning-entry or desktop-launcher-relay)' }
    }
    return { value: value.trim() }
  }
  if (face === 'stop') {
    for (const key of keys) {
      if (!GRANT_STOP_KEYS.includes(key)) return { error: `the \`grant\` payload of \`advance --stop\` carries unknown field "${key}" (allowed: ${GRANT_STOP_KEYS.join(', ')})` }
    }
    const owner = dispatcherIdOf()
    if (owner.error !== undefined) return owner
    if (raw.reason !== undefined && (typeof raw.reason !== 'string' || raw.reason.trim() === '')) {
      return { error: 'grant.reason, when present, must be a non-empty string' }
    }
    return { value: { dispatcherId: owner.value, ...(raw.reason === undefined ? {} : { reason: raw.reason.trim() }) } }
  }
  for (const key of keys) {
    if (!GRANT_ISSUE_KEYS.includes(key)) return { error: `the grant payload carries unknown field "${key}" (allowed: ${GRANT_ISSUE_KEYS.join(', ')})` }
  }
  const owner = dispatcherIdOf()
  if (owner.error !== undefined) return owner
  if (![PLANNING_ENTRY_DISPATCHER_ID, DEFAULT_RELAY_DISPATCHER_ID].includes(owner.value)) {
    return { error: 'grant.dispatcherId must be codex-planning-entry or desktop-launcher-relay' }
  }
  const rawNodes = raw.nodes
  if (rawNodes === null || typeof rawNodes !== 'object' || Array.isArray(rawNodes) || Object.keys(rawNodes).length === 0) {
    return { error: 'grant.nodes must be a non-empty object mapping node ids to { host, model, effort? } — every unfinished node of the line must be explicitly covered' }
  }
  const nodes = {}
  for (const [id, selection] of Object.entries(rawNodes)) {
    if (selection === null || typeof selection !== 'object' || Array.isArray(selection)) {
      return { error: `grant.nodes["${id}"] must be an object { host, model, effort? }` }
    }
    for (const key of Object.keys(selection)) {
      if (!['host', 'model', 'effort'].includes(key)) {
        return { error: `grant.nodes["${id}"] carries unknown field "${key}" (allowed: host, model, effort)` }
      }
    }
    if (typeof selection.host !== 'string' || selection.host.trim() === '') {
      return { error: `grant.nodes["${id}"].host must be a non-empty string (dsh, antigravity or codex)` }
    }
    if (typeof selection.model !== 'string' || selection.model.trim() === '') {
      return { error: `grant.nodes["${id}"].model must be a non-empty explicit model id` }
    }
    if (selection.effort !== undefined && (typeof selection.effort !== 'string' || selection.effort.trim() === '')) {
      return { error: `grant.nodes["${id}"].effort, when present, must be a non-empty string` }
    }
    nodes[id] = { host: selection.host.trim(), model: selection.model.trim(), ...(selection.effort === undefined ? {} : { effort: selection.effort.trim() }) }
  }
  if (!Number.isInteger(raw.maxConcurrent) || raw.maxConcurrent < 1) {
    return { error: 'grant.maxConcurrent must be a positive integer' }
  }
  if (raw.maxDispatches !== undefined && raw.maxDispatches !== null && (!Number.isInteger(raw.maxDispatches) || raw.maxDispatches < 1)) {
    return { error: 'grant.maxDispatches, when present, must be a positive integer or null' }
  }
  if (raw.whenShelved !== undefined && raw.whenShelved !== 'stop' && raw.whenShelved !== 'continue') {
    return { error: 'grant.whenShelved, when present, must be "stop" or "continue"' }
  }
  if (raw.expiresAt !== undefined && raw.expiresAt !== null && (typeof raw.expiresAt !== 'string' || Number.isNaN(Date.parse(raw.expiresAt)))) {
    return { error: 'grant.expiresAt, when present, must be an ISO-8601 timestamp or null' }
  }
  if (raw.supersedeRevoked !== undefined && typeof raw.supersedeRevoked !== 'boolean') {
    return { error: 'grant.supersedeRevoked, when present, must be true or false' }
  }
  return {
    value: {
      dispatcherId: owner.value,
      nodes,
      maxConcurrent: raw.maxConcurrent,
      ...(raw.maxDispatches === undefined ? {} : { maxDispatches: raw.maxDispatches }),
      ...(raw.whenShelved === undefined ? {} : { whenShelved: raw.whenShelved }),
      ...(raw.expiresAt === undefined ? {} : { expiresAt: raw.expiresAt }),
      ...(raw.supersedeRevoked === undefined ? {} : { supersedeRevoked: raw.supersedeRevoked }),
    },
  }
}

/** The text answer for one read-only `advance <cycle> --preview` plan (or the plan as JSON). */
export function formatAdvancePreview(plan, asJson = false) {
  if (asJson) return { result: { content: [{ type: 'text', text: `${JSON.stringify(plan, null, 2)}\n` }] } }
  const lines = [
    'advance preview (read-only — nothing claimed, nothing dispatched, nothing written):',
    `cycle ${plan.cycle} @ ${plan.workspaceRoot}`,
    `grant: ${plan.grantId ?? 'none'}${plan.dispatcherId === null ? '' : ` (dispatcher ${plan.dispatcherId})`}${plan.expiresAt === null ? '' : `, expires ${plan.expiresAt}`}`,
    `status: ${plan.status} — canAdvance: ${plan.canAdvance}`,
  ]
  if (Array.isArray(plan.plannedNodes) && plan.plannedNodes.length > 0) {
    lines.push(`planned this wave (${plan.plannedNodes.length}):`)
    for (const node of plan.plannedNodes) {
      lines.push(`  - ${node.nodeId} "${node.title}" host=${node.host} model=${node.model}${node.effort === undefined ? '' : ` effort=${node.effort}`} action=${node.action}${node.requiresVisibleConfirmation ? ' (codex: create-only — waits for your visible confirmation and approval)' : ''}`)
    }
  } else {
    lines.push('planned this wave: none')
  }
  const concurrency = plan.concurrency ?? {}
  lines.push(`concurrency: effective ${concurrency.effectiveMaxConcurrent} = min(grant ${concurrency.grantMaxConcurrent}, cycle parallel ${concurrency.cycleParallel}); active ${concurrency.activeCount}; free ${concurrency.freeSlots}`)
  const budget = plan.budget ?? {}
  lines.push(`budget: maxDispatches ${budget.maxDispatches ?? 'none'}; dispatched ${budget.dispatchedCount}; remaining ${budget.remainingDispatches ?? 'none'}`)
  if (plan.costOwner?.summary) lines.push(`cost: ${plan.costOwner.summary}`)
  lines.push(`awaiting-visible: ${plan.awaitingVisible?.length ? plan.awaitingVisible.map((item) => item.nodeId).join(', ') : 'none'}`)
  lines.push(`pending-check: ${plan.pendingCheck?.length ? plan.pendingCheck.map((item) => `${item.nodeId} (${item.code})`).join(', ') : 'none'}`)
  lines.push(`completed so far: ${plan.completed?.length ? plan.completed.join(', ') : 'none'}`)
  if (Array.isArray(plan.pendingDependencies) && plan.pendingDependencies.length > 0) {
    lines.push(`waiting on dependencies: ${plan.pendingDependencies.map((item) => `${item.nodeId} -> ${item.waitingOn.join(', ')}`).join('; ')}`)
  }
  if (Array.isArray(plan.outsideGrant) && plan.outsideGrant.length > 0) {
    lines.push(`outside the grant (never dispatched): ${plan.outsideGrant.join(', ')}`)
  }
  lines.push(`blocked: ${Array.isArray(plan.blocked) && plan.blocked.length > 0 ? '' : 'none'}`)
  for (const blocker of plan.blocked ?? []) lines.push(`  - ${blocker.code}${blocker.nodeId === undefined ? '' : ` [${blocker.nodeId}]`}: ${blocker.message}`)
  for (const warning of plan.warnings ?? []) lines.push(`warning: ${warning}`)
  lines.push('next: fix the named reasons, or run `advance <cycle>` for one wave — acceptance receipts only, the entry never polls and never auto-continues')
  return { result: { content: [{ type: 'text', text: lines.join('\n') }] } }
}

/** The text answer for one `advance <cycle>` wave receipt (or the receipt as JSON). */
export function formatAdvanceReceipt(receipt, asJson = false) {
  if (asJson) return { result: { content: [{ type: 'text', text: `${JSON.stringify(receipt, null, 2)}\n` }] } }
  const dispatched = Array.isArray(receipt.dispatched) ? receipt.dispatched : []
  const lines = [
    `advance ${receipt.action}: cycle ${receipt.cycle} (grant ${receipt.grantId ?? 'none'}, dispatcher ${receipt.dispatcherId})`,
  ]
  if (dispatched.length > 0) {
    lines.push(`dispatched this wave (${dispatched.length}):`)
    for (const item of dispatched) {
      lines.push(`  - ${item.nodeId} host=${item.host} model=${item.model} → ${item.status}${item.sessionId === undefined ? '' : ` session ${item.sessionId}`}${item.threadId === undefined ? '' : ` chat ${item.threadId}`}`)
    }
    lines.push('receipts are acceptance only — completion and settlement belong to the executing side; codex-routed nodes wait for your visible confirmation before their single turn is sent')
  } else {
    lines.push('dispatched this wave: none')
  }
  const refused = Array.isArray(receipt.refused) ? receipt.refused : []
  if (refused.length > 0) {
    lines.push(`refused (provably nothing sent): ${refused.map((item) => `${item.nodeId} [${item.code}]`).join(', ')}`)
  }
  if (refused.some(item => item.code === 'manual-handoff')) {
    lines.push('This host cannot guarantee execution without native relay (execute-only-v1). Reconcile any open work and stop this grant before deciding whether to authorize a separate native handoff.')
  }
  const pendingCheck = Array.isArray(receipt.pendingCheck) ? receipt.pendingCheck : []
  if (pendingCheck.length > 0) {
    lines.push(`pending-check — the line stops here until you reconcile (the entry never retries, re-sends or clears records): ${pendingCheck.map((item) => item.nodeId).join(', ')}`)
  }
  const blocked = Array.isArray(receipt.blocked) ? receipt.blocked : []
  if (blocked.length > 0) {
    lines.push('blocked:')
    for (const blocker of blocked) lines.push(`  - ${blocker.code}${blocker.nodeId === undefined ? '' : ` [${blocker.nodeId}]`}: ${blocker.message}`)
  }
  for (const warning of receipt.warnings ?? []) lines.push(`warning: ${warning}`)
  lines.push('one call runs one wave; read back with `advance <cycle> --preview`, `plan` or `cycle show` — this entry never polls and never auto-continues')
  return { result: { content: [{ type: 'text', text: lines.join('\n') }] } }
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
    return createDesktopExecutor({ workspaceRoot: projectRoot, threadCwd, ...desktop })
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
    // The whole-line authorization payload rides its two lines only (`cycle grant` issuance and
    // `advance <cycle> --stop` revocation): on a read, a rehearsal, a real dispatch, a help
    // request or any other word it is a smuggled whole-line authorization, refused before
    // anything is read, authorized, dispatched or written.
    if (args.grant !== undefined && (!(policy.scope === 'grant' || policy.scope === 'advance-stop') || isHelpRequest(args))) {
      return { result: toolError(
        'Invalid arguments for superworker: the `grant` argument is the whole-line authorization payload of `cycle grant` (issuance) or `advance <cycle> --stop` (revocation) only; on this line it is a smuggled whole-line authorization and was refused. Nothing was read, authorized, dispatched or written.',
      ) }
    }

    const metadata = await metadataPromise
    const engine = await getEngine()
    const chosenLanguage = language ?? metadata.language

    // Help requests AND bare-word scope-help lines (an open word named with no sub-verb or no
    // arguments) answer passive pages only — presentation, never authorization.
    if (isHelpRequest(args) || policy.scope === 'help') {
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
      // The restricted whole-line faces are plugin-authored words too (`advance` re-spells the
      // word away from the engine's unlimited advance; `cycle grant` has no engine sub-verb), so
      // their help requests answer plugin pages stating exactly what this entry exposes.
      if (argv[0] === 'advance') {
        return { result: helpResult({ code: 0, stdout: advanceHelpText(chosenLanguage), stderr: '' }, chosenLanguage) }
      }
      if (argv[0] === 'cycle' && argv[1] === 'grant') {
        return { result: helpResult({ code: 0, stdout: cycleGrantHelpText(chosenLanguage), stderr: '' }, chosenLanguage) }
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
    // executor to the previewed route. The same read-only gates as the
    // rehearsal judge the line first, so a missing selection or an unsupported host is refused
    // before the claim.
    if (policy.scope === 'dispatch') {
      if (args.authorize === undefined) {
        return { result: toolError(
          'Refused by the Codex SuperWorker planning entry: `dispatch` without `--dry-run` would open real sessions and is refused without an explicit dispatch authorization; only the no-side-effect rehearsal `dispatch <cycle> --dry-run` is exposed without one. To dispatch the selected task, pass the `authorize` payload naming exactly one held node ({ "node": "<node id>" }) — one authorization covers one node, routed at the dsh or antigravity host (its local door) or the codex host (a new chat on the running desktop), and judged by the same gates as the rehearsal. Nothing was changed, no session was opened, nothing was queued or forwarded to another host.',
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
        executor: {
          async dispatch(request) {
            // The engine resolves selection again under the same dispatch. Never retarget
            // the authorized delivery if another writer changed the route after preview.
            if (request.node !== authorizedNode || request.cycle !== preview.cycle ||
                request.host !== preview.host || request.model !== preview.model || request.effort !== preview.effort) {
              throw new Error('dispatch-refused selection changed after preview, check the selected node again')
            }
            return executor.dispatch(request)
          },
        },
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
              try { desktopExecutor.checkPending(deliveryRecord) } catch (error) {
                return { result: toolError(error.message) }
              }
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
              if (/^desktop-dispatch-refused launch-changed\b/.test(message)) {
                return { result: toolError(message) }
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
      // Read the same gates and route as the rehearsal before binding a single executor.
      const preview = await handle.conductor.dispatchPreview({ cycle: line.cycle, node: authorizedNode, ...(line.model === undefined ? {} : { model: line.model }) })
      let executor
      const unresolved = (await engine.readRelayFaults(projectRoot))[authorizedNode]
      if (unresolved?.code === 'antigravity-dispatch-unknown') {
        return { result: toolError('dispatch pending check (待核对): reconcile the previous Antigravity delivery with its session and audit record before proceeding. No new session was opened.') }
      }
      if (preview.host === DESKTOP_HOST_WORD) {
        executor = desktopExecutor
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
        const priorFault = unresolved
        const priorFaultNote = priorFault === undefined ? null : `note: this node still carries an unresolved dispatch fault (code ${priorFault.code}, last at ${priorFault.at}, count ${priorFault.count}) — verify it against the delivery record before treating any new dispatch as fresh`
        let receipt
        try {
          await desktopExecutor.prepare()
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
        } finally {
          desktopExecutor.release()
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
      const host = preview.host
      if (host !== 'dsh' && host !== 'antigravity') {
        return { result: toolError(
          `dispatch refused before the claim (nothing was dispatched, nothing was claimed): the authorized node routes at ${preview.host === undefined ? 'no host' : `the host "${preview.host}"`}; this entry delivers only at the dsh, antigravity and codex hosts. Name the selection first — config set host dsh|antigravity|codex --node ${authorizedNode} — or rehearse with dispatch ${line.cycle} --dry-run.`,
        ) }
      }
      if (dispatchVisibleFlagOf(argv)) {
        return { result: toolError(
          `dispatch refused before the claim (nothing was dispatched): --visible belongs to the desktop delivery of a ${DESKTOP_HOST_WORD}-routed node, and this node routes at ${host} — the external host opens its session in one step and has no send step. Nothing was dispatched, nothing was claimed.`,
        ) }
      }
      if (preview.ready !== true) {
        return { result: toolError(
          `dispatch refused before the claim (nothing was dispatched, nothing was claimed): the engine's own gates block this node on cycle ${line.cycle}\n${preview.blocked.map((reason) => `  - ${reason}`).join('\n')}`,
        ) }
      }
      // An unresolved dispatch fault on this node rides the answer as a warning: the doubt stays
      // pending check until a successful dispatch or a settle washes it — never silently dropped.
      const label = host === 'dsh' ? 'DSH' : 'Antigravity'
      const auditPath = join(projectRoot, '.superworker', 'meta', host + '-dispatch-audit.jsonl')
      const priorFault = unresolved
      const priorFaultNote = priorFault === undefined ? null : `note: this node still carries an unresolved dispatch fault (code ${priorFault.code}, last at ${priorFault.at}, count ${priorFault.count}) — verify it against the ${label} record before treating any new dispatch as fresh`
      let receipt
      try {
        executor = host === 'dsh' ? executorOf(projectRoot)
          : createAntigravityExecutor({ probe, workspaceRoot: projectRoot, auditFile: auditPath })
        if (host === 'antigravity') await executor.prepare(preview)
        receipt = await handle.conductor.dispatch({
          cycle: line.cycle,
          node: authorizedNode,
          ...(line.model === undefined ? {} : { model: line.model }),
        })
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        if (message.startsWith(host + '-dispatch-unknown ') ||
            (host === 'antigravity' && executor?.adapter.auditTrail().at(-1)?.outcome === 'opened')) {
          let faultWriteWarning = null
          try {
            await engine.recordRelayFault(projectRoot, {
              node: authorizedNode,
              cycle: line.cycle,
              code: host + '-dispatch-unknown',
              detail: message,
              source: 'codex-superworker-mcp',
              host,
            })
          } catch (faultError) {
            faultWriteWarning = `the relay-fault record could not be written (${faultError instanceof Error ? faultError.message : String(faultError)}); the doubt lives in this answer and in the executor's audit trail only`
          }
          const last = executor.adapter.auditTrail().at(-1)
          const auditWriteWarning = last?.auditWriteFailed === true
            ? `the audit line could not be appended to ${auditPath}. Keep this answer for reconciliation.`
            : null
          const text = [
            last?.outcome === 'opened'
              ? `dispatch outcome UNKNOWN: the ${label} session ${last.sessionId} opened but recording the claim failed — pending check (待核对)`
              : `dispatch outcome UNKNOWN: whether the ${label} host opened a chat is unsettled — the node stays pending check (待核对)`,
            ...(host === 'antigravity' && last ? [`dispatch ${last.dispatchId} for ${last.node}, model ${last.model}, check ${auditPath}`] : []),
            message,
            ...(priorFaultNote !== null ? [priorFaultNote] : []),
            ...(faultWriteWarning !== null ? [faultWriteWarning] : []),
            ...(auditWriteWarning !== null ? [auditWriteWarning] : []),
            `this entry never re-dispatches on its own: check the ${label} record and the audit line before any fresh decision`,
          ].join('\n')
          return { result: toolError(text) }
        }
        if (message.startsWith(host + '-dispatch-refused ')) {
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
      const openedLastAudit = executor.adapter.auditTrail().at(-1)
      const auditWriteWarning = openedLastAudit?.auditWriteFailed === true
        ? `the audit line could not be appended to ${auditPath}; the checking clues of this dispatch live in the receipt and the ${label}-side records only`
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
        ...(host === 'antigravity' ? [`model: ${session.model}`] : []),
        `prompt material: ${receipt.prompt}`,
        'receipt: acceptance only — the host opened the chat; settlement is the execution host\u2019s close-out, and this planning entry settles nothing',
        'read the result back with plan / cycle show / session list once the execution host has filed its ticket — this entry does not poll',
        ...notes,
      ].join('\n')
      return { result: { content: [{ type: 'text', text }] } }
    }

    // The whole-line authorization: `cycle grant <cycle>` with the `grant` payload. The payload is
    // validated by shape here; the cycle-advance module then proves live graph coverage, exact
    // selection equality and the grant-file preconditions before a byte is written, and refusal
    // leaves no authorization behind.
    if (policy.scope === 'grant') {
      const line = grantLineOf(argv)
      if (line.cycle === undefined || line.cycle === '') {
        return { result: toolError('Invalid arguments for superworker: `cycle grant` names the cycle to authorize (cycle grant <cycle> [--json], with the `grant` payload). Nothing was run.') }
      }
      if (!SAFE_DISPATCHER_PATTERN.test(line.cycle) || line.cycle.includes('..')) {
        return { result: toolError(`Invalid arguments for superworker: ${JSON.stringify(line.cycle)} is not a usable cycle id for \`cycle grant\` (a safe segment of letters, digits, dots, dashes or underscores starting alphanumeric). Nothing was run.`) }
      }
      if (args.grant === undefined) {
        return { result: toolError(
          'Refused by the Codex SuperWorker planning entry: `cycle grant` issues a whole-line authorization and is refused without the explicit `grant` payload ({ "dispatcherId": "...", "nodes": { "<node id>": { "host", "model", "effort"? } }, "maxConcurrent": <n>, ... }) naming every unfinished node\'s selection. Nothing was authorized or written.',
        ) }
      }
      const payload = validateGrantPayload(args.grant, 'issue')
      if (payload.error !== undefined) {
        return { result: toolError(`Invalid arguments for superworker: the \`grant\` payload was refused: ${payload.error}. Nothing was authorized or written.`) }
      }
      const relay = payload.value.dispatcherId === DEFAULT_RELAY_DISPATCHER_ID
        ? relayForGrant(projectRoot, line.cycle) : null
      if (relay && !relay.ok) {
        return { result: toolError(`Desktop relay grant refused (${relay.code}): ${relay.reason}. No authorization was issued.`) }
      }
      let grant
      try {
        grant = await issueCycleGrant({
          engine,
          workspaceRoot: projectRoot,
          cycle: line.cycle,
          ...payload.value,
          ...(relay ? { launchId: relay.launchId, isDispatchAllowed: relay.isDispatchAllowed } : {}),
          hostsProbe: probe,
          vendorRoot,
          pluginsDir,
          ...(homeDir === undefined ? {} : { homeDir }),
          language: chosenLanguage,
        })
      } catch (error) {
        if (error instanceof CycleAdvanceError && error.kind === 'refused') {
          return { result: toolError(`Refused by the Codex SuperWorker planning entry: the whole-line grant was refused by the cycle-advance module (${error.message}). Nothing was authorized.`) }
        }
        throw error
      }
      const payloadOut = {
        action: 'grant_issued',
        grant_id: grant.grantId,
        cycle: grant.cycle,
        dispatcher_id: grant.dispatcherId,
        node_count: Object.keys(grant.scope.nodes).length,
        unfinished_nodes: grant.scope.graphSnapshot.unfinishedCycleNodes,
        max_concurrent: grant.scope.maxConcurrent,
        max_dispatches: grant.scope.maxDispatches,
        when_shelved: grant.scope.whenShelved,
        expires_at: grant.expiresAt,
        grant_file: join(projectRoot, '.superworker', 'meta', 'cycle-advance', 'grants', `${grant.cycle}.json`),
        note: relay
          ? 'This launch may start work immediately. Stop with advance <cycle> --stop naming desktop-launcher-relay.'
          : 'Run one wave per advance <cycle> call. Stop with advance <cycle> --stop naming codex-planning-entry.',
      }
      if (line.json) return { result: { content: [{ type: 'text', text: `${JSON.stringify(payloadOut, null, 2)}\n` }] } }
      const text = [
        `cycle grant issued: ${grant.grantId} for cycle ${grant.cycle}`,
        `dispatcher: ${grant.dispatcherId} — this entry runs waves only when it is ${PLANNING_ENTRY_DISPATCHER_ID}; the desktop relay can run only on the current launch`,
        `coverage: ${Object.keys(grant.scope.nodes).length} node(s), ${grant.scope.graphSnapshot.unfinishedCycleNodes.length} unfinished, maxConcurrent ${grant.scope.maxConcurrent}${grant.scope.maxDispatches === null ? '' : `, maxDispatches ${grant.scope.maxDispatches}`}, whenShelved ${grant.scope.whenShelved}${grant.expiresAt === null ? '' : `, expires ${grant.expiresAt}`}`,
        `grant file: ${payloadOut.grant_file} (audit: .superworker/meta/cycle-advance/audit.jsonl)`,
        payloadOut.note,
      ].join('\n')
      return { result: { content: [{ type: 'text', text }] } }
    }

    // The restricted whole-line advance faces: `--preview` is strictly read-only; a bare advance
    // runs one grant-gated wave bound to this entry's dispatcher; `--stop` revokes the grant its
    // payload names. The upstream engine's own advance never runs through this entry.
    if (policy.scope === 'advance-preview' || policy.scope === 'advance-run' || policy.scope === 'advance-stop') {
      const line = advanceLineOf(argv)
      const cycleId = line.cycle
      const advanceRefusal = (reason) => toolError(`Refused by the Codex SuperWorker planning entry: ${reason}. Nothing was changed, no session was opened, nothing was queued or forwarded to another host.`)
      if (cycleId === undefined || cycleId === '' || !SAFE_DISPATCHER_PATTERN.test(cycleId) || cycleId.includes('..')) {
        return { result: toolError(`Invalid arguments for superworker: ${JSON.stringify(cycleId ?? '')} is not a usable cycle id for the advance faces (a safe segment of letters, digits, dots, dashes or underscores starting alphanumeric). Nothing was run.`) }
      }
      if (policy.scope === 'advance-preview') {
        const plan = await previewCycleAdvance({
          engine,
          workspaceRoot: projectRoot,
          cycle: cycleId,
          dispatcherId: PLANNING_ENTRY_DISPATCHER_ID,
          hostsProbe: probe,
          vendorRoot,
          pluginsDir,
          ...(homeDir === undefined ? {} : { homeDir }),
          language: chosenLanguage,
        })
        return formatAdvancePreview(plan, line.json)
      }
      if (policy.scope === 'advance-stop') {
        if (args.grant === undefined) {
          return { result: advanceRefusal('`advance --stop` revokes a whole-line authorization and is refused without the `grant` payload naming its owning scheduler ({ "dispatcherId": "...", "reason"? }) — only the owner can stop it') }
        }
        const payload = validateGrantPayload(args.grant, 'stop')
        if (payload.error !== undefined) {
          return { result: toolError(`Invalid arguments for superworker: the \`grant\` payload was refused: ${payload.error}. Nothing was stopped or written.`) }
        }
        const existing = readCycleGrant(projectRoot, cycleId)
        if (!existing.ok) {
          return { result: advanceRefusal(`there is no whole-line grant to stop for cycle "${cycleId}" (${existing.code}: ${existing.error})`) }
        }
        let revoked
        try {
          revoked = revokeCycleGrant({ workspaceRoot: projectRoot, cycle: cycleId, dispatcherId: payload.value.dispatcherId, expectedGrantId: existing.grant.grantId, reason: payload.value.reason })
        } catch (error) {
          if (error instanceof CycleAdvanceError && error.kind === 'refused') {
            return { result: advanceRefusal(`the stop was refused by the cycle-advance module (${error.message})`) }
          }
          throw error
        }
        const payloadOut = {
          action: revoked.status === 'revoked' && revoked.revokedAt !== null && existing.grant.status === 'active' ? 'grant_revoked' : 'grant_already_revoked',
          grant_id: revoked.grantId,
          cycle: revoked.cycle,
          dispatcher_id: revoked.dispatcherId,
          status: revoked.status,
          revoked_at: revoked.revokedAt,
          reason: revoked.revokedReason,
        }
        if (line.json) return { result: { content: [{ type: 'text', text: `${JSON.stringify(payloadOut, null, 2)}\n` }] } }
        const text = [
          `advance stopped: grant ${revoked.grantId} on cycle ${revoked.cycle} is ${revoked.status}${revoked.revokedAt === null ? '' : ` (revoked at ${revoked.revokedAt})`}`,
          `dispatcher: ${revoked.dispatcherId}${payload.value.reason === undefined ? '' : ` — reason: ${payload.value.reason}`}`,
          'every scheduler holding this grant sees grant-revoked on its next check and stops for good (relays latch shut); nothing already dispatched is recalled',
          'resume is a fresh human decision: `cycle grant` with supersedeRevoked: true issues a new grantId',
        ].join('\n')
        return { result: { content: [{ type: 'text', text }] } }
      }
      // advance-run: one authorized wave. The drill switch and the grant precondition are judged
      // here so a permanently-blocked line stays byte-clean (no locks taken); the module then
      // re-checks every gate inside its own cycle lock.
      const drill = envSpawnDrillSwitch(dshEnv ?? process.env)
      if (drill) {
        return { result: advanceRefusal('the machine-wide drill switch DSH_CONDUCT_SPAWN_DRY_RUN is on, so an authorized whole-line advance would silently degrade into a drill; unset the switch or read `advance <cycle> --preview` instead') }
      }
      const existing = readCycleGrant(projectRoot, cycleId)
      if (!existing.ok) {
        const reason = existing.code === 'grant-missing'
          ? `no whole-line grant exists for cycle "${cycleId}"; issue one with \`cycle grant ${cycleId}\` and the \`grant\` payload (the whole-line authorization, strictly distinct from a single-node dispatch \`authorize\`)`
          : `the stored whole-line grant for cycle "${cycleId}" is not usable (${existing.code}: ${existing.error}); reconcile the record before advancing`
        return { result: advanceRefusal(reason) }
      }
      if (existing.grant.dispatcherId !== PLANNING_ENTRY_DISPATCHER_ID) {
        return { result: advanceRefusal(`the whole-line grant ${existing.grant.grantId} belongs to dispatcher "${existing.grant.dispatcherId}", not this entry (${PLANNING_ENTRY_DISPATCHER_ID}) — this entry can preview it or stop it by naming that dispatcher`) }
      }
      if (existing.grant.status !== 'active') {
        return { result: advanceRefusal(`the whole-line grant ${existing.grant.grantId} is ${existing.grant.status}${existing.grant.revokedAt === null ? '' : ` (revoked at ${existing.grant.revokedAt})`}; issue a fresh one with \`cycle grant ${cycleId}\` and supersedeRevoked: true`) }
      }
      if (existing.grant.expiresAt !== null && Date.parse(existing.grant.expiresAt) <= Date.now()) {
        return { result: advanceRefusal(`the whole-line grant ${existing.grant.grantId} expired at ${existing.grant.expiresAt}; revoke it first and issue a fresh one with \`cycle grant ${cycleId}\` and supersedeRevoked: true`) }
      }
      const codexGranted = Object.entries(existing.grant.scope.nodes).filter(([, selection]) => selection.host === DESKTOP_HOST_WORD).map(([id]) => id)
      if (codexGranted.length > 0) {
        const association = verifyWorktreeAssociation({ workspaceRoot: dir.path, repoRoot: projectRoot, requireBacklink: true })
        if (!association.ok) {
          return { result: toolError(`desktop-dispatch-refused workspace-association: ${association.reason}. Nothing was created.`) }
        }
      }
      const advanceExecutor = createRelayExecutor({
        dsh: executorOf(projectRoot),
        antigravity: createAntigravityExecutor({ probe, workspaceRoot: projectRoot, auditFile: join(projectRoot, '.superworker', 'meta', 'antigravity-dispatch-audit.jsonl') }),
        desktop: desktopExecutorOf(projectRoot, dir.path),
      })
      let receipt
      try {
        receipt = await advanceCycle({
          engine,
          workspaceRoot: projectRoot,
          cycle: cycleId,
          dispatcherId: PLANNING_ENTRY_DISPATCHER_ID,
          expectedGrantId: existing.grant.grantId,
          executor: advanceExecutor,
          hostsProbe: probe,
          vendorRoot,
          pluginsDir,
          ...(homeDir === undefined ? {} : { homeDir }),
          language: chosenLanguage,
        })
      } catch (error) {
        if (error instanceof CycleAdvanceError && error.kind === 'refused') {
          return { result: advanceRefusal(`the whole-line advance was refused by the cycle-advance module (${error.message})`) }
        }
        throw error
      }
      return formatAdvanceReceipt(receipt, line.json)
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
          description: `${what}. One planning tool for the active workspace passed in cwd. It reads the plan back (help, workspace checks version/doctor without --fix, the read-only query allowlist, host discovery with targeted per-host model catalogs via hosts / hosts --models <host>, selection preflight via cycle preflight, and the no-side-effect dispatch rehearsal dispatch <cycle> --dry-run) and it writes the plan itself: cycle create (create a line), dag add (one node or a --from-file batch, birth coloring with --cycle), dag depend (wire dependency edges), config set (selection knobs at the project, --cycle or --node layer of this workspace; --global writes the user home and is refused), hold (pin the selected task onto a line; opens no session), and the plugin helper word node with args ["docs"] plus a docs field ({ node id: { intention?, spec? } }) writing .superworker/nodes/<id>/intention.md and spec.md for not-yet-started nodes. Real dispatch opens only on an explicit user authorization: dispatch <cycle> with an authorize payload ({ "node": "<node id>" }) naming exactly one held node delivers that one node by its own host word — the dsh and antigravity hosts open the chat through the shared engine and their local doors (Antigravity requires a listed model ID, no separate effort), while the codex host (the driving host) runs a two-step desktop delivery: the first call creates and names one new chat on the running desktop with no model request (the shared service must have broadcast the creation), and after the user confirms the chat is visible in the sidebar the same line plus the bare --visible flag starts the single turn. Receipts are acceptance receipts, never settlements; an unclear receipt stays pending check and nothing is re-dispatched automatically or polled. The close-out of a desktop-delivered node is the one scoped settlement: handoff and settle answer only when they carry the delivery credential ({ "token": "..." } — the token the dispatched chat received in its prompt, verified against the workspace's delivery record), so one chat closes out exactly its own node; every other handoff/settle call is refused. The whole-line faces are open too, strictly separate from the single-node authorize payload: cycle grant <cycle> issues the one whole-line authorization with the grant payload (every unfinished node's explicit host/model(/effort), a concurrency ceiling, stop semantics; wildcards and human-bypass fields are refused), advance <cycle> --preview reads one authorized wave back without writing anything, advance <cycle> runs exactly one grant-gated wave bound to this entry's own dispatcher codex-planning-entry (acceptance receipts only; a pending-check stops the line; one call runs one wave and nothing auto-continues), and advance <cycle> --stop revokes the grant its grant payload names by owning dispatcher — desktop-launcher-relay runs only on the current listening launch and can be stopped here. Whole-line delivery to DSH or Antigravity requires execute-only-v1, otherwise it stops at manual-handoff before opening a session. help:true answers the allowed/refused notice plus the upstream reference for the index, an open word, or an open sub-verb (node, advance and cycle grant answer their own plugin-authored pages); a help request for a refused word or sub-verb is refused as well. Planning writes act only on the selected workspace: a --from-file batch must be an absolute path inside it, a docs payload is refused on any line that is not node docs, an authorize payload is refused on any line that is not a real dispatch, a delivery credential is refused on any line that is not handoff/settle, and a grant payload is refused on any line that is not cycle grant or advance --stop. Launch, unattended relay and close-out beyond the scoped delivery credential (the upstream engine's unlimited advance, dispatch without the authorize payload, dag rm/update/split/status/approve/revive/undepend, cycle start/add/pause/resume/rename/close/retry/rm, instruction/spark writes, config unset, config set --global, doctor --fix, init/register/migrate, clean-temp, merge-ledger, roster, issue) are refused here before the engine or any child process is touched: no session is opened outside the authorized single-node dispatch and the restricted waves of a whole-line grant bound to this entry, nothing is queued, nothing is forwarded, and an authorized dispatch or advance never silently degrades into a drill when DSH_CONDUCT_SPAWN_DRY_RUN is on.`,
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
