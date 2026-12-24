import test from 'node:test'
import assert from 'node:assert/strict'
import { join, resolve } from 'node:path'
import { parsePromptInputCatalogue } from './helpers/prompt-input.mjs'

const PLUGIN_SKILLS = [
  'sw-conduct', 'sw-instruct', 'sw-issue-discuss', 'sw-issue-repair', 'sw-issue-scan',
  'sw-review', 'sw-route', 'sw-split', 'sw-test-audit',
]

function promptFixture({ renderedPluginSkills, userText }) {
  const skillLines = [
    ...renderedPluginSkills.map((method) => `- codex-superworker:${method}: (file: r2/${method}/SKILL.md)`),
    '- imagegen: (file: r1/imagegen/SKILL.md)',
  ].join('\n')
  const skillsBlock = [
    '<skills_instructions>',
    '## Skills',
    '### Skill roots',
    '- `r1` = `C:/isolated/system-skills`',
    '- `r2` = `C:/isolated/codex-home/plugins/cache/superworker-local/codex-superworker/0.1.0/skills`',
    '### Available skills',
    skillLines,
    '</skills_instructions>',
  ].join('\n')
  return JSON.stringify([
    { type: 'message', role: 'developer', content: [{ type: 'input_text', text: skillsBlock }] },
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context>\n  <cwd>C:/isolated/workspace</cwd>\n</environment_context>' }] },
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: userText }] },
  ])
}

test('prompt-input catalogue parses rendered skill entries from the skills section and their roots', () => {
  const catalogue = parsePromptInputCatalogue(promptFixture({ renderedPluginSkills: PLUGIN_SKILLS, userText: 'hello only' }))
  assert.deepEqual([...catalogue.skills.keys()].filter((name) => name.startsWith('codex-superworker:')).sort(), [
    'codex-superworker:sw-conduct', 'codex-superworker:sw-instruct', 'codex-superworker:sw-issue-discuss',
    'codex-superworker:sw-issue-repair', 'codex-superworker:sw-issue-scan', 'codex-superworker:sw-review',
    'codex-superworker:sw-route', 'codex-superworker:sw-split', 'codex-superworker:sw-test-audit',
  ])
  const route = catalogue.skills.get('codex-superworker:sw-route')
  assert.equal(route.ref, 'r2/sw-route/SKILL.md')
  assert.equal(route.rootId, 'r2')
  assert.equal(resolve(route.path), resolve(join('C:/isolated/codex-home/plugins/cache/superworker-local/codex-superworker/0.1.0/skills', 'sw-route', 'SKILL.md')))
  assert.deepEqual(catalogue.userTexts, ['<environment_context>\n  <cwd>C:/isolated/workspace</cwd>\n</environment_context>', 'hello only'])
})

test('a missing rendered sw-route entry cannot be supplied by the user prompt token (old whole-stdout check would pass)', () => {
  const output = promptFixture({
    renderedPluginSkills: PLUGIN_SKILLS.filter((method) => method !== 'sw-route'),
    userText: '$codex-superworker:sw-route 查看当前依赖图（只读）',
  })
  // The pre-fix acceptance assertions searched the whole stdout and counted unique tokens, so a
  // literal token typed by the user stood in for the missing rendered catalogue entry.
  const oldMentions = [...new Set(output.match(/codex-superworker:sw-[a-z-]+/g) ?? [])].sort()
  const oldWouldPass = output.includes('codex-superworker:sw-route') && oldMentions.length === 9
  assert.equal(oldWouldPass, true)

  const catalogue = parsePromptInputCatalogue(output)
  assert.equal(catalogue.skills.has('codex-superworker:sw-route'), false)
  assert.deepEqual([...catalogue.skills.keys()].filter((name) => name.startsWith('codex-superworker:')).sort(), [
    'codex-superworker:sw-conduct', 'codex-superworker:sw-instruct', 'codex-superworker:sw-issue-discuss',
    'codex-superworker:sw-issue-repair', 'codex-superworker:sw-issue-scan', 'codex-superworker:sw-review',
    'codex-superworker:sw-split', 'codex-superworker:sw-test-audit',
  ])
  assert.ok(catalogue.userTexts.includes('$codex-superworker:sw-route 查看当前依赖图（只读）'))
})

test('prompt-input catalogue refuses missing sections or unresolved skill roots instead of guessing', () => {
  assert.throws(() => parsePromptInputCatalogue('not json'), /did not return JSON/)
  const noBlocks = JSON.stringify([{ role: 'user', content: [{ type: 'input_text', text: 'hello only' }] }])
  assert.throws(() => parsePromptInputCatalogue(noBlocks), /expected exactly one rendered <skills_instructions> block/)
  const unknownRoot = promptFixture({ renderedPluginSkills: ['sw-route'], userText: 'hello only' }).replace('(file: r2/sw-route/SKILL.md)', '(file: r9/sw-route/SKILL.md)')
  assert.throws(() => parsePromptInputCatalogue(unknownRoot), /unknown skill root r9/)
  const noRoots = promptFixture({ renderedPluginSkills: ['sw-route'], userText: 'hello only' }).replace(/### Skill roots[\s\S]*?### Available skills/, '### Available skills')
  assert.throws(() => parsePromptInputCatalogue(noRoots), /missing section "### Skill roots"/)
})
