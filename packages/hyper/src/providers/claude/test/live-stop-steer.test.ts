import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test, vi } from 'vitest'
import type { SessionId } from '../../../events/values.js'
import { createKeeperHost } from '../../../host/host.js'
import { ClaudeEnvironment } from '../environment.js'
import { fixtureProvider } from './fixture-provider.js'
import { required } from './required.js'

test.skipIf(process.env['HYPER_CLAUDE_LIVE'] !== '1')(
  'Claude stops an accepted queued steer without showing it as read',
  async () => {
    const root = await mkdtemp('/tmp/hcss-')
    await mkdir(join(root, 'socket'))
    const bundle = fixtureProvider()
    const events: Array<Record<string, unknown>> = []
    const failures: unknown[] = []
    let sessionId: SessionId | undefined
    let cleaning = false
    let passed = false
    let steer: unknown
    const host = createKeeperHost({
      nodeBinary: process.execPath,
      directory: join(root, 'host'),
      socketRoot: join(root, 'socket'),
      keeperBinary: required(process.env['HYPER_KEEPER_BINARY']),
      providers: [bundle],
      onFailure(_id, failure) {
        failures.push(failure)
      },
      onExited(_id, exit) {
        if (!cleaning) failures.push(exit)
      },
      onCommit(id, batch) {
        for (const output of batch.display) events.push(output.event)
        // Steer once Claude is working: its text can arrive all at once, too late.
        for (const output of batch.raw)
          if (
            JSON.stringify(output.frame).includes('"status":"requesting"') &&
            steer === undefined
          ) {
            steer = 'pending'
            void host
              .send({
                sessionId: id,
                id: 'steer-1',
                command: {
                  type: 'steer',
                  text: 'Keep it short.\n\nNow say blue.'
                }
              })
              .then(
                result => {
                  steer = result
                  void host
                    .send({
                      sessionId: id,
                      id: 'stop-1',
                      command: { type: 'interrupt', reason: 'stop' }
                    })
                    .catch(error => failures.push(String(error)))
                },
                error => failures.push(String(error))
              )
          }
      }
    })
    try {
      expect((await host.attach({ lockTimeoutMs: 5000 })).failed).toEqual([])
      sessionId = await host.createSession({
        providerId: bundle.id,
        settings: {
          nodePath: process.execPath,
          workerPath: required(process.env['HYPER_CLAUDE_WORKER_PATH']),
          sdkDirectory: required(process.env['HYPER_CLAUDE_SDK_DIRECTORY']),
          pathToClaudeCodeExecutable: required(
            process.env['HYPER_CLAUDE_EXECUTABLE']
          ),
          folder: root,
          env: ClaudeEnvironment.base({ clientName: 'hyper-live-fixture' }),
          model: 'claude-haiku-5-5',
          settingSources: []
        },
        declaredTools: { hash: '', tools: [] }
      })
      await host.send({
        sessionId,
        id: 'first',
        command: {
          type: 'prompt',
          text: 'Count from 1 to 200, one number per line.'
        }
      })
      await vi.waitFor(
        () => {
          expect(failures).toEqual([])
          expect(steer).toMatchObject({ steer: 'accepted' })
          expect(
            events.some(
              event =>
                event['type'] === 'turn.completed' &&
                event['outcome'] === 'stopped'
            )
          ).toBe(true)
          expect(
            events.filter(
              event =>
                event['type'] === 'notice' &&
                String(event['message']).includes('follow-up reached Claude')
            )
          ).toHaveLength(1)
        },
        { timeout: 60_000 }
      )
      expect(
        events.filter(
          event =>
            event['type'] === 'message.user' && event['messageId'] === 'steer-1'
        )
      ).toHaveLength(0)
      const next = await host.send({
        sessionId,
        id: 'next',
        command: { type: 'prompt', text: 'Say hi.' }
      })
      expect(next.delivery).not.toBe('not-written')
      await vi.waitFor(
        () =>
          expect(
            events.some(
              event =>
                event['type'] === 'turn.completed' &&
                event['turnId'] === 'next' &&
                event['outcome'] === 'completed'
            )
          ).toBe(true),
        { timeout: 60_000 }
      )
      passed = true
    } finally {
      cleaning = true
      if (sessionId !== undefined)
        await host.stopAgent({ sessionId }).catch(() => {})
      await host.release().catch(() => {})
      if (passed) await rm(root, { recursive: true, force: true })
      else console.log(`Failed live record retained: ${root}`)
    }
  },
  90_000
)
