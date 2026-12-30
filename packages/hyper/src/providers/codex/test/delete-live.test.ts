import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test, vi } from 'vitest'
import { askTurn } from '../../../conversation/ask-turn.js'
import type { SessionId } from '../../../events/values.js'
import { createKeeperHost } from '../../../host/host.js'
import { DurableSessionStore } from '../../../host/session-store.js'
import { createCodexServices } from '../services.js'
import { fixtureProvider } from './fixture-provider.js'
import { codexTestExecutable } from './test-executable.js'

test.skipIf(process.env['HYPER_CODEX_LIVE'] !== '1')(
  'deletes only the scratch conversation created by this test',
  async () => {
    const root = await mkdtemp('/tmp/hxdl-')
    await mkdir(join(root, 'socket'), { mode: 0o700 })
    const env = Object.fromEntries(
      ['HOME', 'PATH', 'TMPDIR', 'CODEX_HOME'].flatMap(key =>
        process.env[key] === undefined ? [] : [[key, process.env[key]!]]
      )
    )
    const deletion = createCodexServices({
      clientName: 'Hyper scratch test',
      executable: codexTestExecutable(),
      ...(env['CODEX_HOME'] === undefined ? {} : { home: env['CODEX_HOME'] })
    })
    const provider = {
      ...fixtureProvider(),
      deleteScratch: deletion.deleteScratch
    }
    const settings = {
      executablePath: codexTestExecutable(),
      folder: root,
      env,
      model: 'gpt-6.1-terra',
      settings: { permission: 'supervised' }
    }
    const declaredTools = { tools: [], hash: '' }
    const events: Array<Record<string, unknown>> = []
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
      }
    })
    let source: SessionId | undefined
    let scratch: SessionId | undefined
    const vendorId = (id: SessionId) => {
      const store = DurableSessionStore.open(join(root, 'host', 'sessions', id))
      try {
        return store.state().resume?.vendorSessionId
      } finally {
        store.close()
      }
    }
    try {
      expect((await host.attach({ lockTimeoutMs: 5000 })).failed).toEqual([])
      source = await host.createSession({
        providerId: provider.id,
        settings,
        declaredTools
      })
      await vi.waitFor(() => expect(vendorId(source!)).toBeTruthy(), {
        timeout: 20000
      })
      scratch = await host.createSession({
        providerId: provider.id,
        settings,
        declaredTools,
        scratch: { sourceSessionId: source, operationId: 'own-scratch' }
      })
      await vi.waitFor(() => expect(vendorId(scratch!)).toBeTruthy(), {
        timeout: 20000
      })
      await askTurn(host, { sessionId: scratch, text: 'Reply with just OK.' })
      const target = vendorId(scratch)
      expect(target).not.toBe(vendorId(source))
      expect(
        await host.deleteScratch({
          scratchId: scratch,
          operationId: 'wrong-owner'
        })
      ).toHaveProperty('refused')
      expect(
        await host.deleteScratch({
          scratchId: scratch,
          operationId: 'own-scratch'
        })
      ).toEqual({ status: 'deleted' })
      expect(
        await host.deleteScratch({
          scratchId: scratch,
          operationId: 'own-scratch'
        })
      ).toEqual({ status: 'deleted' })
      await host.send({
        sessionId: source,
        id: 'still-usable',
        command: { type: 'prompt', text: 'Say hi.' }
      })
      await vi.waitFor(
        () =>
          expect(events.some(event => event['type'] === 'turn.completed')).toBe(
            true
          ),
        { timeout: 60000 }
      )
    } finally {
      await deletion.close()
      for (const id of [scratch, source])
        if (id !== undefined)
          await host.stopAgent({ sessionId: id }).catch(() => {})
      await host.release().catch(() => {})
      await rm(root, { recursive: true, force: true })
    }
  },
  90000
)
