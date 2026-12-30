import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, inject, test, vi } from 'vitest'
import { createSessionManager, type SharedEntry } from '../../../index.js'
import { nodeStandIn } from '../../../test/node-stand-in.js'
import { grok } from '../index.js'

const keeperBinary = inject('hyperKeeperBinary')

const script = (mode: 'trust' | 'block', requests: string, release: string) =>
  `const { appendFileSync, existsSync } = require('node:fs')
const lines = require('node:readline').createInterface({ input: process.stdin })
const requests = ${JSON.stringify(requests)}
const release = ${JSON.stringify(release)}
const mode = ${JSON.stringify(mode)}
const send = body => process.stdout.write(JSON.stringify(body) + '\\n')
let prompts = 0
lines.on('line', line => {
  let request
  try { request = JSON.parse(line) } catch { return }
  appendFileSync(requests, line + '\\n')
  if (!Object.hasOwn(request, 'id')) return
  const answer = result => send({ jsonrpc: '2.0', id: request.id, result })
  if (request.method === 'initialize') {
    answer({ protocolVersion: 1 })
    return
  }
  if (request.method === 'session/new' || request.method === 'session/resume') {
    if (mode === 'trust') {
      send({
        jsonrpc: '2.0',
        id: 0,
        method: '_x.ai/folder_trust/request',
        params: {
          sessionId: 'vendor-1',
          cwd: ${JSON.stringify('/work')},
          workspace: ${JSON.stringify('/work')},
          configKinds: ['home_hooks']
        }
      })
    }
    answer({ sessionId: 'vendor-1', models: { currentModelId: 'grok-4.7' } })
    return
  }
  if (request.method === 'session/prompt') {
    prompts += 1
    if (prompts === 1 && mode === 'block') {
      send({
        jsonrpc: '2.0',
        id: 7,
        method: 'session/request_permission',
        params: {
          sessionId: 'vendor-1',
          toolCall: {
            toolCallId: 'call-1',
            kind: 'execute',
            title: 'rm -f scratch.tmp',
            rawInput: { command: 'rm -f scratch.tmp', cwd: '/work' }
          },
          options: [
            { optionId: 'allow-once', kind: 'allow_once', name: 'Allow once' },
            { optionId: 'reject-once', kind: 'reject_once', name: 'Reject' }
          ]
        }
      })
      return
    }
    if (prompts === 1 && mode === 'trust') {
      const wait = setInterval(() => {
        if (!existsSync(release)) return
        clearInterval(wait)
        answer({ stopReason: 'end_turn' })
      }, 15)
      return
    }
    answer({ stopReason: 'end_turn' })
    return
  }
  answer({})
})
`

const promptsOf = async (file: string) =>
  (await readFile(file, 'utf8'))
    .trim()
    .split('\n')
    .flatMap(line => {
      const frame = JSON.parse(line) as {
        method?: string
        params?: { prompt?: { text?: string }[] }
      }
      return frame.method === 'session/prompt'
        ? [frame.params?.prompt ?? []]
        : []
    })

const readEntries = async (
  manager: Awaited<ReturnType<typeof createSessionManager>>,
  sessionId: string
) => {
  const entries: SharedEntry[] = []
  await manager.read({ sessionId }, entry => {
    entries.push(entry)
  })
  return entries
}

test.skipIf(keeperBinary === null)(
  'an open Grok folder-trust approval delivers a queued batch and a single prompt',
  async () => {
    const folder = await mkdtemp(join(tmpdir(), 'hyper-grok-trust-deliver-'))
    const requests = join(folder, 'requests.jsonl')
    const release = join(folder, 'release')
    const executable = nodeStandIn(join(folder, 'grok'), {
      source: script('trust', requests, release)
    })
    const { models: _models, ...provider } = grok({
      clientName: 'test',
      dataDirectory: join(folder, 'data'),
      executable
    })
    const manager = await createSessionManager({
      dataDirectory: join(folder, 'data'),
      providers: [provider],
      ...(keeperBinary === null ? {} : { keeperBinary })
    })
    try {
      const { sessionId } = await manager.startSession({
        provider: 'grok-cli',
        folder,
        model: 'grok-4.7',
        prompt: 'Hello'
      })
      const session = { sessionId }
      await vi.waitFor(
        async () => {
          const view = await manager.getSession(session)
          expect(view.openNonBlockingApprovalIds).toEqual([expect.any(String)])
          expect(view.state).toBe('working')
        },
        { timeout: 15_000 }
      )
      expect(
        await manager.send({ ...session, commandId: 'one', prompt: 'one' })
      ).toBe('queued')
      expect(
        await manager.send({ ...session, commandId: 'two', prompt: 'two' })
      ).toBe('queued')
      await writeFile(release, '1')
      await vi.waitFor(
        async () => {
          const resolved = (await readEntries(manager, sessionId)).filter(
            entry => entry.type === 'message.resolved'
          )
          expect(resolved).toMatchObject([
            { messageId: 'one', outcome: 'delivered' },
            { messageId: 'two', outcome: 'delivered' }
          ])
        },
        { timeout: 15_000 }
      )
      const batched = (await promptsOf(requests)).find(prompt =>
        prompt.some(item => item.text === 'one')
      )
      expect(batched?.map(item => item.text)).toEqual(['one', 'two'])
      expect(
        await manager.send({ ...session, commandId: 'solo', prompt: 'solo' })
      ).toBe('queued')
      await vi.waitFor(
        async () => {
          expect(await readEntries(manager, sessionId)).toContainEqual(
            expect.objectContaining({
              type: 'message.resolved',
              messageId: 'solo',
              outcome: 'delivered'
            })
          )
          // Delivery can be visible before the end of its turn is applied.
          const view = await manager.getSession(session)
          expect(view.state).toBe('idle')
          expect(view.openApprovalIds).toEqual([])
          expect(view.openNonBlockingApprovalIds?.length).toBe(1)
        },
        { timeout: 15_000 }
      )
      expect(
        (await promptsOf(requests)).some(prompt =>
          prompt.some(item => item.text === 'solo')
        )
      ).toBe(true)
    } finally {
      await manager.close()
      await rm(folder, { recursive: true, force: true })
    }
  }
)

test.skipIf(keeperBinary === null)(
  'a blocking Grok approval still holds a queued batch',
  async () => {
    const folder = await mkdtemp(join(tmpdir(), 'hyper-grok-trust-hold-'))
    const requests = join(folder, 'requests.jsonl')
    const executable = nodeStandIn(join(folder, 'grok'), {
      source: script('block', requests, join(folder, 'release'))
    })
    const { models: _models, ...provider } = grok({
      clientName: 'test',
      dataDirectory: join(folder, 'data'),
      executable
    })
    const manager = await createSessionManager({
      dataDirectory: join(folder, 'data'),
      providers: [provider],
      ...(keeperBinary === null ? {} : { keeperBinary })
    })
    try {
      const { sessionId } = await manager.startSession({
        provider: 'grok-cli',
        folder,
        model: 'grok-4.7',
        prompt: 'Hello'
      })
      const session = { sessionId }
      await vi.waitFor(
        async () => {
          const view = await manager.getSession(session)
          expect(view.openApprovalIds ?? []).toHaveLength(1)
          expect(view.state).toBe('waiting')
        },
        { timeout: 15_000 }
      )
      expect(
        await manager.send({ ...session, commandId: 'one', prompt: 'one' })
      ).toBe('queued')
      expect(
        await manager.send({ ...session, commandId: 'two', prompt: 'two' })
      ).toBe('queued')
      await new Promise(resolve => setTimeout(resolve, 400))
      const entries = await readEntries(manager, sessionId)
      expect(
        entries.filter(entry => entry.type === 'message.resolved')
      ).toEqual([])
      const prompts = await promptsOf(requests)
      expect(prompts).toHaveLength(1)
      expect(prompts[0]?.some(item => item.text === 'one')).toBe(false)
      const view = await manager.getSession(session)
      expect(view.state).toBe('waiting')
      expect(view.openApprovalIds ?? []).toHaveLength(1)
    } finally {
      await manager.close()
      await rm(folder, { recursive: true, force: true })
    }
  }
)
