import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test, vi } from 'vitest'
import type { SessionId } from '../../../events/values.js'
import { createKeeperHost } from '../../../host/host.js'
import { ClaudeEnvironment } from '../environment.js'
import { fixtureProvider } from './fixture-provider.js'
import { required } from './required.js'

test.skipIf(process.env['HYPER_CLAUDE_LIVE'] !== '1').each(['question'])(
  'Claude live %s',
  async mode => {
    const root = await mkdtemp('/tmp/hcqp-')
    await mkdir(join(root, 'socket'))
    const bundle = fixtureProvider()
    const events: Array<Record<string, unknown>> = []
    const failures: unknown[] = []
    let sessionId: SessionId | undefined
    let questions = 0
    let passed = false
    let cleaning = false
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
      onCommit(_id, batch) {
        for (const output of batch.display) events.push(output.event)
      },
      onRequest(id, request, what) {
        if (what.kind === 'question') {
          questions++
          void host
            .send({
              sessionId: id,
              id: request,
              command: {
                type: 'reply',
                request,
                reply: { answers: { '1': { text: 'Blue' } }, text: 'Blue' }
              }
            })
            .catch(error => failures.push(String(error)))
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
          settings:
            mode === 'plan'
              ? { permission: 'supervised', interaction: 'plan' }
              : { permission: 'supervised' },
          settingSources: []
        },
        declaredTools: { tools: [], hash: '' }
      })
      await host.send({
        sessionId,
        id: 'first',
        command: {
          type: 'prompt',
          text:
            mode === 'question'
              ? 'Use AskUserQuestion to ask my favorite color, offering Blue and Red. Then say my answer.'
              : 'Create a short plan to say hi, then use ExitPlanMode to present it.'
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
      if (mode === 'question') {
        expect(
          events.some(
            event =>
              event['type'] === 'usage' && event['model'] === 'claude-haiku-5-5'
          )
        ).toBe(true)
        expect(questions).toBe(1)
        expect(
          events.some(
            event =>
              event['type'] === 'question.answered' && event['text'] === 'Blue'
          )
        ).toBe(true)
      } else expect(events.some(event => event['type'] === 'plan')).toBe(true)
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
