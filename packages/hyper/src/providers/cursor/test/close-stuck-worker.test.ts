import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { expect, inject, test, vi } from 'vitest'
import { createSessionManager, cursor } from '../../../index.js'
import { stdioChannel } from '../../../test/fake-keeper.js'
import { testAgentEnvironment, testTempRoot } from '../../../test/temp-root.js'

const keeperBinary = inject('hyperKeeperBinary')
// A worker that takes the request to end its work and never answers it.
const stuck = `
  const { writeFileSync } = require('node:fs');
  const reply = frame => console.log(JSON.stringify(frame));
  require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
    const frame = JSON.parse(line);
    if (frame.kind === 'open') reply({kind: 'opened', agentId: 'stuck'});
    else if (frame.kind === 'prompt') reply({kind: 'turn-finished', status: 'finished'});
    else if (frame.kind === 'end-work') writeFileSync('asked', String(process.pid));
  });
`

test.skipIf(keeperBinary === null)(
  'close() waits on a worker that never answers until its signal aborts, then stops it',
  async () => {
    if (keeperBinary === null) throw new Error('Keeper is unavailable.')
    const directory = await mkdtemp(join(testTempRoot(), 'hyper-stuck-close-'))
    const original = cursor({ clientName: 'Hyper' })
    original.configure?.({
      nodeBinary: process.execPath,
      report: () => undefined
    })
    const manager = await createSessionManager({
      dataDirectory: directory,
      keeperBinary,
      providers: [
        {
          ...original,
          models: {
            ...original.models,
            catalogue: async () => ({
              provider: original.id,
              plan: null,
              fetchedAt: 1,
              models: [
                {
                  id: 'fixture',
                  maker: 'Fixture',
                  family: null,
                  version: null,
                  displayName: 'Fixture',
                  contextWindow: null,
                  options: []
                }
              ]
            })
          },
          agent: {
            ...original.agent,
            launchSpec: () => ({
              command: process.execPath,
              args: ['-e', stuck],
              cwd: directory,
              env: testAgentEnvironment(),
              channels: [{ type: 'stdio', id: stdioChannel }]
            })
          }
        }
      ]
    })
    const controller = new AbortController()
    try {
      const session = { sessionId: 'stuck' }
      await manager.startSession({
        ...session,
        provider: original.id,
        model: 'fixture',
        folder: directory,
        prompt: 'first',
        commandId: 'first'
      })
      await vi.waitFor(async () => {
        const { turns } = await manager.readConversation(session)
        expect(turns.map(turn => turn.outcome)).toEqual(['completed'])
      })
      const agent = (await manager.getSession(session)).process?.pid
      expect(agent).toBeTypeOf('number')
      const closing = manager.close({ signal: controller.signal })
      await vi.waitFor(
        () => expect(existsSync(join(directory, 'asked'))).toBe(true),
        { timeout: 60_000 }
      )
      await expect(
        Promise.race([closing.then(() => 'closed'), delay(300, 'waiting')])
      ).resolves.toBe('waiting')
      controller.abort()
      await closing
      expect(() => process.kill(agent as number, 0)).toThrow()
    } finally {
      controller.abort()
      await manager.close().catch(() => undefined)
      await rm(directory, { recursive: true, force: true })
    }
  },
  120_000
)
