import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, test } from 'vitest'
import type { ProviderId, SessionId } from '../../events/values.js'
import type { Incarnation } from '../../keeper/record.js'
import { testTempRoot } from '../../test/temp-root.js'
import { createKeeperHost } from '../host.js'
import { DurableSessionStore } from '../session-store.js'

const sessionId = 'session' as SessionId

test('a replacement planned from rows rewritten since is refused', async () => {
  const directory = await mkdtemp(join(testTempRoot(), 'replace-'))
  const session = join(directory, 'sessions', sessionId)
  const incarnation = 'first' as Incarnation
  const store = DurableSessionStore.create(session, {
    sessionId,
    providerId: 'gone' as ProviderId,
    incarnation,
    settings: {},
    declaredTools: { hash: 'none', tools: [] },
    bodyVersion: 1
  })
  store.appendHistory('one', [{ kind: 'one' }])
  store.close()
  const host = createKeeperHost({
    directory,
    socketRoot: directory,
    keeperBinary: 'unused',
    nodeBinary: process.execPath,
    providers: []
  })
  try {
    await host.attach({ lockTimeoutMs: 100 })
    const { epoch, historyRevision } = host.historySnapshot(sessionId)
    const replace = () =>
      host.replaceConversation({
        sessionId,
        operationId: 'operation',
        expected: { incarnation, historyRevision, epoch },
        mode: { kind: 'fresh' },
        historyChange: { kind: 'replacement' }
      })
    // Admitted: it goes on to look for the provider.
    await expect(replace()).resolves.toMatchObject({
      refused: { code: 'provider-unavailable' }
    })
    const db = new DatabaseSync(join(session, 'session.sqlite'))
    db.exec('UPDATE history SET position = position')
    db.close()
    expect(host.historySnapshot(sessionId)).toMatchObject({ historyRevision })
    await expect(replace()).resolves.toMatchObject({
      refused: { code: 'source-changed' }
    })
  } finally {
    await host.release()
    await rm(directory, { recursive: true, force: true })
  }
})
