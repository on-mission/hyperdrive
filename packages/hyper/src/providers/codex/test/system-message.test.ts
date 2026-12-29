import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, inject, test, vi } from 'vitest'
import type { PublicEntry } from '../../../events/schema.js'
import type { SessionId } from '../../../events/values.js'
import type { Incarnation } from '../../../keeper/record.js'
import { createSessionManagerForKeeper } from '../../../manager/index.js'
import {
  testAgentEnvironment,
  testSocketRoot,
  testTempRoot
} from '../../../test/temp-root.js'
import { catalogueSchema } from '../../catalogue.js'
import { codex } from '../index.js'

const incarnation = 'system-message-fixture' as Incarnation

const setup = () => {
  const provider = codex({ clientName: 'Hyper' })
  const { state } = provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'continue',
    folder: '/',
    settings: {},
    tools: { hash: '', tools: [] },
    sessionId: 'session' as SessionId,
    incarnation,
    body: {
      thread: 'thread',
      settings: { model: 'gpt-6-luna', sandbox: 'read-only' }
    }
  })
  const encode = (
    command: Parameters<typeof provider.agent.driver.encode>[1],
    commandId: string
  ) => {
    const writes = provider.agent.driver.encode(state, command, commandId)
    if (!Array.isArray(writes)) return writes
    const [write] = writes
    if (write === undefined || !('bytes' in write))
      throw new Error('no frame written')
    return JSON.parse(Buffer.from(write.bytes).toString()).params
  }
  return { provider, state, encode }
}

test('a system message is a developer message through additionalContext, keyed by its own id', () => {
  const { encode } = setup()
  const params = encode(
    { type: 'prompt', text: 'Answer in French.', role: 'system' },
    'cmd-1'
  )
  expect(params.input).toEqual([])
  expect(params.additionalContext).toEqual({
    'cmd-1': { value: 'Answer in French.', kind: 'application' }
  })
})

test('a lone system message sends the pending handoff as its input', () => {
  const { encode } = setup()
  const params = encode(
    {
      type: 'prompt',
      text: 'Answer in French.',
      role: 'system',
      context: 'The handoff.'
    },
    'cmd-1'
  )
  expect(params.input).toEqual([
    { type: 'text', text: 'The handoff.', text_elements: [] }
  ])
  expect(params.additionalContext).toEqual({
    'cmd-1': { value: 'Answer in French.', kind: 'application' }
  })
})

test('in a batch, user messages stay input and system messages become context, each under its id', () => {
  const { encode } = setup()
  const params = encode(
    {
      type: 'prompt-batch',
      messages: [
        { messageId: 'm1', text: 'First, from the user.' },
        { messageId: 'm2', text: 'A rule.', role: 'system' },
        { messageId: 'm3', text: 'Another rule.', role: 'system' }
      ]
    },
    'cmd-2'
  )
  expect(params.input).toEqual([
    { type: 'text', text: 'First, from the user.', text_elements: [] }
  ])
  expect(params.additionalContext).toEqual({
    m2: { value: 'A rule.', kind: 'application' },
    m3: { value: 'Another rule.', kind: 'application' }
  })
})

test('a user prompt sends no additionalContext, so the set Codex holds is kept', () => {
  const { encode } = setup()
  const params = encode({ type: 'prompt', text: 'Hello.' }, 'cmd-3')
  expect(params.additionalContext).toBeUndefined()
})

test('Codex refuses a steer with no user input, so a system steer is refused as unsupported', () => {
  const { state, encode } = setup()
  state.turn = 'turn'
  expect(
    encode({ type: 'steer', text: 'A rule.', role: 'system' }, 'cmd-4')
  ).toMatchObject({
    refused: {
      code: 'codex-system-steer',
      kind: 'unsupported-by-provider',
      capability: 'messageRoles'
    }
  })
})

test('a system message with images is refused: Codex takes context as text only', () => {
  const { encode } = setup()
  expect(
    encode(
      {
        type: 'prompt',
        text: 'See this.',
        role: 'system',
        images: [{ path: '/tmp/x.png' }]
      },
      'cmd-5'
    )
  ).toMatchObject({ refused: { kind: 'unsupported-by-provider' } })
})

const binary = inject('hyperKeeperBinary')
test.skipIf(binary === null)(
  'send() refuses a system message with images before anything is recorded',
  async () => {
    if (binary === null) throw new Error('Keeper unavailable')
    const root = await mkdtemp(join(testTempRoot(), 'hyper-system-images-'))
    const script = `const rl=require('node:readline').createInterface({input:process.stdin});const say=x=>process.stdout.write(JSON.stringify(x)+'\\n');rl.on('line',line=>{const x=JSON.parse(line);if(x.method==='initialize')say({id:x.id,result:{}});if(x.method==='account/rateLimits/read')say({id:x.id,result:{rateLimits:null}});if(x.method==='thread/start')say({id:x.id,result:{thread:{id:'thread'}}});if(x.method==='turn/start')require('node:fs').appendFileSync('prompts','prompt\\n')});`
    const base = codex({ clientName: 'fixture', dataDirectory: root })
    const provider = {
      ...base,
      agent: {
        ...base.agent,
        launchSpec: () => ({
          command: process.execPath,
          args: ['-e', script],
          cwd: root,
          env: testAgentEnvironment(),
          channels: [{ type: 'stdio' as const, id: 'stdio' as const }]
        })
      },
      models: {
        ...base.models,
        catalogue: async () =>
          catalogueSchema.parse({
            provider: 'codex',
            plan: null,
            fetchedAt: 1,
            models: [
              {
                id: 'fixture',
                maker: 'test',
                family: null,
                version: null,
                displayName: 'Fixture',
                recommended: true,
                contextWindow: null,
                options: []
              }
            ]
          })
      }
    }
    const manager = await createSessionManagerForKeeper({
      nodeBinary: process.execPath,
      dataDirectory: join(root, 'data'),
      socketRoot: testSocketRoot(root),
      keeperBinary: binary,
      providers: [provider]
    })
    const session = { sessionId: 'system-images' }
    const read = async () => {
      const rows: PublicEntry[] = []
      await manager.read(session, row => {
        rows.push(row)
      })
      return rows
    }
    try {
      await manager.startSession({
        ...session,
        provider: 'codex',
        model: 'fixture',
        folder: root,
        prompt: ''
      })
      const before = await read()
      await expect(
        manager.send({
          ...session,
          role: 'system',
          prompt: 'See this.',
          images: [{ path: join(root, 'x.png') }]
        })
      ).rejects.toMatchObject({
        kind: 'unsupported-by-provider',
        capability: 'images'
      })
      expect(await read()).toEqual(before)
      // The store writes `kind`; every way out calls it `role`.
      const followed: PublicEntry[] = []
      const unsubscribe = await manager.subscribe(
        { ...session, after: null },
        entry => {
          followed.push(entry)
        }
      )
      await manager.send({ ...session, role: 'system', prompt: 'A rule.' })
      const queued = { type: 'message.queued', text: 'A rule.', role: 'system' }
      await vi.waitFor(() =>
        expect(followed).toContainEqual(expect.objectContaining(queued))
      )
      unsubscribe()
      const row = (await read()).find(entry => entry.type === 'message.queued')
      expect(row).toMatchObject(queued)
      expect(row).not.toHaveProperty('kind')
    } finally {
      await manager.close().catch(() => undefined)
      await rm(root, { recursive: true, force: true })
    }
  },
  15000
)
