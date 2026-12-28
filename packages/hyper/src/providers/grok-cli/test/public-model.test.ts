import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, inject, test, vi } from 'vitest'
import { createSessionManager, type SharedEntry } from '../../../index.js'
import { catalogueSchema } from '../../catalogue.js'
import { grok } from '../index.js'
import { GrokModelId } from '../model-id.js'

const keeperBinary = inject('hyperKeeperBinary')

const permission = {
  id: 'permission',
  label: 'Permissions',
  role: 'permission' as const,
  kind: 'select' as const,
  default: 'full',
  apply: {
    when: 'start' as const,
    unset: 'send-default' as const,
    scope: 'server' as const
  },
  choices: [
    { id: 'supervised', label: 'Supervised' },
    { id: 'accept-edits', label: 'Auto-accept edits' },
    { id: 'auto', label: 'Auto' },
    { id: 'full', label: 'Full access' }
  ]
}

const model = (id: string) => ({
  id,
  maker: 'Grok',
  family: null,
  version: null,
  displayName: id,
  recommended: id === 'grok-4.7',
  contextWindow: { tokens: 256000, source: 'vendor' as const },
  options: [permission]
})

const catalogue = catalogueSchema.parse({
  provider: 'grok-cli',
  plan: null,
  fetchedAt: 1,
  defaultModelId: 'grok-4.7',
  models: [model('grok-4.7'), model('grok-4.5')]
})

const script = (log: string) => `#!${process.execPath}
const { appendFileSync } = require('node:fs')
const lines = require('node:readline').createInterface({ input: process.stdin })
const log = ${JSON.stringify(log)}
appendFileSync(log, 'argv ' + process.argv.slice(1).join(' ') + '\\n')
appendFileSync(log, 'pid ' + process.pid + '\\n')
lines.on('line', line => {
  const request = JSON.parse(line)
  if (request.method) appendFileSync(log, 'method ' + request.method + '\\n')
  if (request.method === 'session/prompt')
    appendFileSync(log, 'prompt ' + process.pid + '\\n')
  if (!Object.hasOwn(request, 'id')) return
  const reply = { jsonrpc: '2.0', id: request.id }
  if (request.method === 'session/set_model') {
    const modelId = request.params && request.params.modelId
    if (modelId === 'not-a-model') {
      reply.error = { code: -32602, message: 'Invalid params', data: 'unknown model id' }
    } else if (modelId === 'grok-4.5') {
      reply.error = { code: -32601, message: 'Method not found' }
    } else {
      reply.result = {}
    }
  } else if (request.method === 'session/new' || request.method === 'session/resume') {
    reply.result = { sessionId: 'vendor-1', models: { currentModelId: 'grok-4.7' } }
  } else if (request.method === 'session/prompt') {
    reply.result = { stopReason: 'end_turn' }
  } else {
    reply.result = { protocolVersion: 1 }
  }
  console.log(JSON.stringify(reply))
})
`

const logged = async (log: string) => (await readFile(log, 'utf8')).split('\n')

test.skipIf(keeperBinary === null)(
  'startSession forwards an unknown permission to Grok',
  async () => {
    const folder = await mkdtemp(join(tmpdir(), 'hyper-grok-perm-'))
    const executable = join(folder, 'grok')
    const log = join(folder, 'calls.txt')
    await writeFile(executable, script(log), { mode: 0o700 })
    const opened = grok({
      clientName: 'test',
      dataDirectory: join(folder, 'data'),
      executable
    })
    const manager = await createSessionManager({
      dataDirectory: join(folder, 'data'),
      providers: [
        {
          ...opened,
          models: {
            catalogue: async () => catalogue,
            parseModelId: GrokModelId.parse
          }
        }
      ],
      ...(keeperBinary === null ? {} : { keeperBinary })
    })
    try {
      await manager.startSession({
        sessionId: 'perm-refuse',
        provider: 'grok-cli',
        folder,
        model: 'grok-4.7',
        settings: { permission: 'not-a-mode' },
        commandId: 'prompt',
        text: 'Hi'
      })
      expect(await readFile(log, 'utf8')).toContain(
        '--permission-mode not-a-mode'
      )
    } finally {
      await manager.close()
      await rm(folder, { recursive: true, force: true })
    }
  },
  20_000
)

test.skipIf(keeperBinary === null)(
  'an unlisted model with an unknown permission reaches Grok',
  async () => {
    const folder = await mkdtemp(join(tmpdir(), 'hyper-grok-unlisted-'))
    const executable = join(folder, 'grok')
    const log = join(folder, 'calls.txt')
    await writeFile(executable, script(log), { mode: 0o700 })
    const opened = grok({
      clientName: 'test',
      dataDirectory: join(folder, 'data'),
      executable
    })
    const manager = await createSessionManager({
      dataDirectory: join(folder, 'data'),
      providers: [
        {
          ...opened,
          models: {
            catalogue: async () => catalogue,
            parseModelId: GrokModelId.parse
          }
        }
      ],
      ...(keeperBinary === null ? {} : { keeperBinary })
    })
    try {
      await expect(
        manager.startSession({
          sessionId: 'unlisted-perm',
          provider: 'grok-cli',
          folder,
          model: 'not-a-model',
          settings: { permission: 'not-a-mode' },
          commandId: 'prompt',
          text: 'Hi'
        })
      ).rejects.toMatchObject({
        message: expect.stringContaining('Invalid params')
      })
      expect(await readFile(log, 'utf8')).toContain(
        '--permission-mode not-a-mode'
      )
    } finally {
      await manager.close()
      await rm(folder, { recursive: true, force: true })
    }
  },
  20_000
)

const earlyFallbackScript = (log: string) => `#!${process.execPath}
const { appendFileSync } = require('node:fs')
const lines = require('node:readline').createInterface({ input: process.stdin })
const log = ${JSON.stringify(log)}
const say = value => console.log(JSON.stringify({ jsonrpc: '2.0', ...value }))
const update = (promptId, body) =>
  say({
    method: 'session/update',
    params: { sessionId: 'vendor-1', _meta: { promptId }, update: body }
  })
let first
lines.on('line', line => {
  const request = JSON.parse(line)
  if (request.method) appendFileSync(log, 'method ' + request.method + '\\n')
  if (!Object.hasOwn(request, 'id')) return
  if (request.method === 'session/prompt') {
    first = request.id
    say({
      method: '_x.ai/queue/changed',
      params: { sessionId: 'vendor-1', runningPromptId: 'original' }
    })
    return
  }
  if (request.method === '_x.ai/interject') {
    update('original', { sessionUpdate: 'turn_completed', stop_reason: 'end_turn' })
    say({ id: request.id, result: { status: 'queued' } })
    say({
      method: '_x.ai/session/interjection',
      params: { sessionId: 'vendor-1', text: request.params.text }
    })
    say({
      method: '_x.ai/queue/changed',
      params: {
        sessionId: 'vendor-1',
        runningPromptId: 'interject-fallback-real',
        runningText: request.params.text
      }
    })
    update('interject-fallback-real', {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'complete reply' }
    })
    update('interject-fallback-real', {
      sessionUpdate: 'turn_completed',
      stop_reason: 'end_turn'
    })
    say({
      id: first,
      result: { stopReason: 'end_turn', _meta: { promptId: 'original' } }
    })
    return
  }
  const reply = { jsonrpc: '2.0', id: request.id, result: { protocolVersion: 1 } }
  if (request.method === 'session/new' || request.method === 'session/resume') {
    reply.result = { sessionId: 'vendor-1', models: { currentModelId: 'grok-4.7' } }
  }
  console.log(JSON.stringify(reply))
})
`

test.skipIf(keeperBinary === null)(
  'a fallback that finishes before the prompt reply ends the session',
  async () => {
    const folder = await mkdtemp(join(tmpdir(), 'hyper-grok-early-turn-'))
    const executable = join(folder, 'grok')
    const log = join(folder, 'calls.txt')
    await writeFile(executable, earlyFallbackScript(log), { mode: 0o700 })
    const opened = grok({
      clientName: 'test',
      dataDirectory: join(folder, 'data'),
      executable
    })
    const manager = await createSessionManager({
      dataDirectory: join(folder, 'data'),
      providers: [
        {
          ...opened,
          models: {
            catalogue: async () => catalogue,
            parseModelId: GrokModelId.parse
          }
        }
      ],
      ...(keeperBinary === null ? {} : { keeperBinary })
    })
    try {
      await manager.startSession({
        sessionId: 'early-turn',
        provider: 'grok-cli',
        folder,
        model: 'grok-4.7',
        settings: { permission: 'full' },
        commandId: 'first',
        text: 'first'
      })
      await manager.send({
        queue: false,
        sessionId: 'early-turn',
        commandId: 'next',
        text: 'next'
      })
      let view = await manager.getSession({ sessionId: 'early-turn' })
      const entries: SharedEntry[] = []
      await vi.waitFor(async () => {
        view = await manager.getSession({ sessionId: 'early-turn' })
        entries.length = 0
        await manager.read({ sessionId: 'early-turn' }, entry => {
          entries.push(entry)
        })
        expect(
          entries.some(
            entry =>
              entry.type === 'text.completed' && entry.text === 'complete reply'
          ) && view.activeTurnId === null
        ).toBe(true)
      })
      expect(view.activeTurnId).toBeNull()
      expect(entries).toContainEqual(
        expect.objectContaining({
          type: 'text.completed',
          text: 'complete reply'
        })
      )
    } finally {
      await manager.close()
      await rm(folder, { recursive: true, force: true })
    }
  },
  30_000
)

const ownTurnBeforeModelScript = (log: string) => `#!${process.execPath}
const { appendFileSync } = require('node:fs')
const lines = require('node:readline').createInterface({ input: process.stdin })
const log = ${JSON.stringify(log)}
const say = value => console.log(JSON.stringify({ jsonrpc: '2.0', ...value }))
lines.on('line', line => {
  const request = JSON.parse(line)
  if (request.method) appendFileSync(log, 'method ' + request.method + '\\n')
  if (!Object.hasOwn(request, 'id')) return
  if (request.method === 'session/new') {
    say({
      id: request.id,
      result: { sessionId: 'vendor-1', models: { currentModelId: 'grok-4.7' } }
    })
    say({
      method: '_x.ai/queue/changed',
      params: { sessionId: 'vendor-1', runningPromptId: 'own-1' }
    })
    say({
      method: 'session/update',
      params: {
        sessionId: 'vendor-1',
        _meta: { promptId: 'own-1' },
        update: { sessionUpdate: 'turn_completed', stop_reason: 'end_turn' }
      }
    })
    return
  }
  const result =
    request.method === 'session/prompt' ? { stopReason: 'end_turn' } : {}
  say({ id: request.id, result })
})
`

test.skipIf(keeperBinary === null)(
  'a reattach waits for startup model confirmation',
  async () => {
    const folder = await mkdtemp(join(tmpdir(), 'hyper-grok-model-hold-'))
    const executable = join(folder, 'grok')
    const log = join(folder, 'calls.txt')
    await writeFile(
      executable,
      ownTurnBeforeModelScript(log).replace(
        '  const result =\n',
        "  if (request.method === 'session/set_model') return\n  const result =\n"
      ),
      { mode: 0o700 }
    )
    const dataDirectory = join(folder, 'data')
    const open = async () => {
      const provider = grok({
        clientName: 'test',
        dataDirectory,
        executable
      })
      return createSessionManager({
        dataDirectory,
        providers: [
          {
            ...provider,
            models: {
              catalogue: async () => catalogue,
              parseModelId: GrokModelId.parse
            }
          }
        ],
        ...(keeperBinary === null ? {} : { keeperBinary })
      })
    }
    const first = await open()
    let second: Awaited<ReturnType<typeof open>> | undefined
    try {
      await first.startSession({
        sessionId: 'hold-model',
        provider: 'grok-cli',
        folder,
        model: 'grok-4.5',
        commandId: 'empty',
        text: ''
      })
      await vi.waitFor(async () => {
        expect(await logged(log).catch(() => [] as string[])).toContain(
          'method session/set_model'
        )
      })
      await first.detach()
      second = await open()
      const send = second.send({
        sessionId: 'hold-model',
        commandId: 'next',
        text: 'Hi'
      })
      void send.catch(() => {})
      await Promise.race([
        send,
        new Promise(resolve => setTimeout(resolve, 500))
      ])
      expect(await logged(log)).not.toContain('method session/prompt')
    } finally {
      await second?.close()
      await first.close()
      await rm(folder, { recursive: true, force: true })
    }
  },
  30_000
)

// An older host wrote initialize with no mark. Drop the mark from the bytes
// this host journals, then reopen through the normal provider.

test.skipIf(keeperBinary === null)(
  'clearing speed does not restore the flattened fast value on relaunch',
  async () => {
    const folder = await mkdtemp(join(tmpdir(), 'hyper-grok-clear-speed-'))
    const executable = join(folder, 'grok')
    const log = join(folder, 'calls.txt')
    await writeFile(executable, script(log), { mode: 0o700 })
    const opened = grok({
      clientName: 'test',
      dataDirectory: join(folder, 'data'),
      executable
    })
    const manager = await createSessionManager({
      dataDirectory: join(folder, 'data'),
      keeperBinary: keeperBinary!,
      providers: [
        {
          ...opened,
          models: {
            catalogue: async () => catalogue,
            parseModelId: GrokModelId.parse
          }
        }
      ]
    })
    try {
      const session = await manager.startSession({
        provider: 'grok-cli',
        folder,
        model: 'grok-4.7',
        settings: { speed: 'fast' },
        commandId: 'first',
        text: 'Hi'
      })
      await vi.waitFor(async () => {
        const entries: SharedEntry[] = []
        await manager.read(session, entry => {
          entries.push(entry)
        })
        expect(entries.some(entry => entry.type === 'turn.completed')).toBe(
          true
        )
      })
      await manager.changeSelection({
        ...session,
        model: 'grok-4.7',
        settings: { speed: null }
      })
      await vi.waitFor(async () => {
        const lines = (await logged(log)).filter(line =>
          line.startsWith('argv ')
        )
        expect(lines.length).toBeGreaterThanOrEqual(2)
        expect(lines[0]).toContain('--model grok-4.7-fast')
        expect(lines.at(-1)).toContain('--model grok-4.7')
        expect(lines.at(-1)).not.toContain('--model grok-4.7-fast')
      })
    } finally {
      await manager.close()
      await rm(folder, { recursive: true, force: true })
    }
  }
)
