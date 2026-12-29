import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'

// The owner may intentionally kill this host to exercise takeover. If the
// owner's IPC pipe closes first, it cannot start the other side of the case.
process.once('disconnect', () => process.exit(1))

const [checkout, root, id, side, mode, scenario] = process.argv.slice(2)
const library = part =>
  import(pathToFileURL(join(checkout, 'packages/hyper/dist', part)).href)
const { createSessionManager } = await library('index.js')
const { providers } = await library('standard/providers.js')
const { ToolSocket } = await library('providers/tool-socket.js')
const { z } = await import(
  pathToFileURL(join(checkout, 'packages/hyper/node_modules/zod/index.js')).href
)
const provider = providers[id].create(root)
// The cut points belong to this driver, including when the older host runs first.
const source =
  scenario === 'helper-wake'
    ? fileURLToPath(new URL('../../providers/', import.meta.url))
    : join(checkout, 'packages/hyper/src/providers')
const agent = fileURLToPath(new URL('./agent.mjs', import.meta.url))
const session = { sessionId: 'cross-build' }
const snapshot = join(root, 'prefix.json')
const calls = []
const model = 'cross-build-model'
const catalogue = {
  provider: id,
  plan: null,
  fetchedAt: 1,
  models: [
    {
      id: model,
      maker: 'Fixture',
      family: null,
      version: null,
      displayName: model,
      recommended: false,
      contextWindow: null,
      options:
        id === 'codex'
          ? [
              {
                kind: 'select',
                id: 'permission',
                label: 'Permission',
                role: 'permission',
                default: 'full',
                apply: {
                  when: 'anytime',
                  unset: 'send-default',
                  scope: 'session'
                },
                choices: [{ id: 'full', label: 'Full' }]
              }
            ]
          : []
    }
  ]
}

const manager = await createSessionManager({
  dataDirectory: root,
  keeperBinary:
    process.env.HYPER_KEEPER_TEST_BINARY ??
    join(checkout, 'keeper/target/debug/hyper-keeper'),
  providers: (scenario === 'pending-handoff'
    ? [id, 'handoff-target']
    : [id]
  ).map(providerId => ({
    ...provider,
    id: providerId,
    models: {
      ...provider.models,
      catalogue: async () => ({ ...catalogue, provider: providerId })
    },
    agent: {
      ...provider.agent,
      driver: {
        ...provider.agent.driver,
        encode(state, command, commandId, context) {
          if (
            scenario === 'pending-handoff' &&
            command.type === 'prompt' &&
            command.text === 'old pending context'
          )
            return {
              refused: {
                code: 'fixture-rejected',
                message: 'Keep the handoff pending.'
              }
            }
          return provider.agent.driver.encode(
            state,
            command,
            commandId,
            context
          )
        }
      },
      launchSpec(input) {
        const spec = {
          command: process.execPath,
          args: [
            agent,
            id,
            source,
            root,
            JSON.stringify(ToolSocket.server(input)),
            scenario
          ],
          cwd: root,
          env: process.env,
          channels: [{ type: 'stdio', id: 'stdio' }]
        }
        return ToolSocket.launch(spec, input)
      }
    }
  })),
  report: line => console.error(line),
  hostTools: {
    name: 'hyper_host_tools',
    helpers: 'allow',
    tools: [
      ...['cross_echo', 'cross_middle', 'cross_other'].map(name => ({
        name,
        description: 'Cross-build fixture echo',
        input: z.object({ label: z.string() })
      }))
    ],
    call({ input }) {
      calls.push(input.label)
      if (side === 'a' && input.label === 'open-tool')
        return writeFile(join(root, 'tool-entered'), '').then(
          () => new Promise(() => {})
        )
      return { text: input.label }
    }
  }
})

async function wait(predicate, raw = false) {
  const seen = []
  const done = Promise.withResolvers()
  const off = await manager.subscribe(
    { ...session, after: null, raw },
    entry => {
      seen.push(entry)
      if (predicate(seen)) done.resolve(seen)
    }
  )
  try {
    return await done.promise
  } finally {
    off()
  }
}

// Older saved shapes omit null credits, label and model.
const comparable = entries =>
  entries.map(entry => {
    if (entry.type !== 'limits') return entry
    const { credits, ...rest } = entry
    return {
      ...rest,
      ...(credits == null ? {} : { credits }),
      windows: entry.windows.map(window => {
        const { label, model, ...rest } = window
        return {
          ...rest,
          ...(label == null ? {} : { label: { text: label.text } }),
          ...(model == null ? {} : { model })
        }
      })
    }
  })
const ofType = (items, type) => items.filter(item => item.type === type)
const end = count =>
  wait(rows => ofType(rows, 'turn.completed').length >= count)
const send = (commandId, text) =>
  manager.send({ queue: false, ...session, commandId, text, prompt: text })
// Limits entries the older host in the middle passed on without their credits.
const creditsDropped = new Set()
const stable = entries =>
  entries
    .filter(
      entry =>
        entry.type !== 'session.state' &&
        entry.type !== 'turn.confirmed' &&
        !(entry.type === 'raw' && entry.frame?.type === 'turn.confirmed')
    )
    .map(entry => {
      if (!creditsDropped.has(entry.id)) return entry
      const { credits: _, ...known } = entry
      return known
    })
async function history() {
  const entries = []
  await manager.read(session, item => {
    entries.push(item)
  })
  return stable(entries)
}
// An older build reads a saved limits entry without the credits it does not know.
const { limitsEventSchema } = await library('events/schema.js')
async function readSnapshot() {
  const saved = JSON.parse(await readFile(snapshot, 'utf8'))
  for (const entry of saved.entries) {
    if (entry.type !== 'limits') continue
    if (limitsEventSchema.shape.credits === undefined) delete entry.credits
    if (side === 'c' && !('credits' in entry)) creditsDropped.add(entry.id)
  }
  return saved
}
async function fixtureFile(name) {
  const path = join(root, name)
  // Poll for the fixture so a missed watch event cannot strand the reader.
  for (;;) {
    const contents = await readFile(path, 'utf8').catch(error => {
      if (error.code !== 'ENOENT') throw error
    })
    if (contents !== undefined) return contents
    await delay(10)
  }
}
const agentPid = async () => (await manager.getSession(session)).process?.pid

let detached = false
try {
  if (side === 'cleanup') {
    await manager.close()
  } else if (scenario === 'codex-collision') {
    if (side === 'a') {
      const server = `const readline = require('node:readline'); readline.createInterface({ input: process.stdin }).on('line', line => { const m = JSON.parse(line); console.log(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { tools: [{ name: 'app_only', inputSchema: { type: 'object' } }] } })); process.exit(0) })`
      await manager.startSession({
        ...session,
        provider: id,
        model,
        folder: root,
        text: 'first',
        prompt: 'first',
        commandId: 'first',
        hostTools: [],
        mcpServers: [
          {
            name: 'hyper_host_tools',
            command: process.execPath,
            args: ['-e', server],
            env: null
          }
        ]
      })
      await fixtureFile('app-server-worked')
      await wait(rows => ofType(rows, 'turn.started').length === 1)
      await assert.rejects(
        manager.setHostTools({ ...session, hostTools: ['cross_echo'] }),
        /MCP server can't have the host tools' name/
      )
      await writeFile(
        snapshot,
        JSON.stringify({
          pid: await agentPid(),
          entries: await history(),
          vendorSessionId: (await manager.getSession(session)).vendorSessionId
        })
      )
      await manager.detach()
      detached = true
    } else {
      const { pid, entries, vendorSessionId } = await readSnapshot()
      assert.equal(await agentPid(), pid)
      assert.deepEqual(
        comparable((await history()).slice(0, entries.length)),
        comparable(entries)
      )
      await writeFile(join(root, 'finish'), '')
      await end(1)
      process.kill(pid, 'SIGKILL')
      for (;;) {
        if ((await manager.getSession(session)).process == null) break
        await delay(10)
      }
      await send('next', 'next message')
      await end(2)
      assert.equal(
        (await manager.getSession(session)).vendorSessionId,
        vendorSessionId
      )
      assert.notEqual(await agentPid(), pid)
      assert.deepEqual(
        (await fixtureFile('app-server-worked')).trim().split('\n'),
        ['thread/start', 'thread/resume']
      )
    }
  } else if (scenario === 'first-turn') {
    if (side === 'a') {
      await manager.startSession({
        ...session,
        provider: id,
        model,
        folder: root,
        text: 'first',
        prompt: 'first',
        commandId: 'first',
        hostTools: ['cross_echo']
      })
      await wait(
        rows =>
          ofType(rows, 'turn.started').length === 1 &&
          rows.some(row => row.type === 'text.delta')
      )
      assert.equal(ofType(await history(), 'turn.completed').length, 0)
      await writeFile(
        snapshot,
        JSON.stringify({ pid: await agentPid(), entries: await history() })
      )
      if (mode === 'kill') {
        process.send({ type: 'barrier' })
        await new Promise(() => {})
      } else {
        await manager.detach()
        detached = true
      }
    } else {
      const { pid, entries } = await readSnapshot()
      assert.equal(await agentPid(), pid)
      assert.deepEqual(
        comparable((await history()).slice(0, entries.length)),
        comparable(entries)
      )
      await writeFile(join(root, 'finish'), '')
      await end(1)
      await send('next', 'next message')
      await end(2)
      assert.equal(await agentPid(), pid)
      if (id === 'codex' || id === 'grok-cli')
        assert.equal(
          (await fixtureFile('initialize-count')).trim().split('\n').length,
          1
        )
    }
  } else if (scenario.startsWith('tools-replay')) {
    if (side === 'a') {
      await manager.startSession({
        ...session,
        provider: id,
        model,
        folder: root,
        text: 'first',
        prompt: 'first',
        commandId: 'first',
        hostTools: ['cross_echo']
      })
      if (scenario === 'tools-replay-resumed') {
        await end(1)
        const originalPid = await agentPid()
        await writeFile(join(root, 'restart-marker'), '')
        process.kill(originalPid, 'SIGKILL')
        for (;;) {
          if ((await manager.getSession(session)).process == null) break
          await delay(10)
        }
        await send('spanning', 'second')
        assert.notEqual(await agentPid(), originalPid)
      }
      if (scenario === 'tools-replay-held') {
        await fixtureFile('first-tool-recorded')
        assert.deepEqual(calls, [])
      } else {
        await fixtureFile('first-tool-done')
        await wait(
          rows =>
            ofType(rows, 'tool.completed').length ===
            (scenario === 'tools-replay-resumed' ? 2 : 1)
        )
        assert.deepEqual(
          calls,
          scenario === 'tools-replay-resumed'
            ? ['tool-1', 'tool-1']
            : ['tool-1']
        )
      }
      if (scenario === 'tools-replay-two')
        assert.equal(
          (
            await manager.setHostTools({
              ...session,
              hostTools: ['cross_middle']
            })
          ).changed,
          true
        )
      assert.equal(
        (await manager.setHostTools({ ...session, hostTools: ['cross_other'] }))
          .changed,
        true
      )
      assert.equal(
        ofType(await history(), 'turn.completed').length,
        scenario === 'tools-replay-resumed' ? 1 : 0
      )
      await writeFile(
        snapshot,
        JSON.stringify({ pid: await agentPid(), entries: await history() })
      )
      if (scenario === 'tools-replay-control') {
        await writeFile(join(root, 'finish'), '')
        await end(1)
        await send('next', 'next message')
        await end(2)
        assert.deepEqual(calls, ['tool-1', 'alpha-late', 'tool-2'])
        const replies = (await fixtureFile('replies.jsonl'))
          .trim()
          .split('\n')
          .map(JSON.parse)
        assert.equal(
          replies.filter(x => x.type === 'cursor-alpha-late').length,
          1
        )
      } else if (mode === 'kill') {
        process.send({ type: 'barrier' })
        await new Promise(() => {})
      } else {
        await manager.detach()
        detached = true
      }
    } else {
      const { pid, entries } = await readSnapshot()
      assert.equal(await agentPid(), pid)
      assert.deepEqual(
        comparable((await history()).slice(0, entries.length)),
        comparable(entries)
      )
      if (scenario === 'tools-replay-held') {
        await writeFile(join(root, 'reveal-tool'), '')
        await fixtureFile('first-tool-done')
      }
      await writeFile(join(root, 'finish'), '')
      await end(scenario === 'tools-replay-resumed' ? 2 : 1)
      await send('next', 'next message')
      await end(scenario === 'tools-replay-resumed' ? 3 : 2)
      const replies = (await fixtureFile('replies.jsonl'))
        .trim()
        .split('\n')
        .map(JSON.parse)
      assert.equal(replies.filter(x => x.type === 'first-tool').length, 1)
      assert.equal(replies.filter(x => x.type === 'duplicate-tool').length, 0)
      assert.deepEqual(
        calls,
        id === 'cursor'
          ? ['alpha-late', 'tool-2']
          : scenario === 'tools-replay-held'
            ? ['tool-1', 'tool-2']
            : ['tool-2']
      )
      if (id === 'cursor')
        assert.equal(
          replies.filter(x => x.type === 'cursor-alpha-late').length,
          1
        )
      if (id === 'claude' || id === 'cursor')
        assert.equal(
          replies.filter(x => x.type === 'callback-wire').length,
          scenario === 'tools-replay-resumed' ? 2 : 1
        )
      assert.equal(await agentPid(), pid)
    }
  } else if (scenario === 'pending-handoff') {
    if (side === 'a') {
      await manager.startSession({
        ...session,
        provider: id,
        model,
        folder: root,
        text: 'first',
        prompt: 'first',
        commandId: 'first',
        hostTools: ['cross_echo']
      })
      await end(1)
      const target = { ...session, provider: 'handoff-target', model }
      const { throughEventId } = await manager.planSwitch(target)
      const result = await manager.switchSession({
        ...target,
        throughEventId,
        handoff: 'old pending context'
      })
      assert.equal(result.delivery.state, 'pending')
      await writeFile(
        snapshot,
        JSON.stringify({ pid: await agentPid(), entries: await history() })
      )
      if (mode === 'kill') {
        process.send({ type: 'barrier' })
        await new Promise(() => {})
      } else {
        await manager.detach()
        detached = true
      }
    } else {
      const { pid, entries } = await readSnapshot()
      assert.equal(await agentPid(), pid)
      assert.deepEqual(comparable(await history()), comparable(entries))
      const heard = []
      const off = await manager.subscribe(
        { ...session, after: entries.at(-1).id },
        entry => heard.push(entry)
      )
      await send('next', 'next message')
      await end(2)
      off()
      assert.deepEqual(
        comparable(stable(heard)),
        comparable((await history()).slice(entries.length))
      )
      const prompts = (await fixtureFile('handoff-prompts.jsonl'))
        .trim()
        .split('\n')
        .map(JSON.parse)
      assert.deepEqual(prompts, [
        'first',
        'old pending context\n\nnext message'
      ])
    }
  } else if (side === 'a') {
    await manager.startSession({
      ...session,
      provider: id,
      model,
      folder: root,
      text: 'first',
      prompt: 'first',
      commandId: 'first',
      hostTools: ['cross_echo']
    })
    await end(1)
    assert.deepEqual(calls, ['tool-1'])
    if (scenario !== 'wake') await send('spanning', 'second')
    await wait(
      rows =>
        ofType(rows, 'turn.started').length === 2 &&
        rows.some(
          row =>
            ['text.delta', 'text.completed', 'tool.started'].includes(
              row.type
            ) && row.turnId === ofType(rows, 'turn.started')[1].turnId
        )
    )
    if (scenario === 'requests') {
      await wait(rows => ofType(rows, 'approval.requested').length > 0)
      await fixtureFile('tool-entered')
      assert.deepEqual(calls, ['tool-1', 'open-tool'])
    } else if (scenario === 'disposition') {
      void send('late', 'late message').catch(() => undefined)
      await fixtureFile('steer-writes')
      await fixtureFile('tool-2-answered')
    } else if (scenario === 'wake') {
      assert.equal(
        (await manager.getSession(session)).activeTurnId,
        'vendor/wake-message'
      )
    } else {
      await wait(
        rows =>
          rows.some(
            row =>
              row.type === 'raw' &&
              row.frame?.params?._meta?.promptId?.startsWith(
                'subagent-completed-'
              ) &&
              row.frame?.params?.update?.content?.text === 'PARENT'
          ),
        true
      )
      assert.ok(ofType(await history(), 'helper.started').length > 0)
    }
    assert.equal(ofType(await history(), 'turn.completed').length, 1)
    await writeFile(
      snapshot,
      JSON.stringify({ pid: await agentPid(), entries: await history() })
    )
    if (mode === 'kill') {
      process.send({ type: 'barrier' })
      await new Promise(() => {})
    } else {
      await manager.detach()
      detached = true
    }
  } else {
    const { pid, entries } = await readSnapshot()
    assert.ok(pid)
    assert.equal(await agentPid(), pid)
    const replay = await history()
    assert.deepEqual(
      comparable(replay.slice(0, entries.length)),
      comparable(entries)
    )
    assert.equal(ofType(replay, 'turn.completed').length, side === 'c' ? 2 : 1)
    const live = []
    const off = await manager.subscribe(
      { ...session, after: replay.at(-1).id },
      entry => {
        live.push(entry)
      }
    )
    if (side === 'b' && scenario === 'requests') {
      const [approval] = ofType(entries, 'approval.requested')
      assert.deepEqual(
        (await manager.getSession(session)).openApprovalIds,
        [approval.approvalId],
        'The saved approval must still be answerable under its original ID'
      )
      const choice = approval.choices.find(
        choice => choice.effect === 'approve'
      )
      await manager.answerApproval({
        ...session,
        approvalId: approval.approvalId,
        commandId: 'approve',
        ...(choice ? { choiceId: choice.id } : { response: { allowed: true } })
      })
    } else if (scenario === 'disposition') {
      await writeFile(join(root, 'accept-steer'), '')
      assert.equal(await send('late', 'late message'), 'steered')
      await wait(rows =>
        ofType(rows, 'message.user').some(row => row.messageId === 'late')
      )
    }
    await writeFile(join(root, 'finish'), '')
    await end(2)
    const passBack = side === 'b' && scenario === 'requests'
    if (!passBack) {
      await send('next', 'next message')
      await end(3)
    }
    const rows = await history()
    off()
    assert.deepEqual(
      stable(live),
      rows.slice(replay.length),
      'Subscription must match the new durable entries in order'
    )
    assert.equal(new Set(rows.map(entry => entry.id)).size, rows.length)
    assert.deepEqual(
      ofType(rows, 'message.user').map(entry => entry.messageId),
      [
        'first',
        ...(scenario === 'wake' ? [] : ['spanning']),
        ...(scenario === 'disposition' ? ['late'] : []),
        ...(passBack ? [] : ['next'])
      ]
    )
    assert.deepEqual(
      ofType(rows, 'turn.completed').map(entry => entry.outcome),
      Array(passBack ? 2 : 3).fill('completed')
    )
    assert.deepEqual(
      ofType(rows, 'turn.completed').map(row => row.turnId),
      ofType(rows, 'turn.started').map(row => row.turnId)
    )
    if (scenario === 'requests') {
      assert.deepEqual(
        calls,
        [passBack ? 'tool-2' : 'tool-3'],
        'The new host must not repeat a tool entered under A'
      )
      assert.equal(ofType(rows, 'approval.requested').length, 1)
      assert.equal(ofType(rows, 'approval.resolved').length, 1)
      const replies = (await fixtureFile('replies.jsonl'))
        .trim()
        .split('\n')
        .map(JSON.parse)
      assert.deepEqual(
        replies
          .filter(reply => reply.type === 'approval')
          .map(reply => reply.body),
        [
          id === 'codex'
            ? { decision: 'accept' }
            : ['antigravity', 'grok-cli'].includes(id)
              ? { outcome: { outcome: 'selected', optionId: 'allow-once' } }
              : { allowed: true }
        ],
        'The agent must receive the approval answer exactly once'
      )
      const tools = replies.filter(reply => reply.type === 'tool')
      assert.equal(tools.length, 1)
      assert.match(
        JSON.stringify(tools[0]),
        /No answer came from the consumer tool/
      )
    } else if (scenario === 'disposition') {
      assert.equal(await fixtureFile('steer-writes'), 'steer\n')
      assert.equal(
        ofType(rows, 'message.user').find(row => row.messageId === 'late')
          ?.steer,
        true
      )
    } else if (scenario === 'wake') {
      assert.ok(
        rows.some(
          row =>
            row.type === 'text.completed' &&
            row.turnId === 'vendor/wake-message' &&
            row.text === 'WAKEFINISHED'
        )
      )
    } else {
      const wake = rows.filter(
        row => row.type === 'text.completed' && row.text.includes('PARENT-OAK')
      )
      assert.equal(wake.length, 1, 'The helper wake must deliver its text once')
      assert.equal(wake[0].turnId, ofType(rows, 'turn.started')[1].turnId)
    }
    assert.equal(await agentPid(), pid)
    if (passBack) {
      await writeFile(snapshot, JSON.stringify({ pid, entries: rows }))
      await manager.detach()
      detached = true
    }
  }
} finally {
  if (!detached) await manager.close()
}

process.channel?.unref()
