// Parse the JSON produced by `codex debug prompt-input` and extract the model-visible skill
// catalogue from its `<skills_instructions>` block only, so assertions about rendered skills can
// never be satisfied by a literal token in the user's own prompt.
import { join, resolve } from 'node:path'

export function parsePromptInput(stdout) {
  const text = String(stdout ?? '').replace(/^\uFEFF/, '').trim()
  let messages
  try {
    messages = JSON.parse(text)
  } catch (error) {
    throw new Error(`codex debug prompt-input did not return JSON: ${error instanceof Error ? error.message : String(error)}; head=${text.slice(0, 200)}`)
  }
  if (!Array.isArray(messages)) throw new Error('codex debug prompt-input JSON was not an array of messages')
  return messages
}

export function messageInputTexts(messages) {
  const out = []
  for (const message of messages) {
    if (message === null || typeof message !== 'object' || !Array.isArray(message.content)) continue
    for (const part of message.content) {
      if (part !== null && typeof part === 'object' && part.type === 'input_text' && typeof part.text === 'string') {
        out.push({ role: message.role, text: part.text })
      }
    }
  }
  return out
}

function sectionBody(block, title) {
  const heading = `### ${title}`
  const lines = block.split(/\r?\n/)
  const start = lines.findIndex((line) => line.trim() === heading)
  if (start < 0) throw new Error(`skills_instructions is missing section "${heading}"`)
  const body = []
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^#{1,3}\s/.test(lines[i])) break
    body.push(lines[i])
  }
  return body
}

/**
 * Return the rendered skill catalogue and user texts from one prompt-input run.
 * `skills` is built only from the `<skills_instructions>` developer block: names, root ids,
 * raw file refs, and paths resolved through that block's own `### Skill roots` table.
 */
export function parsePromptInputCatalogue(stdoutOrMessages) {
  const messages = typeof stdoutOrMessages === 'string' ? parsePromptInput(stdoutOrMessages) : stdoutOrMessages
  const inputs = messageInputTexts(messages)
  const skillBlocks = inputs
    .filter((item) => item.role === 'developer' && item.text.includes('<skills_instructions>'))
    .map((item) => /<skills_instructions>([\s\S]*?)<\/skills_instructions>/.exec(item.text)?.[1])
    .filter((block) => typeof block === 'string')
  if (skillBlocks.length !== 1) throw new Error(`expected exactly one rendered <skills_instructions> block, found ${skillBlocks.length}`)
  const block = skillBlocks[0]

  const roots = new Map()
  for (const raw of sectionBody(block, 'Skill roots')) {
    const match = /^-\s+`([^`]+)`\s*=\s*`([^`]+)`\s*$/.exec(raw.trim())
    if (match !== null) roots.set(match[1], match[2])
  }
  if (roots.size === 0) throw new Error('### Skill roots rendered no root entries')

  const skills = new Map()
  for (const raw of sectionBody(block, 'Available skills')) {
    const match = /^-\s+(.+?):\s+\(file:\s*([^)]+?)\)\s*$/.exec(raw.trim())
    if (match === null) continue
    const name = match[1]
    const ref = match[2]
    const slash = ref.indexOf('/')
    if (slash < 0) throw new Error(`skill entry ${name} has no root-qualified file ref: ${ref}`)
    const rootId = ref.slice(0, slash)
    const relative = ref.slice(slash + 1)
    const rootPath = roots.get(rootId)
    if (rootPath === undefined) throw new Error(`skill entry ${name} refers to unknown skill root ${rootId}`)
    skills.set(name, { name, ref, rootId, relative, rootPath, path: resolve(join(rootPath, ...relative.split('/'))) })
  }
  if (skills.size === 0) throw new Error('### Available skills rendered no skill entries')

  return {
    messages,
    block,
    roots,
    skills,
    userTexts: inputs.filter((item) => item.role === 'user').map((item) => item.text),
  }
}
