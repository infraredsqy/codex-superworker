// Build a throwaway local plugin, never a production sync. Run from a three-repository checkout.
import assert from 'node:assert/strict'
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createRecordReader } from '../../../antigravity-superworker/sidecars/superworker/ui-reading.mjs'
import { THEME_STYLESHEET } from '../../../antigravity-superworker/sidecars/superworker/ui-theme.mjs'

const root = resolve(import.meta.dirname, '../..')
const ui = resolve(root, '../dsh-superworker/lib/standalone-ui')
const read = path => readFileSync(path, 'utf8')

export async function build(out, exp3) {
  const reader = createRecordReader({ vendorRoot: join(root, 'vendor/superworker-core') })
  const raw = await reader.reading(resolve(exp3))
  const line = raw.cycles.find(c => c.id === 'exp3-mixed')
  assert.equal(line?.nodes.length, 9, 'expected EXP3 fixture')
  // Export only this fixture graph. No run notes, private paths, other cycles, prompts or configuration.
  const nodes = Object.fromEntries(line.nodes.map(id => {
    const { title, status, dependencies, weight, mode, created_at, updated_at, completed_at } = raw.nodes[id]
    return [id, { title, status, dependencies, weight, mode, created_at, updated_at, completed_at }]
  }))
  const empty = await reader.emptyFrame('/exp3')
  const reading = { ...empty.reading, state: 'records', nodes, cycles: [line],
    sources: { ...empty.reading.sources, nodes: 'read', cycles: 'read' } }

  const html = read(join(import.meta.dirname, 'panel.html'))
    .replace('/* THEME */', () => THEME_STYLESHEET)
    .replace('/* UI_CSS */', () => read(join(ui, 'superworker-ui.css')))
    .replace('/* UI_JS */', () => read(join(ui, 'superworker-ui.js')).replace(/<\/script/gi, '<\\/script'))
  mkdirSync(out)
  const put = (path, obj) => writeFileSync(join(out, path), JSON.stringify(obj, null, 2) + '\n')
  const name = 'sw-panel-lab'
  mkdirSync(join(out, '.agents/plugins'), { recursive: true })
  put('.agents/plugins/marketplace.json', {
    name: 'sw-panel-test', interface: { displayName: 'SuperWorker Panel Test' },
    plugins: [{ name, source: { source: 'local', path: './' },
      policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' }, category: 'Productivity' }],
  })
  put('plugin.json', {
    $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json',
    name, version: '0.0.1', description: 'P10-A. Only a static EXP3 fixture. No live pipelines.',
    extensions: { 'com.openai': { interface: {
      displayName: 'SuperWorker Lab', shortDescription: 'EXP3 · 只读面板实验', capabilities: ['Read'],
    } } },
  })
  put('mcp.json', { $schema: 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json',
    mcpServers: { sw_panel_lab: { type: 'stdio', command: 'node',
    args: ['--require', '${PLUGIN_ROOT}/parent-guard.cjs', '${PLUGIN_ROOT}/server.mjs'] } } })
  copyFileSync(join(import.meta.dirname, '../desktop-session/parent-guard.cjs'), join(out, 'parent-guard.cjs'))
  copyFileSync(join(import.meta.dirname, 'server.mjs'), join(out, 'server.mjs'))
  writeFileSync(join(out, 'panel.html'), html)
  put('exp3.json', reading)
  return html
}

if (import.meta.main) {
  const [, , out, exp3] = process.argv
  if (!out || !exp3) throw Error('Usage: node build.mjs <new-directory> <EXP3-workspace>')
  const html = await build(resolve(out), exp3)
  console.log(JSON.stringify({ lab: resolve(out), htmlBytes: Buffer.byteLength(html) }))
}
