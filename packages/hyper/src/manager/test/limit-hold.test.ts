import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, inject, test, vi } from 'vitest'
import type { SharedEntry } from '../../events/schema.js'
import { catalogueSchema } from '../../providers/catalogue.js'
import { codex } from '../../providers/codex/index.js'
import { createTestSessionManager } from '../../test/session-manager.js'
import {
  testAgentEnvironment,
  testSocketRoot,
  testTempRoot
} from '../../test/temp-root.js'

const binary = inject('hyperKeeperBinary')
// A stand-in Codex out of quota: the first turn waits for its release file,
// and every turn fails with `usageLimitExceeded`.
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
  fs.appendFileSync('turns', JSON.stringify(params.input.map(item => item.text)) + '\n');
  reply({ turn: { id, status: 'inProgress' } });
  say({ method: 'turn/started', params: { threadId: 'thread', turn: { id, status: 'inProgress' } } });
  const error = { message: "You've hit your usage limit. Try again at 3:37 PM.", codexErrorInfo: 'usageLimitExceeded', additionalDetails: null };
  const fail = () => {
    say({ method: 'error', params: { threadId: 'thread', turnId: id, willRetry: false, error } });
    say({ method: 'turn/completed', params: { threadId: 'thread', turn: { id, status: 'failed', error } } });
  };
  if (params.input[0].text !== 'work') return fail();
  const gate = setInterval(() => {
    if (!fs.existsSync('release')) return;
    clearInterval(gate);
    fail();
  }, 5);
});`

test.skipIf(binary === null)(
  'a turn that ends at a usage limit holds the waiting messages',
  async () => {
    if (binary === null) throw new Error('Keeper unavailable')
    const root = await mkdtemp(join(testTempRoot(), 'hyper-limit-hold-'))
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
    const failedTurns = async () => {
      const entries: SharedEntry[] = []
      await manager.read(session, entry => {
        entries.push(entry)
      })
      return entries.filter(
        entry => entry.type === 'turn.completed' && entry.outcome === 'failed'
      )
    }
    const turns = async () =>
      (await readFile(join(root, 'turns'), 'utf8')).trim().split('\n')
    try {
      await manager.startSession({
        ...session,
        provider: 'codex',
        model: 'fixture',
        folder: root,
        prompt: 'work',
        commandId: 'work'
      })
      await vi.waitFor(async () =>
        expect((await manager.getSession(session)).activeTurnId).not.toBeNull()
      )
      for (const text of ['one', 'two'])
        expect(
          await manager.send({ ...session, commandId: text, prompt: text })
        ).toBe('queued')
      await writeFile(join(root, 'release'), '')
      await vi.waitFor(async () =>
        expect(await failedTurns()).toMatchObject([
          {
            failure: { kind: 'limit-reached', vendorCode: 'usageLimitExceeded' }
          }
        ])
      )
      const held = await manager.getSession(session)
      expect(held.activeTurnId).toBeNull()
      expect(held.queueHold).toBe('opened')
      expect(await turns()).toEqual(['["work"]'])

      // The consumer's call sends them, together, into the next turn.
      await manager.releaseQueue({ ...session, commandId: 'release' })
      await vi.waitFor(async () => expect(await failedTurns()).toHaveLength(2))
      expect(await turns()).toEqual(['["work"]', '["one","two"]'])
      expect((await manager.getSession(session)).queueHold).toBeNull()
    } finally {
      await manager.close()
      await rm(root, { recursive: true, force: true })
    }
  }
)
