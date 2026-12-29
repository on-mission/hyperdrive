import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, inject, test, vi } from 'vitest'
import type { PublicEntry } from '../../events/schema.js'
import { catalogueSchema } from '../../providers/catalogue.js'
import { codex } from '../../providers/codex/index.js'
import { createTestSessionManager } from '../../test/session-manager.js'
import {
  testAgentEnvironment,
  testSocketRoot,
  testTempRoot
} from '../../test/temp-root.js'

const binary = inject('hyperKeeperBinary')
const script = String.raw`
const fs = require('node:fs');
const lines = require('node:readline').createInterface({ input: process.stdin });
const say = message => process.stdout.write(JSON.stringify(message) + '\n');
lines.on('line', line => {
  const { id, method, params } = JSON.parse(line);
  const reply = result => say({ id, result });
  if (method === 'initialize') return reply({});
  if (method === 'thread/start') return reply({ thread: { id: 'thread' } });
  if (method !== 'turn/start') return reply({});
  fs.appendFileSync('turns', JSON.stringify(params.input) + '\n');
  reply({ turn: { id, status: 'inProgress' } });
  say({ method: 'turn/started', params: { threadId: 'thread', turn: { id, status: 'inProgress' } } });
  const finish = () => say({ method: 'turn/completed', params: { threadId: 'thread', turn: { id, status: 'completed' } } });
  if (params.input[0].text !== 'warm up') return finish();
  const gate = setInterval(() => {
    if (!fs.existsSync('release')) return;
    clearInterval(gate);
    finish();
  }, 5);
});`

test.skipIf(binary === null)(
  'one Codex start carries three queued messages with separate receipts',
  async () => {
    if (binary === null) throw new Error('Keeper unavailable')
    const root = await mkdtemp(join(testTempRoot(), 'hyper-queued-batch-'))
    const base = codex({ clientName: 'fixture', dataDirectory: root })
    const manager = await createTestSessionManager({
      dataDirectory: join(root, 'data'),
      socketRoot: testSocketRoot(root),
      keeperBinary: binary,
      providers: [
        {
          ...base,
          agent: {
            ...base.agent,
            launchSpec: () => ({
              command: process.execPath,
              args: ['-e', script],
              cwd: root,
              env: testAgentEnvironment(),
              channels: [{ id: 'stdio', type: 'stdio' }]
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
                    maker: 'Test',
                    displayName: 'Fixture',
                    family: null,
                    version: null,
                    recommended: true,
                    contextWindow: null,
                    options: []
                  }
                ]
              })
          }
        }
      ]
    })
    const session = { sessionId: 'session' }
    try {
      await manager.startSession({
        ...session,
        provider: 'codex',
        model: 'fixture',
        folder: root,
        prompt: 'warm up',
        commandId: 'warm'
      })
      const image = { data: 'eA==', mediaType: 'image/png' }
      const text = '  one\n'
      const metadata = { tag: 1 }
      const messages: readonly Omit<
        Parameters<typeof manager.send>[0],
        'sessionId'
      >[] = [
        { commandId: 'one', prompt: text, metadata },
        { commandId: 'two', prompt: 'two', images: [image] },
        { commandId: 'three', prompt: 'three', role: 'user' }
      ]
      for (const message of messages)
        expect(await manager.send({ ...session, ...message })).toBe('queued')

      await writeFile(join(root, 'release'), '')
      const history = await vi.waitFor(async () => {
        const entries: PublicEntry[] = []
        await manager.read(session, entry => {
          entries.push(entry)
        })
        expect(
          entries.filter(entry => entry.type === 'message.resolved')
        ).toMatchObject([
          { messageId: 'one', outcome: 'delivered' },
          { messageId: 'two', outcome: 'delivered' },
          { messageId: 'three', outcome: 'delivered' }
        ])
        return entries
      })
      const turns = (await readFile(join(root, 'turns'), 'utf8'))
        .trim()
        .split('\n')
      expect(turns).toHaveLength(2)
      expect(turns[1]).toBe(
        JSON.stringify([
          { type: 'text', text, text_elements: [] },
          { type: 'text', text: 'two', text_elements: [] },
          { type: 'image', url: 'data:image/png;base64,eA==' },
          { type: 'text', text: 'three', text_elements: [] }
        ])
      )
      const users = history.filter(entry => entry.type === 'message.user')
      expect(users.slice(1)).toMatchObject([
        { messageId: 'one', text, metadata },
        { messageId: 'two', text: 'two', images: [image] },
        { messageId: 'three', text: 'three' }
      ])
      expect(new Set(users.slice(1).map(entry => entry.turnId)).size).toBe(1)
      expect(users[1]?.turnId).toBeDefined()
    } finally {
      await manager.close()
      await rm(root, { recursive: true, force: true })
    }
  }
)
