import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test, vi } from 'vitest'
import type { SessionId } from '../../../events/values.js'
import { createKeeperHost } from '../../../host/host.js'
import { DurableSessionStore } from '../../../host/session-store.js'
import { fixtureProvider } from './fixture-provider.js'
import { liveApproval } from './live-choice.js'
import { codexTestExecutable } from './test-executable.js'

test.skipIf(process.env['HYPER_CODEX_LIVE'] !== '1')(
  'live Codex shows command output and scratch file changes',
  async () => {
    const marker = randomUUID()
    const root = await mkdtemp('/tmp/hxtl-')
    await mkdir(join(root, 'socket'), { mode: 0o700 })
    const provider = fixtureProvider()
    const env = Object.fromEntries(
      ['HOME', 'PATH', 'TMPDIR', 'CODEX_HOME'].flatMap(key =>
        process.env[key] === undefined ? [] : [[key, process.env[key]!]]
      )
    )
    const events: Array<Record<string, unknown>> = []
    const failures: unknown[] = []
    let missingPlainChoice = false
    const host = createKeeperHost({
      nodeBinary: process.execPath,
      directory: join(root, 'host'),
      socketRoot: join(root, 'socket'),
      keeperBinary: join(
        process.cwd(),
        '../../keeper/target/debug/hyper-keeper'
      ),
      providers: [provider],
      onCommit(_id, batch) {
        events.push(...batch.display.map(item => item.event))
      },
      onFailure(_id, failure) {
        failures.push(failure)
      },
      onRequest(id, request, what) {
        if (what.kind === 'approval') {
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
      }
    })
    let sessionId: SessionId | undefined
    try {
      expect((await host.attach({ lockTimeoutMs: 5000 })).failed).toEqual([])
      sessionId = await host.createSession({
        providerId: provider.id,
        settings: {
          executablePath: codexTestExecutable(),
          folder: root,
          env,
          model: 'gpt-6.1-terra',
          settings: { permission: 'accept-edits' }
        },
        declaredTools: { tools: [], hash: '' }
      })
      await vi.waitFor(
        () => {
          const store = DurableSessionStore.open(
            join(root, 'host', 'sessions', sessionId!)
          )
          try {
            expect(store.state().resume?.vendorSessionId).toBeTruthy()
          } finally {
            store.close()
          }
        },
        { timeout: 20000 }
      )
      await host.send({
        sessionId,
        id: 'tiny',
        command: {
          type: 'prompt',
          text: `Use apply_patch to create note.txt containing hi. Then run exactly: for i in 1 2 3 4 5 6 7 8 9 10; do echo line-${marker}-$i; sleep 0.5; done`
        }
      })
      await vi.waitFor(
        () =>
          expect(
            missingPlainChoice ||
              events.some(event => event['type'] === 'turn.completed')
          ).toBe(true),
        { timeout: 60000 }
      )
      if (missingPlainChoice)
        throw new Error('Codex did not offer plain accept.')
      expect(await readFile(join(root, 'note.txt'), 'utf8')).toContain('hi')
      expect(
        events.some(
          event =>
            event['type'] === 'tool.completed' &&
            String(event['output']).includes(`line-${marker}-10`)
        )
      ).toBe(true)
      const streamed = events.findIndex(
        event =>
          event['type'] === 'tool.output' &&
          String(event['text']).includes('line-')
      )
      const commandDone = events.findIndex(
        event =>
          event['type'] === 'tool.completed' &&
          String(event['output']).includes(`line-${marker}-10`)
      )
      expect(streamed).toBeGreaterThanOrEqual(0)
      expect(commandDone).toBeGreaterThan(streamed)
      expect(
        events.some(
          event =>
            event['type'] === 'tool.completed' &&
            Array.isArray(event['changes']) &&
            event['changes'].some((change: { path?: string }) =>
              change.path?.endsWith('note.txt')
            )
        )
      ).toBe(true)
      expect(failures).toEqual([])
    } finally {
      if (sessionId !== undefined)
        await host.stopAgent({ sessionId }).catch(() => {})
      await host.release().catch(() => {})
      await rm(root, { recursive: true, force: true })
    }
  },
  90000
)
