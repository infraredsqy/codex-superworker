/** Upstream skills sync verbatim — Codex needs no behavioral skill overrides. */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
export const SUPPORTED_LANGS = ['en', 'zh']

export const PATCHES = {
  zh: [],
  en: [],
}

export function bannerFor(lang) {
  if (!SUPPORTED_LANGS.includes(lang)) throw new Error(`unsupported skill language: ${lang} (expected ${SUPPORTED_LANGS.join(' or ')})`)
  return ''
}

export function patchesFor(lang) {
  const patches = PATCHES[lang]
  if (patches === undefined) throw new Error(`unsupported skill language: ${lang} (expected ${SUPPORTED_LANGS.join(' or ')})`)
  return patches
}

/** Optional file replacements under `overlays/<lang>/` (empty when no overlay directory exists). */
export function readReplacements(lang, repoRoot = REPO_ROOT) {
  if (!SUPPORTED_LANGS.includes(lang)) throw new Error(`unsupported skill language: ${lang} (expected ${SUPPORTED_LANGS.join(' or ')})`)
  const root = join(repoRoot, 'overlays', lang)
  const out = new Map()
  if (!existsSync(root) || !statSync(root).isDirectory()) return out
  const walk = (dir) => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const entry of entries) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.isFile()) {
        const rel = relative(root, full).split(sep).join('/')
        out.set(rel, { sourcePath: full, relativeSource: `overlays/${lang}/${rel}`, bytes: readFileSync(full) })
      }
    }
  }
  walk(root)
  return out
}

/** Insert a banner right after the SKILL.md YAML frontmatter closes. */
export function insertAfterFrontmatter(text, banner, label = 'SKILL.md') {
  if (!banner) return text
  if (!text.startsWith('---\n')) throw new Error(`${label}: missing opening frontmatter fence`)
  const close = text.indexOf('\n---\n', 4)
  if (close < 0) throw new Error(`${label}: missing closing frontmatter fence`)
  const insertAt = close + '\n---\n'.length
  return `${text.slice(0, insertAt)}\n${banner}\n${text.slice(insertAt)}`
}
