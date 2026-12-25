#!/usr/bin/env node
/**
 * Inspect an explicitly supplied packed release. Only --prepare writes an isolated
 * copy and a sample workspace. Desktop and chat steps are left to the user.
 */
import { resolveCodexCli } from './app-server.mjs'
import { realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSampleWorkspace } from '../../tests/helpers/sample.mjs'
import { guardIsolationPath, inspectRelease, prepareIsolation, teardownIsolation } from './isolation.mjs'

/**
 * Verification checklist shared with runbook.md. Slots per step: 发起者 (initiator
 * classification), who, presence (需用户在场?), sideEffect, gate.
 */
const STEPS = [
  { id: 'P1', title: 'node scripts/verify.mjs 发布件受管文件完整性', initiator: 'S 固定证据动作', who: '机跑', presence: '否', sideEffect: '无(只读)', gate: '开放' },
  { id: 'P2', title: '本入口干跑自检(默认模式)', initiator: 'S 固定证据动作', who: '机跑', presence: '否', sideEffect: '无(只读)', gate: '开放' },
  { id: 'P3', title: '核验并复制指定发布件到隔离 artifact 目录', initiator: 'S 固定证据动作', who: '机跑', presence: '否', sideEffect: '仅隔离目录', gate: '开放(--prepare 一体执行)' },
  { id: 'P4', title: '--prepare 隔离副本(CODEX_HOME/HOME/样本工作区)', initiator: 'S 固定证据动作', who: '机跑', presence: '否', sideEffect: '仅隔离目录(显式 opt-in)', gate: '开放(仅触文件系统)' },
  { id: 'P5', title: 'check-lab.mjs 安装实验副本并验证 MCP 和临时线程', initiator: 'S 固定证据动作', who: '机跑(CLI,不开聊)', presence: '否', sideEffect: '仅隔离 CODEX_HOME', gate: '显式执行，不启动模型轮次' },
  { id: 'D1', title: '用户确认插件已安装且启用(核对 SuperWorker Lab 及隔离配置)', initiator: 'A 用户手动', who: '用户', presence: '需用户在场', sideEffect: '桌面只读', gate: 'LOCKED·需用户在场' },
  { id: 'D2', title: '对照 A:用户在目标项目手动新建草稿，核对名称、项目和选型', initiator: 'A 用户手动', who: '用户', presence: '需用户在场', sideEffect: '桌面', gate: 'LOCKED·需用户在场' },
  { id: 'D3', title: '对照 B:插件在声明能力和人工确认后请求新草稿', initiator: 'B 插件请求', who: '插件发起+用户在场观察', presence: '需用户在场', sideEffect: '桌面', gate: 'LOCKED·需用户在场' },
  { id: 'D4', title: '对照 C:外部草稿链接，用户在场才打开并核对预填标记', initiator: 'C 外部请求', who: '外部请求+用户在场观察', presence: '需用户在场', sideEffect: '桌面', gate: 'LOCKED·需用户在场' },
  { id: 'D5', title: '侧栏可见确认:用户在目标项目侧栏看到该聊天并截图(只能由用户完成;接口可见≠侧栏可见)', initiator: 'A 用户手动', who: '用户', presence: '需用户在场', sideEffect: '桌面只读', gate: 'LOCKED·只能由用户完成' },
  { id: 'D6', title: '用户确认项目/模型/档位符合预期后放行测试轮次(短暂等待,不运行真实节点)', initiator: 'A 用户手动', who: '用户', presence: '需用户在场', sideEffect: '桌面', gate: 'LOCKED·只能由用户确认' },
  { id: 'D7', title: '运行中用户从该聊天手停(只能由用户完成)', initiator: 'A 用户手动', who: '用户', presence: '需用户在场', sideEffect: '桌面', gate: 'LOCKED·只能由用户完成' },
  { id: 'D8', title: '停止后核对:中断回执、同一线程、回到空闲、无遗留队列、无再次运行或自动推进(桌面+只读 CLI 双读)', initiator: 'S 固定证据动作', who: '机跑+用户核对', presence: '需用户在场', sideEffect: '桌面只读+CLI 只读', gate: 'LOCKED·需用户在场' },
  { id: 'C1', title: '--teardown 移除隔离副本', initiator: 'S 固定证据动作', who: '机跑', presence: '否', sideEffect: '仅隔离目录', gate: '开放' },
]

function parseArgs(argv) {
  const options = { isolationRoot: process.env.SW_ISOLATION_ROOT ?? null }
  const flags = new Map([
    ['--check-env', 'checkEnv'], ['--prepare', 'prepare'], ['--json', 'json'],
    ['--help', 'help'], ['-h', 'help'],
  ])
  const params = new Map([
    ['--packed', 'packed'], ['--isolation-root', 'isolationRoot'], ['--teardown', 'teardown'],
  ])
  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i]
    const equals = raw.indexOf('=')
    const flag = equals < 0 ? raw : raw.slice(0, equals)
    if (flags.has(flag) && equals < 0) {
      options[flags.get(flag)] = true
      continue
    }
    if (!params.has(flag)) throw new Error('unknown argument: ' + raw)
    const value = equals < 0 ? argv[++i] : raw.slice(equals + 1)
    if (!value?.trim() || (equals < 0 && value.startsWith('-'))) throw new Error(flag + ' needs a path')
    options[params.get(flag)] = value
  }
  if (options.isolationRoot !== null && !options.isolationRoot.trim()) {
    throw new Error('SW_ISOLATION_ROOT needs a path')
  }
  if (options.teardown && (options.prepare || options.packed || options.checkEnv)) {
    throw new Error('--teardown cannot be combined with --prepare, --packed or --check-env')
  }
  return options
}

function printSteps() {
  console.log('')
  console.log('== 验证步骤清单(发起者归类槽位)==')
  for (const step of STEPS) {
    console.log(`  ${step.id} · ${step.title}`)
    console.log(`      发起者=${step.initiator} | 执行者=${step.who} | 需用户在场=${step.presence} | 副作用=${step.sideEffect} | 门控=${step.gate}`)
  }
}

function showResult(result) {
  console.log('[desktop-session] ' + result.mode)
  if (result.release) {
    console.log('发布件来源 ' + result.release.source)
    console.log('发布件整树 SHA-256 ' + result.release.sha256)
    console.log('同步清单 SHA-256 ' + result.release.manifestSha256)
  }
  console.log('隔离父目录 ' + result.isolationBase)
  for (const [name, state] of Object.entries(result.gates)) console.log('  [gate] ' + name + ' ' + state)
  printSteps()
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.help) {
    console.log('usage: node experiments/desktop-session/desktop-session.mjs --packed <dir> [--isolation-root <dir>] [--check-env] [--prepare] [--json]')
    console.log('       node experiments/desktop-session/desktop-session.mjs --teardown <iso> [--json]')
    return
  }
  if (options.teardown) {
    const removed = teardownIsolation(options.teardown)
    console.log(options.json ? JSON.stringify({ ok: true, removed }) : '[teardown] removed ' + removed)
    return
  }

  let release, releaseError, isolationError, isolationBase
  try {
    if (!options.packed) throw new Error('supply the upstream packed release explicitly with --packed <dir>')
    release = inspectRelease(options.packed)
  } catch (error) {
    releaseError = error.message
  }
  try {
    isolationBase = options.isolationRoot ?? realpathSync.native(tmpdir())
    isolationBase = guardIsolationPath(isolationBase, { allowMissing: true, releaseSource: release?.source })
  } catch (error) {
    isolationError = error.message
  }
  const codexCli = options.checkEnv ? resolveCodexCli() : null
  const cliError = options.checkEnv && !codexCli?.version ? 'codex CLI version unavailable; set SW_CODEX_EXE' : null
  const failures = [releaseError, isolationError, cliError].filter(Boolean)
  const result = {
    mode: options.prepare ? 'prepare' : 'dry-run',
    ok: failures.length === 0,
    release: release ?? null,
    isolationBase: isolationBase ?? null,
    gates: {
      'release-artifact': releaseError ? 'FAIL ' + releaseError : 'OK',
      'manifest-integrity': release ? 'OK (' + release.manifestFiles + ' 受管文件)' : '未通过',
      'isolation-guard': isolationError ? 'FAIL ' + isolationError : 'OK',
      'codex-cli': cliError ? 'FAIL ' + cliError : codexCli ? 'OK ' + codexCli.version : '未探测',
      'desktop-steps': 'LOCKED · 需用户在场',
      'chat': 'FORBIDDEN · 本入口只准备文件',
    },
    steps: STEPS,
  }
  if (!options.prepare) {
    if (options.json) console.log(JSON.stringify(result, null, 2))
    else showResult(result)
    if (!result.ok) process.exitCode = 1
    return
  }
  if (!result.ok) throw new Error(failures.join(' | '))
  const plan = await prepareIsolation(isolationBase, release, createSampleWorkspace)
  if (options.json) {
    console.log(JSON.stringify(plan, null, 2))
    return
  }
  showResult(result)
  console.log('[prepare] 隔离副本 ' + plan.iso)
  console.log('[prepare] 发布件 ' + plan.packed)
  console.log('[prepare] 计划 ' + join(plan.iso, 'PLAN.json'))
}

try {
  await main()
} catch (error) {
  console.error('[desktop-session] ERROR: ' + (error instanceof Error ? error.message : String(error)))
  process.exitCode = 1
}
