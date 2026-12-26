import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { McpClient } from './helpers/mcp-client.mjs'
import { createSampleWorkspace, loadEngine, snapshotTree } from './helpers/sample.mjs'
import { REPO_ROOT, VENDOR_ROOT, findUpstream, upstreamCoreDir } from './helpers/upstream.mjs'
import {
  PLANNING_HELPER_WORD, PLANNING_WRITE_SUBVERBS, READ_ONLY_SUBVERBS, READ_ONLY_TOP,
  argvOf, dispatchRehearsalReading, dispatchVisibleFlagOf, evaluatePolicy, hostGitRunner, isHelpOnly, planningHelpNotice,
} from '../mcp/superworker-mcp.mjs'

const upstream = findUpstream()
const coreDir = upstreamCoreDir(upstream)
const pkg = JSON.parse(readFileSync(join(coreDir, 'package.json'), 'utf8'))

let base
let ws
let client
let dshEngine
let dshIo
let isoHome

function normalizedPaths(text) {
  return text
    .replaceAll('\\', '/')
    .replaceAll(VENDOR_ROOT.replaceAll('\\', '/'), '<CORE>')
    .replaceAll(coreDir.replaceAll('\\', '/'), '<CORE>')
}

before(async () => {
  base = mkdtempSync(join(tmpdir(), 'sw-mcp-test-'))
  isoHome = join(base, 'isolated home')
  ws = await createSampleWorkspace({
    root: join(base, 'workspace'),
    coreDir: VENDOR_ROOT,
    pluginsDir: join(VENDOR_ROOT, 'plugins'),
    homeDir: isoHome,
    claimed: true,
  })
  // Decoy ledgers in the isolated home and a sibling directory must never be picked up when cwd
  // is missing or has no .superworker.
  mkdirSync(join(isoHome, '.superworker'), { recursive: true })
  writeFileSync(join(isoHome, '.superworker', 'ideas.json'), JSON.stringify({ nodes: { 'home-decoy': { title: 'HOME-DECOY', status: 'todo', mode: 'auto', dependencies: [] } } }))
  mkdirSync(join(base, 'untouched sibling', '.superworker'), { recursive: true })
  writeFileSync(join(base, 'untouched sibling', '.superworker', 'ideas.json'), JSON.stringify({ nodes: { 'sibling-decoy': { title: 'SIBLING-DECOY', status: 'todo', mode: 'auto', dependencies: [] } } }))
  client = new McpClient({ env: { ...process.env, HOME: isoHome, USERPROFILE: isoHome } })
  await client.initialize()
  dshEngine = await loadEngine(coreDir)
  dshIo = {
    root: ws.root,
    pluginsDir: join(coreDir, 'plugins'),
    packageRoot: coreDir,
    drivingHost: 'codex',
    language: 'zh',
    homeDir: isoHome,
    git: hostGitRunner(),
    readInput: () => Promise.reject(new Error('no input stream in test')),
  }
})

after(async () => {
  if (client !== undefined) await client.close()
  if (base !== undefined) rmSync(base, { recursive: true, force: true })
})

test('the plugin server exposes exactly one planning superworker tool and answers help/version', async () => {
  const init = await client.initialize()
  assert.equal(init.result.serverInfo.name, 'codex-superworker')
  assert.equal(init.result.serverInfo.version, JSON.parse(readFileSync(join(REPO_ROOT, 'plugin.json'), 'utf8')).version)
  const tools = await client.listTools()
  assert.equal(tools.length, 1)
  assert.equal(tools[0].name, 'superworker')
  assert.deepEqual(Object.keys(tools[0].inputSchema.properties).sort(), ['args', 'authorize', 'cwd', 'delivery', 'docs', 'grant', 'help', 'word'])
  assert.deepEqual(tools[0].inputSchema.properties.delivery.required, ['token'])
  // The tool writes the plan now: it must not claim to be read-only.
  assert.equal(tools[0].annotations.readOnlyHint, false)
  assert.equal(tools[0].title, 'SuperWorker (planning)')
  assert.match(tools[0].description, /cycle create/)
  assert.match(tools[0].description, /node docs/)
  assert.match(tools[0].description, /Real dispatch opens only on an explicit user authorization/)
  assert.match(tools[0].description, /hold \(pin the selected task onto a line/)

  const notice = planningHelpNotice('zh')
  const noticePrefix = `${notice}\n\n`
  const bodyOf = (result, label) => {
    assert.equal(result.isError, false, label)
    assert.ok(result.text.startsWith(noticePrefix), `${label} must lead with the planning-entry notice`)
    return result.text.slice(noticePrefix.length)
  }
  // The tool's help surfaces must let a caller distinguish entry availability from upstream
  // reference text: the notice names the open read-back words, the planning writes and the
  // refused dispatch/close words, then preserves the upstream help body verbatim as reference.
  for (const token of [
    '`help:true`', '`version`', '`doctor`（不含 `--fix`）', '`plan`',
    '`dag list|info|context|search|open|validate|help`', '`cycle list|current|show|preflight`',
    '`config list|get|describe`', '`session show|list`', '`instruction list`', '`spark list`',
    '`hosts`', '`hosts --models <host>`', '`dispatch <cycle> --dry-run`', '`advance <cycle> --preview`',
    '建线 `cycle create`', '批量建点 `dag add`', '连边 `dag depend`', '`config set`', '`node docs`',
    '认领选中任务 `hold <node> --cycle <线名>`', '`cycle grant <cycle>`', '`advance <cycle>`', '`codex-planning-entry`',
    '不带 `authorize` 授权载荷的 `dispatch`', '`config unset`', '`config set --global`',
    '`dag update`', '`cycle start`', '`spark add`', '`doctor --fix`',
    '两步桌面交付', '`--visible`', '`delivery`', '`grant`', '一个聊天只能收尾它自己那个节点',
  ]) {
    assert.ok(notice.includes(token), `planning help notice names ${token}`)
  }
  assert.match(notice, /仅作只读参照/)
  assert.match(notice, /一律被拒绝|被拒绝/)
  assert.match(notice, /不开会话（用户明确授权的单节点派发、绑定本入口的整线授权下的受限推进除外）、不排队、不转发/)
  assert.match(notice, /一次授权只覆盖这一个节点/)
  assert.match(notice, /绝不自动重发、不轮询/)
  assert.match(notice, /列得出模型不代表已具备执行能力/)
  assert.match(notice, /未经用户的明确授权本入口不派发任何任务/)
  assert.match(notice, /不构成运行任务的授权/)
  assert.match(notice, /严格分开命名与校验/)
  assert.match(notice, /下一波永远是一次新的显式调用/)
  assert.match(planningHelpNotice('en'), /Codex planning-entry help/)
  assert.match(planningHelpNotice('en'), /never authorizes running tasks/)
  assert.match(planningHelpNotice('en'), /listing a model does not mean execution capability exists/)
  assert.match(planningHelpNotice('en'), /two-step desktop delivery/)
  assert.match(planningHelpNotice('en'), /--visible/)
  assert.match(planningHelpNotice('en'), /codex-planning-entry/)
  assert.match(planningHelpNotice('en'), /strictly separate in name and validation/)

  const index = await client.callTool({ help: true })
  assert.equal(index.isError, false)
  const dshIndex = await dshEngine.answer(['help'], dshIo)
  assert.equal(dshIndex.code, 0)
  assert.equal(bodyOf(index, 'index help'), dshIndex.stdout)
  assert.match(index.text, /superworker -- the agent pipeline's own words/)
  assert.match(index.text, /verbs:/)

  const dagHelp = await client.callTool({ word: 'dag', help: true })
  const dshDagHelp = await dshEngine.answer(['dag', '--help'], dshIo)
  assert.equal(dagHelp.isError, false)
  assert.equal(bodyOf(dagHelp, 'dag help'), dshDagHelp.stdout)
  assert.match(dagHelp.text, /usage: dag \[-h\]/)

  const callHelp = await client.callTool({ word: 'dag', args: ['add'], help: true })
  // `dag add` is an open planning write: its help answers the upstream usage page like every
  // open sub-verb's, with the notice leading.
  assert.equal(callHelp.isError, false)
  const dshAddHelp = await dshEngine.answer(['dag', 'add', '--help'], dshIo)
  assert.equal(dshAddHelp.code, 0, dshAddHelp.stderr)
  assert.equal(bodyOf(callHelp, 'dag add help'), dshAddHelp.stdout)
  assert.match(callHelp.text, /usage: dag add/)
  const listHelp = await client.callTool({ word: 'dag', args: ['list', '--help'], cwd: ws.root })
  const dshListHelp = await dshEngine.answer(['dag', 'list', '--help'], dshIo)
  assert.equal(dshListHelp.code, 0)
  assert.equal(bodyOf(listHelp, 'dag list --help'), dshListHelp.stdout)
  assert.match(listHelp.text, /usage: dag list \[-h\]/)

  const helpSubverb = await client.callTool({ word: 'dag', args: ['help'], cwd: ws.root })
  const dshHelpSubverb = await dshEngine.answer(['dag', 'help'], dshIo)
  assert.equal(dshHelpSubverb.code, 0, dshHelpSubverb.stderr)
  assert.equal(bodyOf(helpSubverb, 'dag help'), dshHelpSubverb.stdout)
  const instructionHelp = await client.callTool({ word: 'instruction', args: ['help'], cwd: ws.root })
  const dshInstructionHelp = await dshEngine.answer(['instruction', 'help'], dshIo)
  assert.equal(dshInstructionHelp.code, 0, dshInstructionHelp.stderr)
  assert.equal(bodyOf(instructionHelp, 'instruction help'), dshInstructionHelp.stdout)

  const dispatchHelp = await client.callTool({ word: 'dispatch', help: true })
  assert.equal(dispatchHelp.isError, true)
  assert.match(dispatchHelp.text, /`dispatch` would open real sessions/)
  assert.match(dispatchHelp.text, /only the no-side-effect rehearsal `dispatch <cycle> --dry-run` answers help/)
  assert.match(dispatchHelp.text, /a real dispatch needs the explicit `authorize` payload/)
  const updateHelp = await client.callTool({ word: 'dag', args: ['update'], help: true })
  assert.equal(updateHelp.isError, true)
  assert.match(updateHelp.text, /`dag update` is not an open query/)
  const nodeRmHelp = await client.callTool({ word: PLANNING_HELPER_WORD, args: ['rm'], help: true })
  assert.equal(nodeRmHelp.isError, true)
  assert.match(nodeRmHelp.text, /`node rm` is not an open planning write/)
  const nodeHelp = await client.callTool({ word: PLANNING_HELPER_WORD, args: ['docs'], help: true, cwd: ws.root })
  assert.equal(nodeHelp.isError, false)
  assert.ok(nodeHelp.text.startsWith(noticePrefix), 'node docs help leads with the entry notice')
  assert.match(nodeHelp.text, /usage: node docs/)
  assert.doesNotMatch(nodeHelp.text, /usage: dag/)

  // The open planning words answer their own help pages like every read-only word.
  const hostsHelp = await client.callTool({ word: 'hosts', help: true })
  const dshHostsHelp = await dshEngine.answer(['hosts', '--help'], dshIo)
  assert.equal(dshHostsHelp.code, 0, dshHostsHelp.stderr)
  assert.equal(bodyOf(hostsHelp, 'hosts help'), dshHostsHelp.stdout)
  assert.match(hostsHelp.text, /usage: hosts \[-h\]/)
  const preflightHelp = await client.callTool({ word: 'cycle', args: ['preflight', '--help'], cwd: ws.root })
  const dshPreflightHelp = await dshEngine.answer(['cycle', 'preflight', '--help'], dshIo)
  assert.equal(dshPreflightHelp.code, 0, dshPreflightHelp.stderr)
  assert.equal(bodyOf(preflightHelp, 'cycle preflight help'), dshPreflightHelp.stdout)
  const dispatchHelpPage = await client.callTool({ word: 'dispatch', args: ['demo', '--dry-run', '--help'], cwd: ws.root })
  const dshDispatchHelp = await dshEngine.answer(['dispatch', '--help'], dshIo)
  assert.equal(dshDispatchHelp.code, 0, dshDispatchHelp.stderr)
  assert.equal(bodyOf(dispatchHelpPage, 'dispatch help'), dshDispatchHelp.stdout)

  const empty = await client.callTool({})
  assert.equal(empty.isError, false)
  assert.equal(empty.text, index.text)

  // Version is cwd-free and points at this plugin's own vendored package root, never upstream.
  const version = await client.callTool({ word: 'version' })
  assert.equal(version.isError, false)
  const versionPath = version.text.trim().replaceAll('\\', '/')
  assert.ok(versionPath.startsWith(`superworker-core ${pkg.version} at `))
  assert.ok(versionPath.toLowerCase().includes(VENDOR_ROOT.replaceAll('\\', '/').toLowerCase()))
  const dshVersion = await dshEngine.answer(['version'], dshIo)
  assert.ok(dshVersion.stdout.trim().replaceAll('\\', '/').toLowerCase().includes(coreDir.replaceAll('\\', '/').toLowerCase()))
  assert.equal(versionPath.split(' at ')[0], dshVersion.stdout.trim().replaceAll('\\', '/').split(' at ')[0])
})

test('workspace queries match the DSH engine on the same read-only sample and write nothing', async () => {
  const beforeSnap = snapshotTree(ws.root)
  const cases = [
    { label: 'dag list', argv: ['dag', 'list'], args: { word: 'dag', args: ['list'], cwd: ws.root } },
    { label: 'dag search', argv: ['dag', 'search', 'Alpha'], args: { word: 'dag', args: ['search', 'Alpha'], cwd: ws.root } },
    { label: 'dag info', argv: ['dag', 'info', ws.alphaId], args: { word: 'dag', args: ['info', ws.alphaId], cwd: ws.root } },
    { label: 'dag context', argv: ['dag', 'context', ws.alphaId], args: { word: 'dag', args: ['context', ws.alphaId], cwd: ws.root } },
    { label: 'plan', argv: ['plan'], args: { word: 'plan', cwd: ws.root } },
    { label: 'cycle list', argv: ['cycle', 'list'], args: { word: 'cycle', args: ['list'], cwd: ws.root } },
    { label: 'cycle current', argv: ['cycle', 'current'], args: { word: 'cycle', args: ['current'], cwd: ws.root } },
    { label: 'config get max_agents', argv: ['config', 'get', 'max_agents'], args: { word: 'config', args: ['get', 'max_agents'], cwd: ws.root }, expect: /^3\s*$/ },
    { label: 'config get code', argv: ['config', 'get', 'code'], args: { word: 'config', args: ['get', 'code'], cwd: ws.root }, expect: /^on\s*$/ },
    { label: 'config get test_tier', argv: ['config', 'get', 'test_tier'], args: { word: 'config', args: ['get', 'test_tier'], cwd: ws.root }, expect: /^full\s*$/ },
    { label: 'session list', argv: ['session', 'list'], args: { word: 'session', args: ['list'], cwd: ws.root } },
    { label: 'instruction list', argv: ['instruction', 'list', '--project', ws.root], args: { word: 'instruction', args: ['list', '--project', ws.root], cwd: ws.root } },
    { label: 'spark list', argv: ['spark', 'list'], args: { word: 'spark', args: ['list'], cwd: ws.root } },
  ]
  for (const item of cases) {
    const mcp = await client.callTool(item.args)
    const dsh = await dshEngine.answer(item.argv, dshIo)
    assert.equal(mcp.isError, false, `${item.label}: ${mcp.text}`)
    assert.equal(dsh.code, 0, `${item.label}: ${dsh.stderr}`)
    assert.equal(mcp.text, dsh.stdout, `${item.label} should match DSH key result exactly`)
    if (item.expect !== undefined) assert.match(mcp.text, item.expect, item.label)
  }
  const dagList = await client.callTool({ word: 'dag', args: ['list'], cwd: ws.root })
  assert.match(dagList.text, /Alpha sample node/)
  assert.match(dagList.text, /Beta sample node/)
  assert.match(dagList.text, /in flight/)
  assert.doesNotMatch(dagList.text, /DECOY/)

  // Probe results and their canonical argv mapping agree.
  assert.deepEqual(argvOf({ word: 'dag', args: ['list'], cwd: ws.root }), ['dag', 'list'])
  assert.deepEqual(argvOf({ help: true }), ['help'])
  assert.deepEqual(argvOf({ word: 'dag', help: true }), ['dag', '--help'])

  const describeArgs = ['describe', 'code', 'test_tier', 'doc_sync', 'node_review_rounds', 'on_review_limit']
  const describeMcp = await client.callTool({ word: 'config', args: describeArgs, cwd: ws.root })
  const describeDsh = await dshEngine.answer(['config', ...describeArgs], dshIo)
  assert.equal(describeMcp.isError, false)
  assert.equal(describeDsh.code, 0, describeDsh.stderr)
  assert.equal(normalizedPaths(describeMcp.text), normalizedPaths(describeDsh.stdout))
  assert.match(describeMcp.text, /value: on \(from project \.superworker\/config\.json\)/)
  const guidesBlock = describeMcp.text.split('guides:')[1] ?? ''
  const guidePaths = guidesBlock.split('\n').map((line) => line.trim()).filter((line) => line.length > 0)
  assert.ok(guidePaths.length >= 2)
  for (const guidePath of guidePaths) {
    assert.equal(existsSync(guidePath), true, `guide path from config describe exists: ${guidePath}`)
    assert.ok(guidePath.replaceAll('\\', '/').toLowerCase().includes('/vendor/superworker-core/plugins/'))
  }

  const doctor = await client.callTool({ word: 'doctor', cwd: ws.root })
  assert.equal(doctor.isError, false, doctor.text)
  assert.match(normalizedPaths(doctor.text), new RegExp(`project root: ${ws.root.replaceAll('\\', '/').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`))
  assert.match(doctor.text, /✓ plugins/)
  const dshDoctor = await dshEngine.answer(['doctor'], dshIo)
  assert.equal(dshDoctor.code, 0, dshDoctor.stderr)
  assert.equal(normalizedPaths(doctor.text), normalizedPaths(dshDoctor.stdout))

  assert.deepEqual(snapshotTree(ws.root), beforeSnap, 'read-only queries must leave the workspace byte-identical')
})

test('missing workspace and bad parameters give explicit errors without falling back to home or another repo', async () => {
  const beforeSnap = snapshotTree(ws.root)
  const missing = await client.callTool({ word: 'dag', args: ['list'] })
  assert.equal(missing.isError, true)
  assert.match(missing.text, /cwd is required/)
  assert.match(missing.text, /no fallback/)
  assert.doesNotMatch(missing.text, /HOME-DECOY/)

  const relative = await client.callTool({ word: 'dag', args: ['list'], cwd: 'relative/path' })
  assert.equal(relative.isError, true)
  assert.match(relative.text, /must be an absolute path/)

  const ghost = await client.callTool({ word: 'dag', args: ['list'], cwd: join(base, 'no such place') })
  assert.equal(ghost.isError, true)
  assert.match(ghost.text, /does not exist or cannot be read/)

  const fileAsCwd = join(base, 'plain-file.txt')
  writeFileSync(fileAsCwd, 'not a directory')
  const notDir = await client.callTool({ word: 'dag', args: ['list'], cwd: fileAsCwd })
  assert.equal(notDir.isError, true)
  assert.match(notDir.text, /is not a directory/)

  for (const nonWorkspace of [base, join(base, 'untouched sibling')]) {
    const result = await client.callTool({ word: 'dag', args: ['list'], cwd: nonWorkspace })
    if (nonWorkspace.endsWith('untouched sibling')) {
      // This sibling has its own .superworker, so it is a valid workspace of its own and may only
      // ever show its own node, never the real sample.
      assert.equal(result.isError, false)
      assert.match(result.text, /SIBLING-DECOY/)
      assert.doesNotMatch(result.text, /Alpha sample node/)
      continue
    }
    assert.equal(result.isError, true, `${nonWorkspace} is not a workspace`)
    assert.match(result.text, /Not a SuperWorker workspace/)
    assert.doesNotMatch(result.text, /HOME-DECOY|SIBLING-DECOY|Alpha sample node/)
  }

  const badType = await client.callTool({ word: 'dag', args: [123], cwd: ws.root })
  assert.equal(badType.isError, true)
  assert.match(badType.text, /args must be an array of strings/)

  const badHelp = await client.callTool({ word: 'dag', help: 'yes', cwd: ws.root })
  assert.equal(badHelp.isError, true)
  assert.match(badHelp.text, /help must be true or false/)

  const badField = await client.callTool({ word: 'dag', project: ws.root, cwd: ws.root })
  assert.equal(badField.isError, true)
  assert.match(badField.text, /unknown superworker argument "project"/)

  const argsNoWord = await client.callTool({ args: ['list'], cwd: ws.root })
  assert.equal(argsNoWord.isError, true)
  assert.match(argsNoWord.text, /args were given without word/)

  const helpBadCwd = await client.callTool({ help: true, cwd: 'relative/help' })
  assert.equal(helpBadCwd.isError, true)
  assert.match(helpBadCwd.text, /cwd must be an absolute path/)

  const override = await client.callTool({ word: 'dag', args: ['list', '--project', upstream], cwd: ws.root })
  assert.equal(override.isError, true)
  assert.match(override.text, /--project may only repeat the workspace root/)
  const overrideInline = await client.callTool({ word: 'dag', args: ['list', `--project=${upstream}`], cwd: ws.root })
  assert.equal(overrideInline.isError, true)
  assert.match(overrideInline.text, /--project may only repeat the workspace root/)

  const unknownWord = await client.callTool({ word: 'frobnicate', cwd: ws.root })
  assert.equal(unknownWord.isError, true)
  assert.match(unknownWord.text, /unknown or unavailable word `frobnicate`/)

  const missingNode = await client.callTool({ word: 'dag', args: ['info', 'nope'], cwd: ws.root })
  assert.equal(missingNode.isError, true)
  assert.match(missingNode.text, /node nope not found/)
  assert.match(missingNode.text, /exit code 1/)

  const unknownTool = await client.callTool({}, 'not_superworker')
  assert.equal(unknownTool.isError, true)
  assert.match(unknownTool.text, /Unknown tool/)
  assert.match(unknownTool.text, /single `superworker` tool/)

  assert.deepEqual(snapshotTree(ws.root), beforeSnap, 'error paths must not write to the sample')
})

test('policy is decided by word/sub-verb before any help flag and never by raw tokens', () => {
  // Allowed surface: every declared word/sub-verb plus its help form.
  for (const word of READ_ONLY_TOP) {
    assert.equal(evaluatePolicy([word]).allowed, true, word)
    assert.equal(evaluatePolicy([word, '--help']).allowed, true, `${word} --help`)
  }
  for (const [word, subverbs] of Object.entries(READ_ONLY_SUBVERBS)) {
    for (const sub of subverbs) {
      assert.equal(evaluatePolicy([word, sub]).allowed, true, `${word} ${sub}`)
      assert.equal(evaluatePolicy([word, sub, '--help']).allowed, true, `${word} ${sub} --help`)
    }
    assert.equal(evaluatePolicy([word, '--help']).allowed, true, `${word} --help`)
  }
  // The planning-write tier: line/node/edge creation and in-workspace selection writes.
  for (const [word, subverbs] of Object.entries(PLANNING_WRITE_SUBVERBS)) {
    for (const sub of subverbs) {
      const policy = evaluatePolicy([word, sub, 'x'])
      assert.equal(policy.allowed, true, `${word} ${sub}`)
      assert.equal(policy.scope, 'workspace-write', `${word} ${sub} scope`)
      assert.equal(evaluatePolicy([word, sub, '--help']).allowed, true, `${word} ${sub} --help`)
    }
  }
  // The plugin helper word exposes only `node docs`.
  assert.deepEqual(evaluatePolicy(['node', 'docs']).scope, 'workspace-write')
  assert.equal(evaluatePolicy(['node']).allowed, true)
  assert.equal(evaluatePolicy(['node', '--help']).allowed, true)
  assert.equal(evaluatePolicy(['node', 'rm', 'x']).allowed, false)
  // `config set --global` writes the user home: refused in every spelling before `--`.
  for (const argv of [
    ['config', 'set', 'parallel', '2', '--global'],
    ['config', 'set', 'parallel', '2', '--global=1'],
    ['config', 'set', 'model', 'm', '--host', 'dsh', '--global'],
    ['config', 'set', '--global', 'parallel', '2'],
    ['config', 'set', 'parallel', '2', '--cycle', 'demo', '--global'],
  ]) {
    const policy = evaluatePolicy(argv)
    assert.equal(policy.allowed, false, `refused: ${argv.join(' ')}`)
    assert.match(policy.reason, /--global.*user home|user home/)
  }
  // A `--global` parked after the terminator is a positional, not a layer choice: the engine's
  // own usage error handles it, so the line stays an allowed (failing) config set.
  assert.equal(evaluatePolicy(['config', 'set', 'parallel', '2', '--', '--global']).allowed, true)
  assert.equal(evaluatePolicy(['doctor', '--fix']).allowed, false)
  assert.equal(evaluatePolicy(['doctor', '--fix', '--help']).allowed, false)
  // The rehearsal surface: discovery, preflight and the dry-run rehearsal are allowed;
  // a real dispatch (or any misspelling of the rehearsal flag) is not.
  for (const argv of [
    ['hosts'], ['hosts', '--json'], ['hosts', '--models', 'dsh'], ['hosts', '--help'],
    ['cycle', 'preflight'], ['cycle', 'preflight', 'demo'], ['cycle', 'preflight', '--json'],
    ['dispatch', 'demo', '--dry-run'], ['dispatch', 'demo', '--dry-run', '--json'],
    ['dispatch', 'demo', '--dry-run', '--model', 'provider/x'], ['dispatch', 'demo', '--model', 'provider/x', '--dry-run'],
    ['dispatch', 'demo', '--model=provider/x', '--dry-run'], ['dispatch', 'demo', '--dry-run', '--', 'positional'],
    ['dispatch', '--dry-run', '--model', '--dry-run'],
  ]) {
    assert.equal(evaluatePolicy(argv).allowed, true, `allowed: ${argv.join(' ')}`)
  }
  // A real dispatch line stays policy-allowed as a word, but it is gated one step down: the tool
  // answers it only with the `authorize` payload naming one held node (refusal.test.mjs locks the
  // tool-level refusal). This bucket includes the flag misspellings (`--dryrun`,
  // `--dry-run=true`): they wear a broken rehearsal flag, so the parsed line is a real dispatch —
  // still fail-closed without the payload. The pseudo-rehearsals (a marker swallowed as an option
  // value or parked after `--`) are refused by name, and a help flag on a real dispatch line
  // refuses too: help never authorizes.
  for (const argv of [
    ['dispatch'], ['dispatch', 'demo'], ['dispatch', 'demo', '--json'], ['dispatch', 'demo', '--model', 'provider/x'],
    ['dispatch', 'demo', '--dryrun'], ['dispatch', 'demo', '--dry-run=true'], ['dispatch', 'demo', '--dry-run=x'],
  ]) {
    const policy = evaluatePolicy(argv)
    assert.equal(policy.allowed, true, `policy-allowed, authorize-gated: ${argv.join(' ')}`)
    assert.equal(policy.scope, 'dispatch', `dispatch scope: ${argv.join(' ')}`)
  }
  for (const argv of [
    ['dispatch', 'demo', '--help'],
    ['dispatch', 'demo', '--model', '--help'],
    ['dispatch', '--help'],
    ['dispatch', 'demo', '--model', '--dry-run'], ['dispatch', 'demo', '--project', '--dry-run'],
    ['dispatch', 'demo', '--', '--dry-run'],
    ['advance', '--dry-run'],
  ]) {
    const policy = evaluatePolicy(argv)
    assert.equal(policy.allowed, false, `refused: ${argv.join(' ')}`)
    assert.equal(policy.scope, 'refused', `refused scope: ${argv.join(' ')}`)
  }
  // The pseudo-rehearsals are refused by their own names: a marker swallowed as an option value
  // (the option before it is missing its value) and a marker parked after the `--` terminator are
  // each named as such, so the caller cannot mistake the refusal for a misspelling.
  assert.match(evaluatePolicy(['dispatch', 'demo', '--model', '--dry-run']).reason, /swallowed as an option's value/)
  assert.match(evaluatePolicy(['dispatch', 'demo', '--project', '--dry-run']).reason, /swallowed as an option's value/)
  assert.match(evaluatePolicy(['dispatch', 'demo', '--', '--dry-run']).reason, /after the options terminator/)
  assert.equal(dispatchRehearsalReading(['dispatch', 'demo', '--dry-run']), 'rehearsal', 'the bare flag before any terminator is the rehearsal')
  assert.equal(dispatchRehearsalReading(['dispatch', 'demo', '--model', 'm', '--dry-run']), 'rehearsal')
  assert.equal(dispatchRehearsalReading(['dispatch', 'demo', '--model=m', '--dry-run']), 'rehearsal')
  assert.equal(dispatchRehearsalReading(['dispatch', 'demo', '--model', '--json', '--dry-run']), 'rehearsal', 'the engine consumes a flag-looking value; a later bare marker is still the rehearsal')
  assert.equal(dispatchRehearsalReading(['dispatch', 'demo', '--model', '--dry-run']), 'pseudo-value')
  assert.equal(dispatchRehearsalReading(['dispatch', 'demo', '--project', '--dry-run']), 'pseudo-value')
  assert.equal(dispatchRehearsalReading(['dispatch', 'demo', '--', '--dry-run']), 'pseudo-terminator')
  assert.equal(dispatchRehearsalReading(['dispatch', 'demo', '--dry-run=true']), 'absent')
  assert.equal(dispatchRehearsalReading(['dispatch', 'demo', '--dryrun']), 'absent')
  // The desktop send's bare `--visible` flag: judged by the parsed line like the rehearsal —
  // swallowed as a value or parked after the terminator it is not the flag; an inline value is
  // not the bare flag either.
  assert.equal(dispatchVisibleFlagOf(['dispatch', 'demo', '--visible']), true)
  assert.equal(dispatchVisibleFlagOf(['dispatch', 'demo', '--model', 'provider/x', '--visible']), true)
  assert.equal(dispatchVisibleFlagOf(['dispatch', 'demo', '--visible', '--json']), true)
  assert.equal(dispatchVisibleFlagOf(['dispatch', 'demo']), false)
  assert.equal(dispatchVisibleFlagOf(['dispatch', 'demo', '--visible=true']), false, 'an inline value is not the bare flag')
  assert.equal(dispatchVisibleFlagOf(['dispatch', 'demo', '--model', '--visible']), false, 'swallowed as the model value')
  assert.equal(dispatchVisibleFlagOf(['dispatch', 'demo', '--', '--visible']), false, 'parked after the terminator')
  assert.equal(dispatchVisibleFlagOf(['dispatch', 'demo', '--dry-run']), false)

  const sideEffectWords = [
    'init', 'register', 'migrate', 'clean-temp',
    'merge-ledger', 'roster', 'issue', 'frobnicate',
  ]
  for (const word of sideEffectWords) {
    for (const argv of [[word], [word, '--help'], [word, '-h'], [word, '--title', '--help']]) {
      assert.equal(evaluatePolicy(argv).allowed, false, `refused: ${argv.join(' ')}`)
    }
    assert.equal(isHelpOnly({ word, help: true }, [word, '--help']), false, `${word} help is not authorization`)
  }
  // `advance` left the refused set too: the word now spells the restricted whole-line faces of the
  // cycle-advance module — `--preview` is the read-only scope, a bare advance runs one wave, and
  // `--stop` revokes. Help on the word or the preview face answers the plugin-authored page; a
  // help flag on a run/stop line refuses (help never runs or stops an advance).
  for (const [argv, expected] of [
    [['advance'], 'help'],
    [['advance', '--help'], 'help'],
    [['advance', 'demo', '--preview'], 'advance-preview'],
    [['advance', '--cycle', 'demo', '--preview'], 'advance-preview'],
    [['advance', 'demo', '--preview', '--help'], 'advance-preview'],
    [['advance', 'demo'], 'advance-run'],
    [['advance', '--cycle', 'demo'], 'advance-run'],
    [['advance', 'demo', '--stop'], 'advance-stop'],
    [['advance', 'demo', '--json'], 'advance-run'],
  ]) {
    const policy = evaluatePolicy(argv)
    assert.equal(policy.allowed, true, `advance face allowed: ${argv.join(' ')}`)
    assert.equal(policy.scope, expected, `advance face scope: ${argv.join(' ')}`)
  }
  for (const argv of [
    ['advance', 'demo', '--help'],
    ['advance', 'demo', '--stop', '--help'],
    ['advance', '--cycle', 'demo', '--model', 'x'],
    ['advance', 'demo', '--preview', '--stop'],
    ['advance', 'a', 'b'],
    ['advance', '--dry-run'],
    ['advance', 'demo', '--', '--preview'],
    ['advance', '--cycle'],
  ]) {
    const policy = evaluatePolicy(argv)
    assert.equal(policy.allowed, false, `advance refused: ${argv.join(' ')}`)
    assert.equal(policy.scope, 'refused', `advance refused scope: ${argv.join(' ')}`)
  }
  // A value flag consumes the next token even when it spells a flag: `advance --cycle --preview`
  // names the cycle "--preview" under the engine's own grammar — allowed as a run face here, then
  // refused one step down as an unusable cycle id (nothing to read, nothing to write).
  assert.equal(evaluatePolicy(['advance', '--cycle', '--preview']).scope, 'advance-run')
  assert.equal(isHelpOnly({ word: 'advance', help: true }, ['advance', '--help']), true, 'advance help is a presentation request on the restricted word')
  assert.equal(isHelpOnly({ word: 'advance', args: ['demo'], help: true }, ['advance', 'demo', '--help']), false, 'a help flag on a run line never runs an advance')
  // `cycle grant` is the whole-line authorization word, strictly separate from the single-node
  // `authorize` payload: the grant face carries its own scope and its help answers the plugin page.
  assert.equal(evaluatePolicy(['cycle', 'grant', 'demo']).scope, 'grant')
  assert.equal(evaluatePolicy(['cycle', 'grant', 'demo', '--json']).scope, 'grant')
  assert.equal(evaluatePolicy(['cycle', 'grant']).allowed, false, 'cycle grant names the cycle')
  assert.equal(evaluatePolicy(['cycle', 'grant', '--help']).scope, 'help')
  assert.equal(evaluatePolicy(['cycle', 'grant', 'demo', '--help']).scope, 'help')
  assert.equal(evaluatePolicy(['cycle', 'grant', 'demo', '--start']).allowed, false)
  assert.equal(evaluatePolicy(['cycle', 'grant', 'a', 'b']).allowed, false)
  assert.equal(evaluatePolicy(['cycle', '--help', 'grant']).allowed, false, 'a help token cannot hide the sub-verb')
  // `handoff`/`settle` left the refused set as delivery-scoped close-out words: allowed as words,
  // gated one step down by the delivery credential (refusal.test.mjs locks the tool-level
  // refusal without one). Their help requests answer the passive page like every open word.
  for (const word of ['handoff', 'settle']) {
    for (const argv of [[word], [word, 'x'], [word, 'x', '--dry-run'], [word, '--json']]) {
      const policy = evaluatePolicy(argv)
      assert.equal(policy.allowed, true, `delivery word allowed: ${argv.join(' ')}`)
      assert.equal(policy.scope, 'delivery', `delivery scope: ${argv.join(' ')}`)
    }
    assert.equal(isHelpOnly({ word, help: true }, [word, '--help']), true, `${word} help is a presentation request on a delivery-scoped word`)
  }
  // `hold` left the refused set: the claim write that pins the selected task is an open planning
  // write now (workspace-write scope, help answering its page like every open word).
  for (const argv of [['hold'], ['hold', 'x'], ['hold', 'x', '--cycle', 'demo']]) {
    const policy = evaluatePolicy(argv)
    assert.equal(policy.allowed, true, `hold allowed: ${argv.join(' ')}`)
    assert.equal(policy.scope, 'workspace-write', `hold scope: ${argv.join(' ')}`)
  }
  assert.equal(evaluatePolicy(['hold', '--help']).allowed, true)
  assert.equal(isHelpOnly({ word: 'hold', help: true }, ['hold', '--help']), true, 'hold help is a presentation request on an open word')

  // Every write sub-verb that stayed closed: claims, launch, graph surgery, relay and plugin
  // writes. `dag add`/`dag depend`, `cycle create` and `config set` are open now (asserted above).
  const sideEffectSubverbs = {
    dag: ['split', 'rm', 'update', 'undepend', 'status', 'approve', 'revive'],
    cycle: ['start', 'add', 'pause', 'resume', 'rename', 'close', 'retry', 'rm'],
    config: ['unset'],
    session: ['delete', 'prune'],
    instruction: ['add', 'resolve', 'rm', 'revive'],
    spark: ['add', 'promote', 'done', 'drop'],
  }
  for (const [word, subverbs] of Object.entries(sideEffectSubverbs)) {
    for (const sub of subverbs) {
      for (const argv of [[word, sub], [word, sub, '--help'], [word, sub, '--title', '--help'], [word, sub, '-h']]) {
        assert.equal(evaluatePolicy(argv).allowed, false, `refused: ${argv.join(' ')}`)
      }
      assert.equal(
        isHelpOnly({ word, args: [sub, '--title'], help: true }, [word, sub, '--title', '--help']),
        false,
        `${word} ${sub} help is not authorization`,
      )
    }
  }
  // A help token before a write sub-verb or in an option-value position cannot hide the sub-verb.
  assert.equal(evaluatePolicy(['dag', '--help', 'update']).allowed, false)
  assert.equal(evaluatePolicy(['dag', 'update', 'x', '--title', '--help']).allowed, false)
  assert.equal(evaluatePolicy(['advance', '--cycle', 'demo', '--model', '--help']).allowed, false)
  assert.equal(evaluatePolicy(['instruction', 'add', 'x', '--help']).allowed, false)
  assert.equal(isHelpOnly({ word: 'dag', help: true }, ['dag', '--help']), true)
  assert.equal(isHelpOnly({ word: 'dispatch', help: true }, ['dispatch', '--help']), false)
})

test('Object.prototype property names are unknown words refused at the entry in every shape and leave the sample unchanged', async () => {
  const beforeSnap = snapshotTree(ws.root)
  const protoNames = Object.getOwnPropertyNames(Object.prototype)
  for (const required of ['constructor', '__proto__', 'toString', 'hasOwnProperty', 'valueOf', 'isPrototypeOf']) {
    assert.ok(protoNames.includes(required), `the prototype-name matrix covers ${required}`)
  }
  // `prototype` itself is a plain unknown word (not inherited from Object.prototype); keep it as
  // the control next to the inherited names.
  for (const word of [...protoNames, 'prototype']) {
    for (const argv of [
      [word], [word, '--help'], [word, '-h'], [word, 'list'], [word, 'help'], [word, '--help', 'add'],
    ]) {
      const policy = evaluatePolicy(argv)
      assert.equal(policy.allowed, false, `policy refuses prototype-name word: ${argv.join(' ')}`)
      assert.equal(policy.scope, 'refused', `policy scope for: ${argv.join(' ')}`)
      assert.match(policy.reason, /unknown or unavailable word/, `policy reason for: ${argv.join(' ')}`)
    }
    assert.equal(isHelpOnly({ word, help: true }, [word, '--help']), false, `${word} help is not authorization`)
    for (const [shape, args] of [
      ['bare word', { word }],
      ['help:true', { word, help: true }],
      ['trailing --help', { word, args: ['--help'] }],
      ['trailing -h', { word, args: ['-h'] }],
      ['leading --help then sub-verb', { word, args: ['--help', 'add'] }],
      ['with sub-verb', { word, args: ['list'] }],
      ['with cwd and sub-verb', { word, args: ['list'], cwd: ws.root }],
      ['help sub-verb with cwd', { word, args: ['help'], cwd: ws.root }],
      ['help:true with value-option tail', { word, args: ['list', '--title'], help: true, cwd: ws.root }],
    ]) {
      const result = await client.callTool(args)
      assert.equal(result.isError, true, `${word} / ${shape} must be refused: ${result.text}`)
      assert.match(
        result.text,
        /^Refused by the Codex SuperWorker planning entry: unknown or unavailable word/,
        `${word} / ${shape} must be refused by the entry's own policy`,
      )
      assert.ok(result.text.includes(`unknown or unavailable word \`${word}\``), `${word} / ${shape} names the refused word`)
      assert.match(result.text, /Nothing was changed, no session was opened, nothing was queued or forwarded to another host\./, `${word} / ${shape} refusal statement`)
      assert.doesNotMatch(result.text, /is not wired|is not a function|usage:|options:|show this help/, `${word} / ${shape} must not leak an engine error or usage page`)
    }
  }
  assert.deepEqual(snapshotTree(ws.root), beforeSnap, 'prototype-name refusals must leave the sample workspace byte-identical')
})
