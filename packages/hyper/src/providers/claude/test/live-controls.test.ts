import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test, vi } from 'vitest'
import type { SessionId } from '../../../events/values.js'
import { createKeeperHost } from '../../../host/host.js'
import { ClaudeEnvironment } from '../environment.js'
import { fixtureProvider } from './fixture-provider.js'
import { required } from './required.js'

test.skipIf(process.env['HYPER_CLAUDE_LIVE'] !== '1')(
  'Claude changes model and permission mode',
  async () => {
    const root = await mkdtemp('/tmp/hcc-')
    await mkdir(join(root, 'socket'))
    const bundle = fixtureProvider()
    const events: Array<Record<string, unknown>> = []
    const controls: string[] = []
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
      onCommit(_id, batch) {
        for (const output of batch.display) events.push(output.event)
        for (const raw of batch.raw) {
          const frame = raw.frame
          if (
            frame !== null &&
            typeof frame === 'object' &&
            !Array.isArray(frame) &&
            frame['kind'] === 'control-result' &&
            typeof frame['id'] === 'string'
          )
            controls.push(frame['id'])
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
          settings: { permission: 'supervised' },
          settingSources: []
        },
        declaredTools: { hash: '', tools: [] }
      })
      await host.send({
        sessionId,
        id: 'change',
        command: {
          type: 'set-model',
          settings: {
            model: 'claude-sonnet-5-5',
            settings: { permission: 'accept-edits' }
          }
        }
      })
      await vi.waitFor(
        () => {
          expect(failures).toEqual([])
          expect(controls).toContain('model/change')
          expect(controls).toContain('permission/change')
        },
        { timeout: 30_000 }
      )
      await host.send({
        sessionId,
        id: 'first',
        command: { type: 'prompt', text: 'Say hi.' }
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
      expect(
        events.some(
          event =>
            event['type'] === 'usage' && event['model'] === 'claude-sonnet-5-5'
        )
      ).toBe(true)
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
