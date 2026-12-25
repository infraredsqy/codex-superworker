// D3 opens the lab entrypoint with a correlation marker. D4 is the direct
// workspace control. Print both for human inspection, never follow either.
import { randomBytes } from 'node:crypto'
import { realpathSync, statSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { pathToFileURL } from 'node:url'

export function externalDraft(path) {
  if (!isAbsolute(path) || !statSync(path).isDirectory()) throw Error('Expected an absolute workspace directory')
  const workspace = realpathSync.native(path)
  const marker = 'SW-C-' + randomBytes(8).toString('hex')
  const panelMarker = 'SW-B-' + randomBytes(8).toString('hex')
  return { workspace, marker, panelMarker,
    panel: 'codex://plugins/superworker-lab@superworker-desktop-test/app/draft_probe?path='
      + encodeURIComponent('/draft/' + panelMarker),
    url: 'codex://new?path=' + encodeURIComponent(workspace) + '&prompt=' + encodeURIComponent(marker) }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.length !== 3) throw Error('usage: node draft-link.mjs <absolute-workspace>')
  console.log(JSON.stringify(externalDraft(process.argv[2]), null, 2))
}
