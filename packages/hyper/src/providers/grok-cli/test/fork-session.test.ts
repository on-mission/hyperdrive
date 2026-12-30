import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, inject, test, vi } from 'vitest'
import { createSessionManager, type SharedEntry } from '../../../index.js'
import { nodeStandIn } from '../../../test/node-stand-in.js'
import { grok } from '../index.js'

const keeperBinary = inject('hyperKeeperBinary')

test.skipIf(keeperBinary === null)(
  'forkSession returns the child for the host id after a saved Grok turn',
  async () => {
    const folder = await mkdtemp(join(tmpdir(), 'hyper-grok-fork-'))
    const dataDirectory = join(folder, 'data')
    const requests = join(folder, 'requests.jsonl')
    const release = join(folder, 'release')
    const executable = nodeStandIn(join(folder, 'grok'), {
      source: `const { appendFileSync, existsSync } = require('node:fs')
const lines = require('node:readline').createInterface({
  input: process.stdin
})
const requests = ${JSON.stringify(requests)}
const release = ${JSON.stringify(release)}
const send = body => process.stdout.write(JSON.stringify(body) + '\\n')
lines.on('line', line => {
  let request
  try {
    request = JSON.parse(line)
  } catch {
    return
  }
  appendFileSync(requests, line + '\\n')
  if (!Object.hasOwn(request, 'id')) return
  const answer = result => send({ jsonrpc: '2.0', id: request.id, result })
  if (request.method === 'initialize') {
    answer({ protocolVersion: 1 })
    return
  }
  if (
    request.method === 'session/new' ||
    request.method === 'session/resume'
  ) {
    const asked = request.params && request.params.sessionId
    answer({
      sessionId: asked || 'vendor-1',
      models: { currentModelId: 'grok-4.7' }
    })
    return
  }
  if (request.method === 'session/prompt') {
    answer({ stopReason: 'end_turn' })
    return
  }
  if (request.method !== '_x.ai/session/fork') {
    answer({})
    return
  }
  const sessionId = request.params && request.params.sourceSessionId
  const notice = (method, params) => send({
    jsonrpc: '2.0',
    method,
    params: { sessionId, ...params }
  })
  notice('_x.ai/queue/changed', { runningPromptId: 'own-1' })
  notice('session/update', {
    _meta: { promptId: 'own-1' },
    update: {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'Hello' }
    }
  })
  notice('session/update', {
    _meta: { promptId: 'own-1' },
    update: { sessionUpdate: 'turn_completed', stop_reason: 'end_turn' }
  })
  const wait = setInterval(() => {
    if (!existsSync(release)) return
    clearInterval(wait)
    answer({ newSessionId: 'child-1' })
  }, 15)
})
`
    })
    const { models: _models, ...provider } = grok({
      clientName: 'test',
      dataDirectory,
      executable
    })
    const open = () =>
      createSessionManager({
        dataDirectory,
        providers: [provider],
        ...(keeperBinary === null ? {} : { keeperBinary })
      })
    let manager = await open()
    try {
      const { sessionId } = await manager.startSession({
        provider: 'grok-cli',
        folder,
        model: 'grok-4.7',
        prompt: 'Hello'
      })
      const read = async () => {
        const entries: SharedEntry[] = []
        await manager.read({ sessionId }, entry => {
          entries.push(entry)
        })
        return entries
      }
      await vi.waitFor(
        async () => {
          expect(await read()).toContainEqual(
            expect.objectContaining({
              type: 'turn.completed',
              outcome: 'completed'
            })
          )
        },
        { timeout: 10_000 }
      )
      const pending = manager.forkSession({ sessionId })
      const settled = pending.then(
        result => ({ ok: true as const, result }),
        (error: unknown) => ({ ok: false as const, error })
      )
      await vi.waitFor(
        async () => {
          expect(await read()).toContainEqual(
            expect.objectContaining({
              type: 'turn.completed',
              turnId: 'own-1'
            })
          )
        },
        { timeout: 10_000 }
      )
      const early = await Promise.race([
        settled.then(outcome => (outcome.ok ? 'done' : 'failed')),
        new Promise(resolve => setTimeout(() => resolve('waiting'), 200))
      ])
      if (early !== 'waiting') {
        const failed = await settled
        if (!failed.ok) throw failed.error
        throw new Error('The fork finished before its reply.')
      }
      await writeFile(release, '1')
      const outcome = await settled
      if (!outcome.ok) throw outcome.error
      expect(outcome.result.ephemeral).toBe(false)
      expect(outcome.result.sessionId).not.toBe(sessionId)
      const wire = (await readFile(requests, 'utf8'))
        .trim()
        .split('\n')
        .map(line => JSON.parse(line) as { id?: unknown; method?: unknown })
        .find(frame => frame.method === '_x.ai/session/fork')
      expect(wire?.id).toMatch(/^fork\/fork\/create\/\d+-[0-9a-f]+$/)
      expect((await manager.getSession({ sessionId })).vendorSessionId).toBe(
        'vendor-1'
      )
      expect(
        (await manager.getSession({ sessionId: outcome.result.sessionId }))
          .vendorSessionId
      ).toBe('child-1')
      await manager.detach()
      await manager.close()
      manager = await open()
      expect((await manager.getSession({ sessionId })).vendorSessionId).toBe(
        'vendor-1'
      )
      expect(
        (await manager.getSession({ sessionId: outcome.result.sessionId }))
          .vendorSessionId
      ).toBe('child-1')
    } finally {
      await manager.close()
      await rm(folder, { recursive: true, force: true })
    }
  },
  30_000
)
