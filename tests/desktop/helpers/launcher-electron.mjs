// Test desktop: the main process owns the proxy option and outlives the utility.
// Only the utility dials the launcher. Never forward the main process's arguments.
import { spawn } from 'node:child_process'
import { join } from 'node:path'

const [ws, home, info] = process.argv.slice(2)
const utility = spawn(process.execPath, [
  join(import.meta.dirname, 'launcher-surrogate.mjs'), ws, home, info,
  '--type=utility', '--utility-sub-type=node.mojom.NodeService',
], { stdio: ['ignore', 'ignore', 'inherit'], windowsHide: true })
const safety = setTimeout(() => { utility.kill(); process.exit(1) }, 120000)
utility.once('exit', (code) => {
  // Simulated crash leaves the main process alive until the test closes it.
  if (code !== 70) clearTimeout(safety)
})
