/**
 * The desktop delivery acceptance section (called by tests/codex-isolated-acceptance.mjs): the
 * packed artifact delivers one real lightweight node to a new chat on an isolated shared
 * app-server — mock model, desktop surrogate, plugin installed into the lab home — and the
 * dispatched chat runs the actual execution: it reads the node materials, fixes the failing
 * test, reruns it, writes the rerun output and the node report, then closes the node out
 * (handoff, then settle) through its own spawned plugin MCP process with the delivered token.
 *
 * Everything is isolated: temp CODEX_HOME, offline-enforced environment, temp git repo, mock
 * model on 127.0.0.1, no real inference, no user configuration touched.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createMcpHandler } from '../../mcp/superworker-mcp.mjs'
import { startDesktopLab, DesktopSurrogate } from './helpers/lab.mjs'

const MODEL = 'gpt-6-luna'
const EFFORT = 'low'

/**
 * Run the desktop delivery section.
 * @param {object} context - { exe, packed, pluginId, userHome, packedEngine, evidence }
 * @returns {Promise<void>} throws on the first failed check
 */
export async function runDesktopDeliveryAcceptance({ exe, packed, pluginId, userHome, packedEngine, evidence }) {
  const lab = await startDesktopLab()
  let surrogate = null
  let completionClient = null
  try {
    const facts = { startedAt: new Date().toISOString(), serverPid: lab.serverPid }
    // The packed plugin installed into the lab CODEX_HOME: the dispatched chat gets the plugin's
    // own MCP server, so its close-out runs through a second, independently spawned entry
    // process — the real two-process path.
    const installMarketplace = spawnSync(exe, ['plugin', 'marketplace', 'add', packed, '--json'], { cwd: lab.workspace, env: lab.env, encoding: 'utf8', windowsHide: true, timeout: 60000 })
    if (installMarketplace.status !== 0) throw new Error(`lab marketplace add failed: ${installMarketplace.stderr || installMarketplace.stdout}`)
    const installPlugin = spawnSync(exe, ['plugin', 'add', pluginId, '--json'], { cwd: lab.workspace, env: lab.env, encoding: 'utf8', windowsHide: true, timeout: 60000 })
    if (installPlugin.status !== 0) throw new Error(`lab plugin add failed: ${installPlugin.stderr || installPlugin.stdout}`)
    facts.pluginInstallExitCodes = { marketplace: installMarketplace.status, plugin: installPlugin.status }

    // The desktop project the delivery binds to (created through the same service; the delivery
    // gate refuses when no project holds the workspace — it never auto-creates one).
    const bootstrap = await lab.connect('delivery-bootstrap', { grants: ['project/create'] })
    await lab.createProject(bootstrap, 'Desktop delivery acceptance', lab.workspace)
    await bootstrap.close()

    // The delivery sample: a real temp git repo with one failing node:test, and its ledger.
    const gitInit = spawnSync('git', ['init'], { cwd: lab.workspace, encoding: 'utf8', windowsHide: true, timeout: 20000 })
    if (gitInit.status !== 0) throw new Error(`git init failed in the lab workspace: ${gitInit.stderr}`)
    const workspace = lab.workspace
    const testFile = join(workspace, 'delivery.test.mjs')
    const brokenTest = "import test from 'node:test'\nimport assert from 'node:assert/strict'\n\nconst mode = 'broken'\n\ntest('the delivery sample is fixed', () => {\n  assert.equal(mode, 'fixed')\n})\n"
    writeFileSync(testFile, brokenTest, 'utf8')
    const baseline = spawnSync(process.execPath, ['--test', 'delivery.test.mjs'], { cwd: workspace, encoding: 'utf8', windowsHide: true, timeout: 60000 })
    facts.failingBaseline = { exitCode: baseline.status, showsFail: /fail 1/.test(baseline.stdout) }
    if (baseline.status === 0 || !/fail 1/.test(baseline.stdout)) throw new Error('the delivery sample does not start out failing')

    const runFixture = async (argv) => {
      const outcome = await packedEngine.answer(argv, {
        root: workspace,
        pluginsDir: join(packed, 'vendor', 'superworker-core', 'plugins'),
        packageRoot: join(packed, 'vendor', 'superworker-core'),
        drivingHost: 'codex',
        language: 'zh',
        homeDir: userHome,
        readInput: () => Promise.reject(new Error('no input stream in acceptance')),
      })
      if (outcome.code !== 0) throw new Error(`delivery fixture step failed (${outcome.code}): ${argv.join(' ')}\n${outcome.stdout}\n${outcome.stderr}`)
      return outcome.stdout
    }
    await runFixture(['init', '--no-own-repo', '--preset', 'code'])
    await runFixture(['cycle', 'create', 'delivery', '--title', 'Desktop delivery acceptance'])
    const deliveryAdd = await runFixture(['dag', 'add', 'Delivery sample node'])
    const deliveryNodeId = /Node created: ([0-9a-f-]{36})/.exec(deliveryAdd)?.[1]
    if (deliveryNodeId === undefined) throw new Error(`the delivery dag add reported no node id: ${deliveryAdd}`)
    await runFixture(['config', 'set', 'host', 'codex', '--node', deliveryNodeId])
    await runFixture(['config', 'set', 'model', `${MODEL}`, '--host', 'codex', '--effort', EFFORT, '--node', deliveryNodeId])
    const intentionText = '# 交付样例意图\n\n一个可核验的轻量修复：改一个词，复跑通过，留痕。\n'
    const specText = '# 交付样例规格\n\n修复 delivery.test.mjs 的失败测试并复跑通过；把复跑结果留在 rerun-output.txt，报告写进节点 run.md 与 node-report.md。\n'
    const docsEntry = createMcpHandler({ vendorRoot: join(packed, 'vendor', 'superworker-core'), homeDir: userHome, language: 'zh' })
    const docsWrite = await docsEntry({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'superworker', arguments: { word: 'node', args: ['docs'], cwd: workspace, docs: { [deliveryNodeId]: { intention: intentionText, spec: specText } } } } })
    const docsResult = docsWrite?.result ?? {}
    const docsText = (docsResult.content ?? []).map((item) => item.text ?? '').join('')
    if (docsResult.isError === true || !docsText.includes('node docs: wrote 2 document')) {
      throw new Error(`node docs for the delivery node failed: ${docsText.slice(0, 300)}`)
    }
    const specPath = join(workspace, '.superworker', 'nodes', deliveryNodeId, 'spec.md')
    if (readFileSync(specPath, 'utf8') !== specText) throw new Error('the delivery spec did not land byte for byte')

    // The planning entry with the desktop delivery seams pinned to the isolated lab service.
    const desktopEntry = createMcpHandler({
      vendorRoot: join(packed, 'vendor', 'superworker-core'),
      homeDir: userHome,
      language: 'zh',
      desktop: {
        exe: lab.exe,
        sockPath: lab.sockPath,
        codexHome: lab.codexHome,
        env: lab.env,
        skillName: 'codex-superworker:sw-conduct',
        skillPluginId: pluginId,
      },
    })
    const desktopCall = async (label, args) => {
      const response = await desktopEntry({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'superworker', arguments: args } })
      const result = response?.result ?? {}
      const text = (result.content ?? []).map((item) => item.text ?? '').join('')
      evidence.calls[label] = { isError: result.isError === true, textLength: text.length, text: text.slice(0, 1200) }
      return { isError: result.isError === true, text }
    }
    const holdDelivery = await desktopCall('desktop:hold', { word: 'hold', args: [deliveryNodeId, '--cycle', 'delivery'], cwd: workspace })
    if (holdDelivery.isError || !holdDelivery.text.includes('CURRENT_NODE')) throw new Error(`hold for the delivery node failed: ${holdDelivery.text.slice(0, 300)}`)
    const unauthorizedDesktop = await desktopCall('desktop:unauthorized', { word: 'dispatch', args: ['delivery'], cwd: workspace })
    if (!unauthorizedDesktop.isError || !unauthorizedDesktop.text.includes('authorize')) throw new Error(`the unauthorized desktop dispatch was not refused: ${unauthorizedDesktop.text.slice(0, 300)}`)

    surrogate = await DesktopSurrogate.attach(lab, 'delivery-surrogate')
    const created = await desktopCall('desktop:create', { word: 'dispatch', args: ['delivery', '--json'], cwd: workspace, authorize: { node: deliveryNodeId } })
    if (created.isError || !created.text.includes('"status": "created-pending-visible"')) throw new Error(`the desktop create step failed: ${created.text.slice(0, 400)}`)
    const createdPayload = JSON.parse(created.text.slice(created.text.indexOf('{'), created.text.lastIndexOf('}') + 1))
    const deliveryThreadId = createdPayload.thread_id
    const deliveryRecordPath = createdPayload.delivery.record
    if (!existsSync(deliveryRecordPath)) throw new Error('the desktop delivery record did not land')
    const runDocPath = join(workspace, '.superworker', 'nodes', deliveryNodeId, 'run.md')
    if (!existsSync(runDocPath)) throw new Error('the engine launch material (run doc) did not land at create time')

    // No model request may happen without the visible confirmation.
    const pendingVisible = await desktopCall('desktop:pending', { word: 'dispatch', args: ['delivery'], cwd: workspace, authorize: { node: deliveryNodeId } })
    if (pendingVisible.isError || !pendingVisible.text.includes('pending visible confirmation')) throw new Error(`the pending-visible reading is wrong: ${pendingVisible.text.slice(0, 300)}`)
    if (lab.mock.requests.length !== 0) throw new Error('a model request happened before the visible confirmation')
    const confirmed = await surrogate.confirmVisible({ threadId: deliveryThreadId, name: createdPayload.thread_name })
    if (!confirmed) throw new Error('the surrogate did not see the creation and naming events (simulated visibility)')

    // The mock drives the executing chat: round 1 reads the node materials and fixes + reruns;
    // round 2 closes out through the plugin's own MCP tool with the delivered token; round 3
    // finishes. Every observed artifact lands in `facts`.
    const observed = { toolOutputs: [], sawSkillBoundary: false, sawPrompt: false, sawSpecBody: false, token: null }
    lab.mock.setScript({
      mode: 'handler',
      handler(body, index) {
        const inputText = JSON.stringify(body.input ?? [])
        if (inputText.includes('Codex 规划入口边界')) observed.sawSkillBoundary = true
        if (inputText.includes('/sw-conduct')) observed.sawPrompt = true
        for (const item of (body.input ?? []).filter((entry) => entry.type === 'custom_tool_call_output')) {
          const outputText = JSON.stringify(item.output ?? null)
          observed.toolOutputs.push(outputText.slice(0, 2000))
          if (outputText.includes('交付样例规格')) observed.sawSpecBody = true
        }
        const tokenMatch = /delivery token: ([0-9a-f]{48})/.exec(inputText)
        if (tokenMatch !== null) observed.token = tokenMatch[1]
        if (index === 1) {
          const specCmd = `Get-Content -LiteralPath '${specPath.split('\\').join('\\\\')}'`
          const reportCmd = [
            `Add-Content -LiteralPath '${runDocPath.split('\\').join('\\\\')}' -Value '- fixed the delivery sample; node --test passes (rerun-output.txt)'`,
            `Set-Content -LiteralPath '${join(workspace, 'node-report.md').split('\\').join('\\\\')}' -Value '# delivery node report - fixed; rerun pass'`,
          ].join('; ')
          const js = [
            `const spec = await tools.exec_command({ cmd: ${JSON.stringify(specCmd)} });`,
            'text("spec-read:" + String(JSON.stringify(spec)).slice(0, 300));',
            `const patch = await tools.apply_patch(${JSON.stringify([
              '*** Begin Patch',
              '*** Update File: delivery.test.mjs',
              '@@',
              "-const mode = 'broken'",
              "+const mode = 'fixed'",
              '*** End Patch',
            ].join('\n'))});`,
            'text("patch:" + String(JSON.stringify(patch)).slice(0, 200));',
            'const run = await tools.exec_command({ cmd: "node --test delivery.test.mjs > rerun-output.txt 2>&1" });',
            'text("run-exit:" + String(run.exit_code));',
            `const report = await tools.exec_command({ cmd: ${JSON.stringify(reportCmd)} });`,
            'text("report:" + String(JSON.stringify(report)).slice(0, 200));',
          ].join('\n')
          return [{ type: 'custom_tool_call', id: 'ctc_acc_1', call_id: 'call_acc_1', name: 'exec', input: js }]
        }
        if (index === 2) {
          const closeOut = [
            `const handoff = await tools.mcp__superworker__superworker({ word: 'handoff', args: ['delivery', '${deliveryNodeId}', 'completed', '-s', 'fixed the delivery sample', '-o', '{"deliverable":"delivery.test.mjs fixed","acceptance":"node --test passes","touched":"delivery.test.mjs"}'], cwd: ${JSON.stringify(workspace)}, delivery: { token: '${observed.token ?? ''}' } });`,
            'text("handoff:" + String(JSON.stringify(handoff)).slice(0, 400));',
            `const settle = await tools.mcp__superworker__superworker({ word: 'settle', args: ['${deliveryNodeId}', '--json'], cwd: ${JSON.stringify(workspace)}, delivery: { token: '${observed.token ?? ''}' } });`,
            'text("settle:" + String(JSON.stringify(settle)).slice(0, 400));',
          ].join('\n')
          return [{ type: 'custom_tool_call', id: 'ctc_acc_2', call_id: 'call_acc_2', name: 'exec', input: closeOut }]
        }
        return [{ type: 'message', id: `msg_acc_${index}`, role: 'assistant', content: [{ type: 'output_text', text: 'delivery done' }] }]
      },
    })

    const sent = await desktopCall('desktop:send', { word: 'dispatch', args: ['delivery', '--visible', '--json'], cwd: workspace, authorize: { node: deliveryNodeId } })
    if (sent.isError || !sent.text.includes('"action": "sent"')) throw new Error(`the desktop send step failed: ${sent.text.slice(0, 400)}`)
    const sentPayload = JSON.parse(sent.text.slice(sent.text.indexOf('{'), sent.text.lastIndexOf('}') + 1))
    const deliveryTurnId = sentPayload.turn_id
    await lab.mock.whenRequests(1, 20000)

    completionClient = await lab.connect('delivery-completion', { grants: ['mcpServerStatus/list'] })
    const mcpStatus = await completionClient.call('mcpServerStatus/list', { threadId: deliveryThreadId })
    const entryStatus = (mcpStatus.data ?? []).find((item) => item.name === 'superworker')
    facts.executingChatMcp = { present: entryStatus !== undefined, runtimeStatus: entryStatus?.runtimeStatus ?? null, pluginId: entryStatus?.pluginId ?? null }
    if (entryStatus === undefined || entryStatus.runtimeStatus !== 'connected' || entryStatus.pluginId !== pluginId) {
      throw new Error(`the executing chat did not connect the plugin's own MCP server: ${JSON.stringify(facts.executingChatMcp)}`)
    }
    // Turn-level completion events belong to the dispatching client (which closed after the
    // send); every other client sees the thread-level transitions — wait for the thread to go
    // idle, then read the turn's own terminal status.
    await completionClient.waitEvent('thread/status/changed', {
      predicate: (params) => JSON.stringify(params).includes('idle'),
      timeoutMs: 120000,
    })
    const finished = await completionClient.call('thread/read', { threadId: deliveryThreadId, includeTurns: true })
    const deliveryTurn = (finished.thread.turns ?? []).find((turn) => turn.id === deliveryTurnId)
    facts.turnStatus = deliveryTurn?.status ?? 'not-found'
    if (facts.turnStatus !== 'completed') throw new Error(`the executing chat's turn ended as ${facts.turnStatus}`)

    // The verifiable artifacts in the correct worktree: fix, rerun result, node report.
    if (!readFileSync(testFile, 'utf8').includes("mode = 'fixed'")) throw new Error('the dispatched chat did not leave the fix')
    const rerunOutput = readFileSync(join(workspace, 'rerun-output.txt'), 'utf8')
    if (!/pass 1/.test(rerunOutput)) throw new Error(`the rerun output does not show a pass: ${rerunOutput.slice(0, 300)}`)
    const rerunCheck = spawnSync(process.execPath, ['--test', 'delivery.test.mjs'], { cwd: workspace, encoding: 'utf8', windowsHide: true, timeout: 60000 })
    if (rerunCheck.status !== 0) throw new Error(`the acceptance's own rerun still fails: ${rerunCheck.stdout.slice(-400)}`)
    if (!readFileSync(join(workspace, 'node-report.md'), 'utf8').includes('rerun pass')) throw new Error('the node report did not land')
    if (!readFileSync(runDocPath, 'utf8').includes('fixed the delivery sample')) throw new Error('the run doc report line did not land')
    const ticket = JSON.parse(readFileSync(join(workspace, '.superworker', 'signals', 'delivery', `${deliveryNodeId}.json`), 'utf8'))
    if (ticket.status !== 'completed') throw new Error(`the handoff ticket is not completed: ${JSON.stringify(ticket).slice(0, 200)}`)
    const settledRecord = JSON.parse(readFileSync(deliveryRecordPath, 'utf8'))
    facts.settled = settledRecord.settled === true
    if (settledRecord.settled !== true) throw new Error('the delivery record does not show the settlement')

    // The delivery credential gates the close-out: a wrong token refuses even on the settled
    // node; the planning side reads the result back read-only.
    const wrongToken = await desktopCall('desktop:wrongToken', { word: 'settle', args: [deliveryNodeId, '--json'], cwd: workspace, delivery: { token: 'f'.repeat(48) } })
    if (!wrongToken.isError || !wrongToken.text.includes('does not match the record')) throw new Error(`a wrong delivery token was not refused: ${wrongToken.text.slice(0, 300)}`)
    const noToken = await desktopCall('desktop:noToken', { word: 'settle', args: [deliveryNodeId, '--json'], cwd: workspace })
    if (!noToken.isError || !noToken.text.includes('delivery credential')) throw new Error(`settle without a credential was not refused: ${noToken.text.slice(0, 300)}`)
    const readBack = await desktopCall('desktop:readBack', { word: 'dag', args: ['info', deliveryNodeId], cwd: workspace })
    if (readBack.isError || !readBack.text.includes('completed')) throw new Error(`the delivered node did not read back completed: ${readBack.text.slice(0, 300)}`)

    facts.sawSkillBoundary = observed.sawSkillBoundary
    facts.sawPrompt = observed.sawPrompt
    facts.sawSpecBody = observed.sawSpecBody
    facts.toolOutputCount = observed.toolOutputs.length
    facts.execRoundOutputs = observed.toolOutputs.slice(0, 4)
    if (!facts.sawSkillBoundary) throw new Error('the conductor skill body did not reach the executing chat\'s model input')
    if (!facts.sawPrompt) throw new Error('the engine launch prompt did not reach the executing chat\'s model input')
    if (!facts.sawSpecBody) throw new Error('the node spec was not actually read in the execution context')
    evidence.checks.desktopDelivery = facts
  } finally {
    try { completionClient?.close() } catch { /* already gone */ }
    try { surrogate?.dispose() } catch { /* already gone */ }
    try { await lab.close() } catch { /* a locked lab dir must not fail the acceptance */ }
  }
}
