/**
 * Shared fixtures for the installer test tiers: isolated temp user-homes, sample original
 * entries (the standard entry shapes the launcher itself validates), the recorded codex CLI
 * double and small path helpers. Each test file registers its temp roots in `kept` and cleans
 * them in its own `after` hook.
 */
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { MARKETPLACE, PLUGIN_ID } from '../../../install/install.mjs'

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
export const INSTALL_CLI = join(REPO_ROOT, 'install', 'install.mjs')

export const sha256File = (path) => createHash('sha256').update(readFileSync(path)).digest('hex')

const kept = []
export { kept }

export function makeIso(label) {
  const base = mkdtempSync(join(tmpdir(), `sw-inst-${label.slice(0, 6)}-`))
  kept.push(base)
  const iso = {
    base,
    home: join(base, 'home'),
    dataHome: join(base, 'data'),
    appData: join(base, 'appdata'),
    applications: join(base, 'data', 'applications'),
    desktop: join(base, 'home', 'Desktop'),
    codexHome: join(base, 'home', '.codex'),
    root: join(base, 'root'),
  }
  for (const dir of [iso.home, iso.codexHome, iso.appData]) mkdirSync(dir, { recursive: true })
  return iso
}

export function cleanupKept() {
  for (const dir of kept.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 150 })
}

/** A sample original Linux entry: the standard .desktop shape the launcher itself parses. */
export function writeSampleLinuxEntry(iso) {
  mkdirSync(iso.applications, { recursive: true })
  const original = join(iso.base, 'original', 'Codex.desktop')
  mkdirSync(dirname(original), { recursive: true })
  writeFileSync(original, '[Desktop Entry]\nType=Application\nName=Codex\nExec=/usr/local/bin/codex-desktop\nPath=/opt/codex\n', 'utf8')
  return original
}

/** A sample original macOS bundle: the .app shape the launcher itself validates. */
export function writeSampleDarwinBundle(iso) {
  const bundle = join(iso.base, 'original', 'Codex.app')
  mkdirSync(join(bundle, 'Contents', 'MacOS'), { recursive: true })
  writeFileSync(join(bundle, 'Contents', 'MacOS', 'Codex'), '#!/bin/sh\nexit 0\n', 'utf8')
  writeFileSync(join(bundle, 'Contents', 'Info.plist'), '<plist version="1.0"><dict/></plist>\n', 'utf8')
  return bundle
}

/**
 * The codex CLI seam, recorded: marketplace add is idempotent, plugin add/list/remove behave
 * like the real CLI's JSON surface (marketplaceName/pluginId/installed[]), and CODEX_HOME is
 * captured so tests can assert the registration went to the isolated home.
 */
export function makeFakeCodex({ failAddsOf = 0, marketPreAdded = false } = {}) {
  const calls = []
  const state = { marketAdded: marketPreAdded, marketRemoved: false, installed: {} }
  let addCalls = 0
  const runner = ({ exe, args, env }) => {
    if (args[0] === '--version') return { status: 0, stdout: 'codex-cli 9.9.9-fake', stderr: '' }
    calls.push({ exe, args: [...args], codexHome: env?.CODEX_HOME })
    const [head, sub, ...rest] = args
    if (head === 'plugin' && sub === 'marketplace' && rest[0] === 'add') {
      const payload = { marketplaceName: MARKETPLACE, alreadyAdded: state.marketAdded }
      state.marketAdded = true
      return { status: 0, stdout: JSON.stringify(payload), stderr: '' }
    }
    if (head === 'plugin' && sub === 'add') {
      addCalls += 1
      if (addCalls <= failAddsOf) return { status: 1, stdout: '', stderr: 'simulated plugin add failure' }
      const id = rest[0]
      state.installed[id] = { pluginId: id, installed: true, enabled: true, version: '9.9.9-fake' }
      return { status: 0, stdout: JSON.stringify({ pluginId: id, version: '9.9.9-fake', installedPath: join('fake-cache', 'codex-superworker') }), stderr: '' }
    }
    if (head === 'plugin' && sub === 'marketplace' && rest[0] === 'remove') {
      state.marketRemoved = true
      return { status: 0, stdout: JSON.stringify({ removed: true }), stderr: '' }
    }
    if (head === 'plugin' && sub === 'list') {
      return { status: 0, stdout: JSON.stringify({ installed: Object.values(state.installed) }), stderr: '' }
    }
    if (head === 'plugin' && sub === 'remove') {
      const id = rest[0]
      const had = state.installed[id] !== undefined
      delete state.installed[id]
      return { status: had ? 0 : 1, stdout: JSON.stringify({ removed: had }), stderr: had ? '' : 'not installed' }
    }
    return { status: 1, stdout: '', stderr: `fake codex: unhandled call ${args.join(' ')}` }
  }
  return { runner, calls, state }
}

/** Pack the checkout into a standalone artifact and return its verification identity. */
export function packArtifact() {
  const artifact = mkdtempSync(join(tmpdir(), 'sw-inst-artifact-'))
  kept.push(artifact)
  const packed = spawnSync(process.execPath, [join(REPO_ROOT, 'scripts', 'pack.mjs'), '--out', artifact, '--json'], { encoding: 'utf8', windowsHide: true, timeout: 60000 })
  if (packed.status !== 0) throw new Error(`pack failed: ${packed.stderr || packed.stdout}`)
  return { artifact, ...JSON.parse(packed.stdout) }
}
