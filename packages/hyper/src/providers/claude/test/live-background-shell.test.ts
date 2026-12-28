import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test, vi } from 'vitest'
import type { SessionId } from '../../../events/values.js'
import { createKeeperHost } from '../../../host/host.js'
import { ClaudeEnvironment } from '../environment.js'
import { fixtureProvider } from './fixture-provider.js'
import { required } from './required.js'

test.skipIf(process.env['HYPER_CLAUDE_LIVE'] !== '1')(
  'Claude reports a background shell task',
  async () => {
    const root = await mkdtemp('/tmp/hcbs-')
    await mkdir(join(root, 'socket'))
    const bundle = fixtureProvider()
    const events: Array<Record<string, unknown>> = []
    const taskTypes: string[] = []
    const failures: unknown[] = []
    let sessionId: SessionId | undefined
    let cleaning = false
    let passed = false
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
      onRequest(id, request, what) {
        if (what.kind === 'approval')
          void host
            .send({
              sessionId: id,
              id: request,
              command: { type: 'answer', request, answer: 'approve-once' }
            })
            .catch(error => failures.push(String(error)))
      },
      onCommit(_id, batch) {
        for (const output of batch.display) events.push(output.event)
        for (const output of batch.raw) {
          const frame = output.frame
          if (
            frame !== null &&
            typeof frame === 'object' &&
            !Array.isArray(frame)
          ) {
            const message = frame['message']
            if (
              message !== null &&
              typeof message === 'object' &&
              !Array.isArray(message) &&
              message['subtype'] === 'task_started' &&
              typeof message['task_type'] === 'string'
            )
              taskTypes.push(message['task_type'])
          }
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
          settingSources: [],
          settings: { permission: 'supervised' },
          askTools: ['Bash']
        },
        declaredTools: { hash: '', tools: [] }
      })
      await host.send({
        sessionId,
        id: 'first',
        command: {
          type: 'prompt',
          text: 'Use Bash with run_in_background true to run `sleep 5; printf hi`. Say done immediately.'
        }
      })
      await vi.waitFor(
        () => {
          expect(failures).toEqual([])
          expect(events.some(event => event['type'] === 'turn.completed')).toBe(
            true
          )
        },
        { timeout: 60_000 }
      )
      expect(events.some(event => event['type'] === 'helper.started')).toBe(
        true
      )
      expect(taskTypes).toContain('local_bash')
      await vi.waitFor(
        () =>
          expect(
            events.some(event => event['type'] === 'helper.completed')
          ).toBe(true),
        { timeout: 30_000 }
      )
      expect(
        events.findIndex(event => event['type'] === 'helper.completed')
      ).toBeGreaterThan(
        events.findIndex(event => event['type'] === 'turn.completed')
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
