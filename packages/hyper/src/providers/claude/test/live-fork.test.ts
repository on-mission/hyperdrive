import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test, vi } from 'vitest'
import type { SessionId } from '../../../events/values.js'
import { createKeeperHost } from '../../../host/host.js'
import { DurableSessionStore } from '../../../host/session-store.js'
import { ClaudeEnvironment } from '../environment.js'
import { fixtureProvider } from './fixture-provider.js'
import { required } from './required.js'

test.skipIf(process.env['HYPER_CLAUDE_LIVE'] !== '1')(
  'Claude SDK forks latest and through a finished turn',
  async () => {
    const root = await mkdtemp('/tmp/hcf-')
    await mkdir(join(root, 'socket'))
    const bundle = fixtureProvider()
    const events: Array<Record<string, unknown>> = []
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
        id: 'turn-1',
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
      const store = DurableSessionStore.open(
        join(root, 'host', 'sessions', sessionId)
      )
      const incarnation = store.definition.incarnation
      const parent = store.state().resume?.vendorSessionId
      store.close()
      const expected = {
        incarnation,
        historyRevision: host.readHistory({ sessionId }).historyRevision
      }
      const latest = await host.forkConversation({
        sessionId,
        operationId: 'latest',
        expected,
        point: { kind: 'latest' }
      })
      const nextExpected = {
        incarnation,
        historyRevision: host.readHistory({ sessionId }).historyRevision
      }
      const through = await host.forkConversation({
        sessionId,
        operationId: 'through',
        expected: nextExpected,
        point: { kind: 'through-turn', turnId: 'turn-1' }
      })
      expect(latest, JSON.stringify(latest)).toHaveProperty(
        'resume.vendorSessionId'
      )
      expect(through, JSON.stringify(through)).toHaveProperty(
        'resume.vendorSessionId'
      )
      if (!('resume' in latest) || !('resume' in through))
        throw new Error('Fork was refused')
      expect(latest.resume.vendorSessionId).not.toBe(parent)
      expect(through.resume.vendorSessionId).not.toBe(parent)
      expect(latest.resume.vendorSessionId).not.toBe(
        through.resume.vendorSessionId
      )
      passed = true
    } finally {
      cleaning = true
      try {
        await host.stopAll()
        expect(await readdir(join(root, 'socket'))).toEqual([])
      } finally {
        await host.release()
        if (passed) await rm(root, { recursive: true, force: true })
        else console.log(`Failed live record retained: ${root}`)
      }
    }
  },
  90_000
)
