/**
 * The planning-side node-document helper: `node docs` writes node `intention.md` / `spec.md`
 * files under `.superworker/nodes/<id>/` for callers that only expose the single `superworker` tool.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const DOC_FIELDS = Object.freeze(['intention', 'spec'])

export function validateDocsPayload(docs) {
  if (docs === null || typeof docs !== 'object' || Array.isArray(docs)) {
    return { ok: false, error: 'docs must be a JSON object mapping node ids to { intention?, spec? }' }
  }
  const ids = Object.keys(docs)
  if (ids.length === 0) {
    return { ok: false, error: 'docs must name at least one node id (an empty payload writes nothing)' }
  }
  const entries = []
  for (const id of ids) {
    if (typeof id !== 'string' || id.trim() === '') {
      return { ok: false, error: 'every docs key must be a non-empty node id string' }
    }
    const body = docs[id]
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
      return { ok: false, error: `docs["${id}"] must be an object with optional "intention" and "spec" string fields` }
    }
    for (const key of Object.keys(body)) {
      if (!DOC_FIELDS.includes(key)) {
        return { ok: false, error: `docs["${id}"] carries unknown field "${key}" (allowed: ${DOC_FIELDS.join(', ')})` }
      }
    }
    const entry = { id }
    for (const field of DOC_FIELDS) {
      const value = body[field]
      if (value === undefined) continue
      if (typeof value !== 'string' || value.trim() === '') {
        return { ok: false, error: `docs["${id}"].${field} must be a non-empty string` }
      }
      entry[field] = value
    }
    if (entry.intention === undefined && entry.spec === undefined) {
      return { ok: false, error: `docs["${id}"] carries no document: give "intention", "spec", or both` }
    }
    entries.push(entry)
  }
  return { ok: true, entries }
}

function readJsonObject(path, label) {
  let parsed
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    return { ok: false, error: `cannot read the ${label} record at ${path}: ${error?.message ?? String(error)}` }
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: `the ${label} record at ${path} is not a JSON object` }
  }
  return { ok: true, value: parsed }
}

function resolveNodeId(rawId, nodes) {
  if (Object.hasOwn(nodes, rawId)) return { ok: true, id: rawId }
  const matches = Object.keys(nodes).filter((key) => key.startsWith(rawId))
  if (matches.length === 1) return { ok: true, id: matches[0] }
  if (matches.length === 0) return { ok: false, error: `node "${rawId}" is not on this workspace's graph; run dag list to see the ids` }
  return { ok: false, error: `node "${rawId}" is ambiguous: it prefixes ${matches.slice(0, 4).join(', ')}${matches.length > 4 ? `, and ${matches.length - 4} more` : ''}` }
}

export function runNodeDocs({ projectRoot, docs }) {
  const validated = validateDocsPayload(docs)
  if (!validated.ok) return validated
  const recordDir = join(projectRoot, '.superworker')
  const ideas = readJsonObject(join(recordDir, 'ideas.json'), 'graph (ideas.json)')
  if (!ideas.ok) return ideas
  const nodes = ideas.value.nodes
  if (nodes === null || typeof nodes !== 'object' || Array.isArray(nodes)) {
    return { ok: false, error: `the graph record at ${join(recordDir, 'ideas.json')} carries no nodes table` }
  }

  const resolved = []
  for (const entry of validated.entries) {
    const target = resolveNodeId(entry.id, nodes)
    if (!target.ok) return target
    resolved.push({ ...entry, id: target.id })
  }

  const lines = []
  let documents = 0
  for (const entry of resolved) {
    const nodeDir = join(recordDir, 'nodes', entry.id)
    for (const field of DOC_FIELDS) {
      const body = entry[field]
      if (body === undefined) continue
      const target = join(nodeDir, `${field}.md`)
      const existed = existsSync(target)
      try {
        mkdirSync(nodeDir, { recursive: true })
        writeFileSync(target, body, 'utf8')
      } catch (error) {
        return { ok: false, error: `writing ${target} failed after ${documents} document(s) already landed: ${error?.message ?? String(error)}` }
      }
      documents += 1
      lines.push(`- ${entry.id} ${field}.md -> ${target} (${Buffer.byteLength(body, 'utf8')} bytes, ${existed ? 'updated' : 'created'})`)
    }
  }
  const text = [
    `node docs: wrote ${documents} document(s) for ${resolved.length} node(s)`,
    ...lines,
  ].join('\n')
  return { ok: true, text }
}

export function nodeHelpText(language = 'zh') {
  if (typeof language === 'string' && language.toLowerCase().startsWith('en')) {
    return [
      'usage: node docs  (with the tool\'s `docs` field)',
      '',
      'Write node markdown documents: `docs` maps node id -> { "intention"?, "spec"? },',
      'written to `.superworker/nodes/<id>/intention.md` / `spec.md`.',
      'Every named node must exist on the graph.',
    ].join('\n')
  }
  return [
    'usage: node docs（配合工具的 `docs` 字段使用）',
    '',
    '写入图节点的文档：`docs` 以节点 id 为键，值为 { "intention"?, "spec"? }，',
    '分别落到 `.superworker/nodes/<id>/intention.md` 与 `spec.md`。',
    '每个点名的节点必须已在图上。',
  ].join('\n')
}
