import { cpSync, readdirSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { expect, onTestFinished, test } from 'vitest'
import { makeEntry } from '../../events/projection.js'
import type { JsonValue } from '../../events/values.js'
import { DurableSessionStore } from '../../host/session-store.js'
import { createTestSessionManager } from '../../test/session-manager.js'
import { testTempRoot } from '../../test/temp-root.js'

const fixture = fileURLToPath(
  new URL('../../host/test/fixtures/store-v3', import.meta.url)
)
const sessionId = 'fixture-session'

test('every read reports the history version, and any change to the history changes it', async () => {
  const base = await mkdtemp(join(testTempRoot(), 'hyper-history-version-'))
  onTestFinished(() => rm(base, { recursive: true, force: true }))
  const dataDirectory = join(base, 'data')
  cpSync(fixture, dataDirectory, { recursive: true })
  const root = join(dataDirectory, 'sessions', sessionId)
  const open = () =>
    createTestSessionManager({
      dataDirectory,
      socketRoot: dirname(dataDirectory),
      keeperBinary: 'unused',
      providers: []
    })
  /** The version from getSession and from each read, which must agree. */
  const versions = async () => {
    const manager = await open()
    try {
      const session = await manager.getSession({ sessionId })
      if (!('historyVersion' in session)) throw new Error('unreadable session')
      const read = await manager.read({ sessionId }, () => {})
      const page = await manager.read({ sessionId, messages: 2 }, () => {})
      const conversation = await manager.readConversation({ sessionId })
      const turns = manager.readTurns({ sessionId })
      let next = await turns.next()
      while (next.done !== true) next = await turns.next()
      const all = [
        read.historyVersion,
        page.historyVersion,
        conversation.historyVersion,
        next.value.historyVersion
      ]
      for (const version of all) expect(version).toBe(session.historyVersion)
      return session.historyVersion
    } finally {
      await manager.close()
    }
  }
  const first = await versions()
  expect(await versions()).toBe(first)

  // A row rewritten in place, as a store migration or a fork seed does.
  const db = new DatabaseSync(join(root, 'session.sqlite'))
  try {
    db.exec(
      'UPDATE history SET value = value WHERE position = (SELECT max(position) FROM history)'
    )
  } finally {
    db.close()
  }
  const rewritten = await versions()
  expect(rewritten).not.toBe(first)

  // An append to the incarnation's store.
  const incarnation = join(root, 'incarnations')
  const [store] = readdirSync(incarnation)
  const appended = DurableSessionStore.open<JsonValue>(
    join(incarnation, store as string)
  )
  try {
    appended.appendHistory('history-version-test', [
      makeEntry(sessionId, { type: 'notice', message: 'later' }) as JsonValue
    ])
  } finally {
    appended.close()
  }
  const after = await versions()
  expect(after).not.toBe(rewritten)
  expect(after).not.toBe(first)
})
