import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test, vi } from 'vitest'
import type { SessionId } from '../../../events/values.js'
import { createKeeperHost } from '../../../host/host.js'
import { DurableSessionStore } from '../../../host/session-store.js'
import { fixtureProvider } from './fixture-provider.js'
import { codexTestExecutable } from './test-executable.js'

test.skipIf(process.env['HYPER_CODEX_LIVE'] !== '1')(
  'live Codex accepts a new model and permission on the next turn',
  async () => {
    const root = await mkdtemp('/tmp/hxsl-')
    await mkdir(join(root, 'socket'), { mode: 0o700 })
    const provider = fixtureProvider()
    const env = Object.fromEntries(
      ['HOME', 'PATH', 'TMPDIR', 'CODEX_HOME'].flatMap(key =>
        process.env[key] === undefined ? [] : [[key, process.env[key]!]]
      )
    )
    const events: Array<Record<string, unknown>> = []
    const failures: unknown[] = []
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
          settings: { permission: 'supervised' }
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
        id: 'first',
        command: { type: 'prompt', text: 'Say hi.' }
      })
      await vi.waitFor(
        () =>
          expect(
            events.filter(event => event['type'] === 'turn.completed')
          ).toHaveLength(1),
        { timeout: 60000 }
      )
      const changed = await host.send({
        sessionId,
        id: 'settings',
        command: {
          type: 'set-model',
          settings: {
            model: 'gpt-6-luna',
            settings: { permission: 'accept-edits' }
          }
        }
      })
      expect(changed).not.toHaveProperty('refused')
      await host.send({
        sessionId,
        id: 'second',
        command: { type: 'prompt', text: 'Say hi.' }
      })
      await vi.waitFor(
        () =>
          expect(
            events.filter(event => event['type'] === 'turn.completed')
          ).toHaveLength(2),
        { timeout: 60000 }
      )
      expect(
        events.some(
          event => event['type'] === 'usage' && event['model'] === 'gpt-6-luna'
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
  120000
)
