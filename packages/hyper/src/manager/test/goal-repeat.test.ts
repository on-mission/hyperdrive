import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, inject, test } from 'vitest'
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
// A stand-in Codex that answers a goal set with the goal and starts no turn.
const script = String.raw`
const fs = require('node:fs');
const lines = require('node:readline').createInterface({ input: process.stdin });
const say = message => process.stdout.write(JSON.stringify(message) + '\n');
lines.on('line', line => {
  const { id, method, params } = JSON.parse(line);
  const reply = result => say({ id, result });
  if (method === 'initialize') return reply({});
  if (method === 'thread/start') return reply({ thread: { id: 'thread' } });
  if (method !== 'thread/goal/set') return reply({});
  fs.appendFileSync('goals', JSON.stringify(params) + '\n');
  reply({ goal: { threadId: 'thread', objective: params.objective, status: 'active', tokenBudget: null, tokensUsed: 0, timeUsedSeconds: 0, createdAt: 1, updatedAt: 1 } });
});`

test.skipIf(binary === null)(
  'a goal call refused before anything was written is not settled: a repeat of its command id is a new attempt',
  async () => {
    if (binary === null) throw new Error('Keeper unavailable')
    const root = await mkdtemp(join(testTempRoot(), 'hyper-goal-repeat-'))
    const base = codex({ clientName: 'fixture', dataDirectory: root })
    // The driver refuses the first set, as a provider does when it can't
    // take one yet.
    let refusals = 1
    const encode = base.agent.driver.encode.bind(base.agent.driver)
    const manager = await createTestSessionManager({
      dataDirectory: join(root, 'data'),
      socketRoot: testSocketRoot(root),
      keeperBinary: binary,
      providers: [
        {
          ...base,
          agent: {
            ...base.agent,
            driver: {
              ...base.agent.driver,
              encode: (
                state: Parameters<typeof encode>[0],
                command: Parameters<typeof encode>[1],
                commandId: string
              ) => {
                if (command.type === 'set-goal' && refusals > 0) {
                  refusals--
                  return {
                    refused: { code: 'not-yet', message: 'Not yet.' }
                  }
                }
                return encode(state, command, commandId)
              }
            },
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
    try {
      await manager.startSession({
        sessionId: 'session',
        provider: 'codex',
        model: 'fixture',
        folder: root,
        prompt: ''
      })
      const input = { sessionId: 'session', commandId: 'goal', objective: 'x' }
      await expect(manager.setGoal(input)).rejects.toBeInstanceOf(HyperFailure)
      const set = await manager.setGoal(input)
      expect(set.goal?.status).toBe('active')
      // Settled now: the same command id returns that result, sending nothing.
      expect(await manager.setGoal(input)).toEqual(set)
      const sent = (await readFile(join(root, 'goals'), 'utf8')).trim()
      expect(sent.split('\n')).toHaveLength(1)
    } finally {
      await manager.close()
      await rm(root, { recursive: true, force: true })
    }
  }
)
