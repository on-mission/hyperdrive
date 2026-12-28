import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test, vi } from 'vitest'
import type { SessionId } from '../../../events/values.js'
import { createKeeperHost } from '../../../host/host.js'
import { DurableSessionStore } from '../../../host/session-store.js'
import { connectKeeper } from '../../../keeper/client.js'
import { fixtureProvider } from './fixture-provider.js'
import { liveApproval } from './live-choice.js'
import { codexTestExecutable } from './test-executable.js'

test.skipIf(process.env['HYPER_CODEX_LIVE'] !== '1')(
  'daily basics and native resume through host API',
  async () => {
    const root = await mkdtemp('/tmp/hxd-')
    await mkdir(join(root, 'socket'), { mode: 0o700 })
    const bundle = fixtureProvider()
    const env = Object.fromEntries(
      ['HOME', 'PATH', 'TMPDIR', 'CODEX_HOME'].flatMap(key =>
        process.env[key] === undefined ? [] : [[key, process.env[key]!]]
      )
    )
    const events: Array<Record<string, unknown>> = []
    const failures: unknown[] = []
    let approvals = 0
    let missingPlainChoice = false
    const marker = `hi-${randomUUID()}`
    let phase = 'first'
    let interruptSent = false
    let interruptResult: unknown
    let sessionId: SessionId | undefined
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
      onCommit(id, batch) {
        for (const output of batch.display) {
          const event = output.event
          events.push({ ...event, phase })
          if (
            phase.startsWith('interrupt-') &&
            event.type === 'text.delta' &&
            !interruptSent
          ) {
            interruptSent = true
            void host
              .send({
                sessionId: id,
                id: 'interrupt-stop',
                command: { type: 'interrupt', reason: 'stop' },
                owningTurnId: event['turnId'] as string
              })
              .then(
                result => {
                  interruptResult = result
                },
                error => {
                  failures.push(String(error))
                }
              )
          }
        }
      },
      onRequest(id, request, what) {
        if (what.kind !== 'approval') return
        approvals += 1
        const choice = liveApproval(what.subject)
        if (choice === null) {
          missingPlainChoice = true
          return
        }
        void host
          .send({
            sessionId: id,
            id: request,
            command: { type: 'answer', request, answer: choice.id }
          })
          .catch(error => failures.push(String(error)))
      }
    })
    try {
      expect((await host.attach({ lockTimeoutMs: 5000 })).failed).toEqual([])
      sessionId = await host.createSession({
        providerId: bundle.id,
        settings: {
          executablePath: codexTestExecutable(),
          folder: root,
          env,
          model: 'gpt-6.1-terra',
          settings: { permission: 'supervised' },
          appendSystemPrompt:
            'Only follow the small request. Do not read files or use unrelated tools.'
        },
        declaredTools: { tools: [], hash: '' }
      })
      const directory = join(root, 'host', 'sessions', sessionId)
      const firstKeeper = await connectKeeper(directory)
      if (firstKeeper === null) throw new Error('Keeper missing')
      const original = await firstKeeper.identify()
      firstKeeper.close()
      await vi.waitFor(
        () => {
          const store = DurableSessionStore.open(directory)
          try {
            expect(store.state().resume?.vendorSessionId).toBeTruthy()
          } finally {
            store.close()
          }
        },
        { timeout: 20_000 }
      )
      const oldStore = DurableSessionStore.open(directory)
      const thread = oldStore.state().resume!.vendorSessionId
      oldStore.close()
      await host.send({
        sessionId,
        id: 'first',
        command: {
          type: 'prompt',
          text: `Remember the code word pebble. Run exactly echo ${marker}, then say hi.`
        }
      })
      await vi.waitFor(
        () =>
          expect(
            events.some(
              event =>
                (event['phase'] === 'first' &&
                  event['type'] === 'turn.completed') ||
                missingPlainChoice
            )
          ).toBe(true),
        { timeout: 60_000 }
      )
      if (missingPlainChoice)
        throw new Error('Codex did not offer plain accept.')
      expect(approvals).toBe(1)
      expect(
        events.some(
          event =>
            event['type'] === 'tool.completed' &&
            String(event['output']).includes(marker)
        )
      ).toBe(true)
      interruptSent = false
      interruptResult = undefined
      phase = 'interrupt-stop'
      await host.send({
        sessionId,
        id: 'prompt-stop',
        command: {
          type: 'prompt',
          text: 'Count from 1 to 100, one number per line.'
        }
      })
      await vi.waitFor(() => expect(interruptResult).toBeDefined(), {
        timeout: 30_000
      })
      await vi.waitFor(
        () =>
          expect(
            events.some(
              event =>
                event['phase'] === 'interrupt-stop' &&
                event['type'] === 'turn.completed'
            )
          ).toBe(true),
        { timeout: 30_000 }
      )
      const ended = events.find(
        event =>
          event['phase'] === 'interrupt-stop' &&
          event['type'] === 'turn.completed'
      )
      expect(ended?.['outcome']).toBe('stopped')
      expect(await host.stopAgent({ sessionId })).toEqual({ ok: true })
      const restart = await host.restartAgent({ sessionId })
      expect(restart).toEqual({ ok: true })
      const nextKeeper = await connectKeeper(directory)
      if (nextKeeper === null) throw new Error('Restarted Keeper missing')
      const replacement = await nextKeeper.identify()
      nextKeeper.close()
      expect(replacement.child?.pid).not.toBe(original.child?.pid)
      const nextStore = DurableSessionStore.open(directory)
      expect(nextStore.state().resume?.vendorSessionId).toBe(thread)
      nextStore.close()
      phase = 'resumed'
      await host.send({
        sessionId,
        id: 'third',
        command: {
          type: 'prompt',
          text: 'What code word did I ask you to remember? Reply only with the word.'
        }
      })
      await vi.waitFor(
        () =>
          expect(
            events.some(
              event =>
                event['phase'] === 'resumed' &&
                event['type'] === 'turn.completed'
            )
          ).toBe(true),
        { timeout: 60_000 }
      )
      const answer = events
        .filter(
          event =>
            event['phase'] === 'resumed' && event['type'] === 'text.completed'
        )
        .map(event => String(event['text']))
        .join('')
      expect(answer.toLowerCase()).toContain('pebble')
      expect(failures).toEqual([])
      console.log(
        JSON.stringify({
          sessionId,
          thread,
          oldCodexPid: original.child?.pid,
          newCodexPid: replacement.child?.pid,
          approvals,
          interrupt: interruptResult,
          answer
        })
      )
    } finally {
      if (sessionId !== undefined)
        await host.stopAgent({ sessionId }).catch(() => {})
      await host.release().catch(() => {})
      await rm(root, { recursive: true, force: true })
    }
  },
  180_000
)
