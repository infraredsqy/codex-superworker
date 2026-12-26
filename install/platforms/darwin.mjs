/**
 * macOS install platform adapter (sample-shape delivery — path and entry shapes are unit-tested
 * with env-driven user homes; no native macOS desktop has been field-accepted, which the
 * design's platform table marks pending, and `open -a` style detached launches stay refused by
 * the launcher itself).
 *
 * The created entry is one minimal user-level application bundle at `~/Applications/SuperWorker
 * Desktop.app` whose executable script runs the packed launcher. Classification: ~/Applications
 * is the start-menu equivalent; the Dock has no scannable file shape (reported as none);
 * Desktop bundles are user-created. Only manifest-recorded entries that still match this
 * install's content are ever removed.
 */
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join, resolve } from 'node:path'

export const id = 'darwin'

const BUNDLE_NAME = 'SuperWorker Desktop.app'
const SCRIPT_REL = ['Contents', 'MacOS', 'launch']

export function defaultProductRoot(env = process.env) {
  const home = env.HOME
  if (typeof home !== 'string' || home.trim() === '') throw new Error('could not resolve the default product root (no HOME); pass --root')
  return join(home, 'Library', 'Application Support', 'SuperWorker')
}

export function applicationsDir(env = process.env) {
  return join(env.HOME ?? '', 'Applications')
}

export function desktopDir(env = process.env) {
  return join(env.HOME ?? '', 'Desktop')
}

export function planEntryPath(env = process.env, root) {
  return { kind: 'app-bundle', path: join(applicationsDir(env), BUNDLE_NAME) }
}

function scriptContent({ nodeExe, launcherPath, configPath, stateDir }) {
  return [
    '#!/bin/sh',
    '# Created by the SuperWorker installer: runs this install\'s packed shared desktop launcher.',
    '# Removed together with the install by uninstall.',
    `exec "${nodeExe}" "${launcherPath}" --config "${configPath}" --state-root "${stateDir}"`,
    '',
  ].join('\n')
}

function plistContent() {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>CFBundleName</key><string>SuperWorker Desktop</string>',
    '  <key>CFBundleDisplayName</key><string>SuperWorker Desktop</string>',
    '  <key>CFBundleExecutable</key><string>launch</string>',
    '  <key>CFBundleIdentifier</key><string>org.superworker.desktop</string>',
    '  <key>CFBundlePackageType</key><string>APPL</string>',
    '</dict>',
    '',
  ].join('\n')
}

function hashContent(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

export async function createEntry({ env = process.env, root, appDir, configPath, stateDir, nodeExe, shell, log = () => {} }) {
  const plan = planEntryPath(env, root)
  mkdirSync(join(root, 'bin'), { recursive: true })
  mkdirSync(join(root, 'state'), { recursive: true })
  mkdirSync(join(plan.path, 'Contents', 'MacOS'), { recursive: true })
  const scriptPath = join(plan.path, ...SCRIPT_REL)
  const script = scriptContent({ nodeExe, launcherPath: join(appDir, 'launcher', 'desktop-launcher.mjs'), configPath, stateDir })
  writeFileSync(scriptPath, script, 'utf8')
  writeFileSync(join(plan.path, 'Contents', 'Info.plist'), plistContent(), 'utf8')
  try { chmodSync(scriptPath, 0o755) } catch { /* filesystem without mode bits */ }
  log(`[install] entry created: ${plan.path} (app-bundle)`)
  return {
    kind: 'app-bundle',
    path: plan.path,
    scriptRel: SCRIPT_REL.join('/'),
    scriptSha256: hashContent(script),
  }
}

export function readEntryRecord(record, { env = process.env, shell } = {}) {
  const scriptPath = join(record.path, ...record.scriptRel.split('/'))
  if (!existsSync(scriptPath)) return { exists: false, matches: false, current: null }
  let text
  try {
    text = readFileSync(scriptPath, 'utf8')
  } catch {
    return { exists: true, matches: false, current: null }
  }
  return { exists: true, matches: hashContent(text) === record.scriptSha256, current: { scriptSha256: hashContent(text) } }
}

export function removeEntryRecord(record, { env = process.env, shell } = {}) {
  if (!existsSync(record.path)) return { removed: false, reason: 'already absent' }
  rmSync(record.path, { recursive: true, force: true })
  return { removed: true }
}

export function scanEntries({ env = process.env, root, shell } = {}) {
  const rootLower = resolve(root).toLowerCase()
  const results = []
  const locations = [
    { dir: applicationsDir(env), kind: 'start-menu' },
    { dir: desktopDir(env), kind: 'user-created' },
  ]
  for (const location of locations) {
    if (!existsSync(location.dir)) continue
    let names = []
    try {
      names = readdirSync(location.dir)
    } catch {
      continue
    }
    for (const name of names.filter((entry) => entry.endsWith('.app'))) {
      const full = join(location.dir, name)
      const scriptPath = join(full, ...SCRIPT_REL)
      let text
      try {
        if (!statSync(scriptPath).isFile()) continue
        text = readFileSync(scriptPath, 'utf8')
      } catch {
        continue
      }
      if (!text.toLowerCase().includes(rootLower)) continue
      results.push({ path: full, kind: location.kind, target: scriptPath, arguments: null })
    }
  }
  return results
}

export default {
  id,
  defaultProductRoot,
  planEntryPath,
  createEntry,
  readEntryRecord,
  removeEntryRecord,
  scanEntries,
}
