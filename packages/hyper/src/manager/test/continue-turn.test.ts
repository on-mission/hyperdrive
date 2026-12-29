import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, inject, test, vi } from 'vitest'
import type { PublicEntry } from '../../events/schema.js'
import { HyperFailure } from '../../failure.js'
import { catalogueSchema } from '../../providers/catalogue.js'
import { codex } from '../../providers/codex/index.js'
import { createTestSessionManager } from '../../test/session-manager.js'
import {
  testAgentEnvironment,
  testSocketRoot,
  testTempRoot
} from '../../test/temp-root.js'

const binary = inject('hyperKeeperBinary')
// A stand-in Codex: a turn runs until it is interrupted or its release file
// exists. A turn with no input waits for `release-continue`.
const script = String.raw`
const fs = require('node:fs');
const lines = require('node:readline').createInterface({ input: process.stdin });
const say = message => process.stdout.write(JSON.stringify(message) + '\n');
let running = null;
const end = (turn, status) => {
  if (running?.id !== turn) return;
  clearInterval(running.gate);
  running = null;
  say({ method: 'turn/completed', params: { threadId: 'thread', turn: { id: turn, status } } });
};
lines.on('line', line => {
  const { id, method, params } = JSON.parse(line);
  const reply = result => say({ id, result });
  if (method === 'initialize') return reply({});
  if (method === 'thread/start') return reply({ thread: { id: 'thread' } });
  if (method === 'turn/interrupt') {
    reply({});
    return end(params.turnId, 'interrupted');
  }
  if (method !== 'turn/start') return reply({});
  fs.appendFileSync('turns', JSON.stringify(params.input) + '\n');
  reply({ turn: { id, status: 'inProgress' } });
  say({ method: 'turn/started', params: { threadId: 'thread', turn: { id, status: 'inProgress' } } });
  const file = params.input.length === 0 ? 'release-continue' : 'release';
  if (params.input[0]?.text === 'waiting') {
    running = { id };
    return end(id, 'completed');
  }
  running = { id, gate: setInterval(() => { if (fs.existsSync(file)) end(id, 'completed'); }, 5) };
});`

test.skipIf(binary === null)(
  'continueTurn starts a turn with no message, then lets go of the Stop hold',
  async () => {
    if (binary === null) throw new Error('Keeper unavailable')
    const root = await mkdtemp(join(testTempRoot(), 'hyper-continue-'))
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
    const history = async () => {
      const entries: PublicEntry[] = []
      await manager.read(session, entry => {
        entries.push(entry)
      })
      return entries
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
      // A running turn is not continued.
      await expect(
        manager.continueTurn({ ...session, commandId: 'early' })
      ).rejects.toMatchObject({ kind: 'invalid-request' })
      expect(
        await manager.send({
          ...session,
          commandId: 'waiting',
          prompt: 'waiting'
        })
      ).toBe('queued')
      expect(await manager.stop({ ...session, commandId: 'stop' })).toBe(
        'stopped'
      )
      expect((await manager.getSession(session)).queueHold).toBe('stopped')

      const input = { ...session, commandId: 'continue' }
      expect(await manager.continueTurn(input)).toBe('started')
      // The continue went out alone, ahead of the waiting message.
      expect(await turns()).toEqual([
        JSON.stringify([{ type: 'text', text: 'work', text_elements: [] }]),
        '[]'
      ])
      expect((await manager.getSession(session)).queueHold).toBeNull()
      expect(await manager.continueTurn(input)).toBe('started')

      await writeFile(join(root, 'release-continue'), '')
      const entries = await vi.waitFor(async () => {
        const all = await history()
        expect(
          all.filter(entry => entry.type === 'message.resolved')
        ).toMatchObject([{ messageId: 'waiting', outcome: 'delivered' }])
        expect(
          all.filter(entry => entry.type === 'turn.completed')
        ).toHaveLength(3)
        return all
      })
      expect((await turns())[2]).toBe(
        JSON.stringify([{ type: 'text', text: 'waiting', text_elements: [] }])
      )
      const [first, second, third] = entries.filter(
        entry => entry.type === 'turn.started'
      )
      expect(first?.startedBy).toBeUndefined()
      expect(second?.startedBy).toEqual({
        kind: 'continue',
        turnId: first?.turnId
      })
      expect(third?.startedBy).toBeUndefined()
      expect(
        entries
          .filter(entry => entry.type === 'message.user')
          .map(entry => entry.messageId)
      ).toEqual(['work', 'waiting'])

      // Codex's rule: nothing is continued after a completed turn.
      const refused = await manager
        .continueTurn({ ...session, commandId: 'again' })
        .catch(error => error)
      expect(refused).toBeInstanceOf(HyperFailure)
      expect(refused).toMatchObject({ kind: 'invalid-request' })
      expect(await turns()).toHaveLength(3)
    } finally {
      await manager.close()
      await rm(root, { recursive: true, force: true })
    }
  }
)
