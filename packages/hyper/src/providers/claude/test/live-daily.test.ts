import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test, vi } from 'vitest'
import type { SessionId } from '../../../events/values.js'
import { createKeeperHost } from '../../../host/host.js'
import { DurableSessionStore } from '../../../host/session-store.js'
import { connectKeeper } from '../../../keeper/client.js'
import { ClaudeEnvironment } from '../environment.js'
import { fixtureProvider } from './fixture-provider.js'
import { required } from './required.js'

test.skipIf(process.env['HYPER_CLAUDE_LIVE'] !== '1')(
  'Claude daily basics and native resume through host API',
  async () => {
    const root = await mkdtemp('/tmp/hcd-')
    await mkdir(join(root, 'socket'), { mode: 0o700 })
    const bundle = fixtureProvider()
    const events: Array<Record<string, unknown>> = []
    const failures: unknown[] = []
    const statuses: string[] = []
    let approvals = 0
    let phase = 'first'
    let interruptSent = false
    let interruptResult: unknown
    let sessionId: SessionId | undefined
    let passed = false
    const host = createKeeperHost({
      nodeBinary: process.execPath,
      directory: join(root, 'host'),
      socketRoot: join(root, 'socket'),
      keeperBinary: join(
        process.cwd(),
        '../../keeper/target/debug/hyper-keeper'
      ),
      providers: [bundle],
      onFailure(_id, failure) {
        failures.push(failure)
      },
      onExited(_id, exit) {
        if (phase !== 'stopping' && phase !== 'cleanup') failures.push(exit)
      },
      onCommit(id, batch) {
        if (
          batch.resumeStatus !== undefined &&
          statuses.at(-1) !== batch.resumeStatus
        )
          statuses.push(batch.resumeStatus)
        for (const output of batch.display) {
          const event = output.event
          events.push({ ...event, phase })
          if (
            phase === 'interrupt' &&
            event.type === 'text.delta' &&
            !interruptSent
          ) {
            interruptSent = true
            void host
              .send({
                sessionId: id,
                id: 'interrupt',
                command: { type: 'interrupt', reason: 'stop' },
                owningTurnId: event['turnId'] as string
              })
              .then(
                result => {
                  interruptResult = result
                },
                error => failures.push(String(error))
              )
          }
        }
      },
      onRequest(id, request, what) {
        if (what.kind !== 'approval') return
        approvals += 1
        void host
          .send({
            sessionId: id,
            id: request,
            command: { type: 'answer', request, answer: 'approve-once' }
          })
          .catch(error => failures.push(String(error)))
      }
    })
    const wait = (predicate: () => boolean, timeout = 60_000) =>
      vi.waitFor(
        () => {
          expect(failures).toEqual([])
          expect(predicate()).toBe(true)
        },
        { timeout }
      )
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
          askTools: ['Bash'],
          settingSources: []
        },
        declaredTools: { tools: [], hash: '' }
      })
      const directory = join(root, 'host', 'sessions', sessionId)
      const first = await connectKeeper(directory)
      if (!first) throw new Error('Keeper missing')
      const original = await first.identify()
      first.close()
      await host.send({
        sessionId,
        id: 'first',
        command: {
          type: 'prompt',
          text: 'Remember code word pebble. Run `printf hi`, then say hi.'
        }
      })
      await wait(() =>
        events.some(
          event =>
            event['phase'] === 'first' && event['type'] === 'turn.completed'
        )
      )
      expect(approvals).toBe(1)
      const saved = DurableSessionStore.open(directory)
      const vendorId = saved.state().resume?.vendorSessionId
      saved.close()
      expect(vendorId).toBeTruthy()
      phase = 'interrupt'
      await host.send({
        sessionId,
        id: 'second',
        command: {
          type: 'prompt',
          text: 'Count from 1 to 100, one number per line.'
        }
      })
      await wait(() => interruptResult !== undefined, 30_000)
      await wait(
        () =>
          events.some(
            event =>
              event['phase'] === 'interrupt' &&
              event['type'] === 'turn.completed'
          ),
        30_000
      )
      expect(
        events.find(
          event =>
            event['phase'] === 'interrupt' && event['type'] === 'turn.completed'
        )?.['outcome']
      ).toBe('stopped')
      phase = 'stopping'
      expect(await host.stopAgent({ sessionId })).toEqual({ ok: true })
      expect(await host.restartAgent({ sessionId })).toEqual({ ok: true })
      const next = await connectKeeper(directory)
      if (!next) throw new Error('Restarted keeper missing')
      const replacement = await next.identify()
      next.close()
      expect(replacement.child?.pid).not.toBe(original.child?.pid)
      expect(statuses).toContain('pending-first-turn')
      phase = 'resumed'
      await host.send({
        sessionId,
        id: 'third',
        command: {
          type: 'prompt',
          text: 'What code word did I ask you to remember? Reply only with the word.'
        }
      })
      await wait(() =>
        events.some(
          event =>
            event['phase'] === 'resumed' && event['type'] === 'turn.completed'
        )
      )
      const answer = events
        .filter(
          event =>
            event['phase'] === 'resumed' && event['type'] === 'text.completed'
        )
        .map(event => String(event['text']))
        .join('')
      expect(answer.toLowerCase()).toContain('pebble')
      expect(statuses).toContain('confirmed')
      expect(failures).toEqual([])
      passed = true
    } finally {
      phase = 'cleanup'
      if (sessionId !== undefined)
        await host.stopAgent({ sessionId }).catch(() => {})
      await host.release().catch(() => {})
      if (passed) await rm(root, { recursive: true, force: true })
      else console.log(`Failed live record retained: ${root}`)
    }
  },
  180_000
)
