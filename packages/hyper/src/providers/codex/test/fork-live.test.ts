import { mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test, vi } from 'vitest'
import type { SessionId } from '../../../events/values.js'
import { createKeeperHost } from '../../../host/host.js'
import { fixtureProvider } from './fixture-provider.js'
import { codexTestExecutable } from './test-executable.js'

test
  .skipIf(process.env['HYPER_CODEX_LIVE'] !== '1')
  .each(['through-turn'] as const)(
  'live Codex candidate fork at %s',
  async point => {
    const root = await mkdtemp('/tmp/hxfl-')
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
      // Wait for the persisted vendor handle; no account or auth probe.
      const { DurableSessionStore } = await import(
        '../../../host/session-store.js'
      )
      const directory = join(root, 'host', 'sessions', sessionId)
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
      await host.send({
        sessionId,
        id: 'first',
        command: { type: 'prompt', text: 'Say hi.' }
      })
      await vi.waitFor(
        () =>
          expect(events.some(event => event['type'] === 'turn.completed')).toBe(
            true
          ),
        { timeout: 60_000 }
      )
      expect(
        events.filter(event => event['type'] === 'message.user')
      ).toHaveLength(1)
      const turnId = events.find(event => event['type'] === 'turn.started')?.[
        'turnId'
      ]
      expect(typeof turnId).toBe('string')
      const expected = () => {
        const history = host.readHistory({ sessionId: sessionId! })
        return {
          incarnation: history.entries.at(-1)!.incarnation,
          historyRevision: history.historyRevision
        }
      }
      const request: Parameters<typeof host.replaceConversation>[0] = {
        sessionId,
        operationId: 'candidate-fork',
        expected: expected(),
        mode: {
          kind: 'fork',
          point: {
            kind: 'through-turn',
            turnId: String(turnId)
          }
        },
        historyChange: { type: 'candidate-fork-test' }
      }
      const source = host.sessionSnapshot({ sessionId }).child
      const replacement = await host.replaceConversation(request)
      expect(replacement).toMatchObject({ status: 'confirmed' })
      await host.send({
        sessionId,
        id: 'after-fork',
        command: { type: 'prompt', text: 'Say hi.' }
      })
      await vi.waitFor(
        () =>
          expect(
            events.filter(event => event['type'] === 'turn.completed')
          ).toHaveLength(2),
        { timeout: 60_000 }
      )
      expect(failures).toEqual([])
    } finally {
      try {
        await host.stopAll()
        expect(await readdir(join(root, 'socket'))).toEqual([])
      } finally {
        await host.release()
        await rm(root, { recursive: true, force: true })
      }
    }
  },
  120_000
)
