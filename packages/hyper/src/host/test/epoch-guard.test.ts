import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, onTestFinished, test, vi } from 'vitest'
import { makeEntry } from '../../events/projection.js'
import type { JsonValue } from '../../events/values.js'
import { HyperFailure } from '../../failure.js'
import type { Incarnation } from '../../keeper/record.js'
import { incarnation, sessionId } from '../../test/fake-keeper.js'
import { fixtureDefinition } from '../../test/fake-provider.js'
import { unchangedSince } from '../change/unchanged.js'
import { createSessionFiles } from '../files/session-files.js'
import { createSessionHistory } from '../files/session-history.js'
import { DurableSessionStore, openSessionStoreCount } from '../session-store.js'

const setup = () => {
  const root = mkdtempSync(join(tmpdir(), 'hyper-epoch-guard-'))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  const files = createSessionFiles({ sessionsRoot: root })
  const directory = files.root(sessionId)
  const store = DurableSessionStore.create(
    directory,
    fixtureDefinition(sessionId, incarnation, {}, { hash: '', tools: [] })
  )
  try {
    store.appendHistory('seed', [
      makeEntry(
        sessionId,
        { type: 'notice', message: 'seed' },
        'seed',
        1
      ) as JsonValue
    ])
  } finally {
    store.close()
  }
  return { files, directory }
}

const recordOpens = (
  files: ReturnType<typeof createSessionFiles>
): string[] => {
  const open = files.open.bind(files)
  const opened: string[] = []
  files.open = (id, value) => {
    opened.push(value ?? 'root')
    return open(id, value)
  }
  return opened
}

test('fork admission checks only the bounded suffix after the captured head', () => {
  const { files, directory } = setup()
  const history = createSessionHistory(files)
  const head = history.sequenceHead(sessionId)
  const expected = {
    incarnation,
    epoch: head.epoch,
    historyRevision: head.tail.entry,
    bounded: true as const
  }
  const seeds = vi.spyOn(DurableSessionStore.prototype, 'seedResumes')
  const bindings = vi.spyOn(DurableSessionStore.prototype, 'savedBindings')
  onTestFinished(() => {
    seeds.mockRestore()
    bindings.mockRestore()
  })
  const store = DurableSessionStore.open(directory)
  try {
    const append = (event: Parameters<typeof makeEntry>[1], id: string) =>
      store.appendHistory(id, [
        makeEntry(sessionId, event, id, Date.now()) as JsonValue
      ])
    const check = () =>
      unchangedSince({ history, sessionId, incarnation, expected })
    append({ type: 'notice', message: 'arrived during admission' }, 'notice')
    expect(check()).toBe(true)
    append({ type: 'message.user', text: 'new prompt', steer: false }, 'prompt')
    expect(check()).toBe(false)
    expect(seeds).not.toHaveBeenCalled()
    expect(bindings).not.toHaveBeenCalled()
  } finally {
    store.close()
  }
})

test('an idle epoch guard holds no store connection', () => {
  const { files } = setup()
  const history = createSessionHistory(files)
  const epoch = history.epoch(sessionId)
  expect(openSessionStoreCount()).toBe(0)
  const guard = history.guardEpoch(sessionId, epoch)
  try {
    expect(openSessionStoreCount()).toBe(0)
    expect(guard.check()).toBe(true)
    expect(guard.check()).toBe(true)
    expect(openSessionStoreCount()).toBe(1)
    guard.release()
    expect(openSessionStoreCount()).toBe(0)
    expect(guard.check()).toBe(true)
    expect(openSessionStoreCount()).toBe(1)
  } finally {
    guard.close()
  }
  expect(openSessionStoreCount()).toBe(0)
})

test('a guard reuses the attached store instead of opening it again', () => {
  const { files, directory } = setup()
  const attached = DurableSessionStore.open(directory)
  const opens = recordOpens(files)
  const history = createSessionHistory(files, undefined, () => attached)
  try {
    const epoch = history.epoch(sessionId)
    opens.length = 0
    const guard = history.guardEpoch(sessionId, epoch)
    try {
      expect(openSessionStoreCount()).toBe(1)
      expect(guard.check()).toBe(true)
      expect(guard.check()).toBe(true)
      expect(opens).toEqual([])
      expect(openSessionStoreCount()).toBe(1)
    } finally {
      guard.close()
    }
    expect(openSessionStoreCount()).toBe(1)
  } finally {
    attached.close()
  }
  expect(openSessionStoreCount()).toBe(0)
})

test('a promoted session does not reopen the attached incarnation', () => {
  const { files } = setup()
  const next = 'promoted' as Incarnation
  const history = createSessionHistory(files)
  const current = history.snapshot(sessionId)
  const definition = { ...current.definition, incarnation: next }
  const candidate = DurableSessionStore.create(
    files.incarnation(sessionId, next),
    definition
  )
  candidate.close()
  files.withIndex(sessionId, index =>
    files.promoteReplacement(
      index,
      {
        input: {
          sessionId,
          operationId: next,
          expected: {
            incarnation,
            historyRevision: current.historyRevision
          },
          mode: { kind: 'fresh' },
          historyChange: { kind: 'replacement' }
        },
        definition,
        result: { from: incarnation, to: next, status: 'confirmed' },
        step: 'committed'
      },
      current.historyRevision + 1,
      false
    )
  )
  const attached = DurableSessionStore.open(files.incarnation(sessionId, next))
  const opens = recordOpens(files)
  const watching = createSessionHistory(files, undefined, () => attached)
  try {
    const epoch = watching.epoch(sessionId)
    opens.length = 0
    const guard = watching.guardEpoch(sessionId, epoch)
    try {
      expect(guard.check()).toBe(true)
      expect(guard.check()).toBe(true)
      expect(opens).toEqual(['root'])
      expect(openSessionStoreCount()).toBe(2)
      guard.release()
      expect(opens).toEqual(['root'])
      expect(openSessionStoreCount()).toBe(1)
    } finally {
      guard.close()
    }
  } finally {
    attached.close()
  }
  expect(openSessionStoreCount()).toBe(0)
})

test('a warm epoch is reused without opening the archive again', () => {
  const { files } = setup()
  const open = files.open.bind(files)
  let archived = 0
  files.open = (id, value) => {
    if (value === 'archived') archived += 1
    return open(id, value)
  }
  const history = createSessionHistory(files)
  const promote = (from: Incarnation, to: Incarnation) => {
    const current = history.snapshot(sessionId)
    const definition = { ...current.definition, incarnation: to }
    const candidate = DurableSessionStore.create(
      files.incarnation(sessionId, to),
      definition
    )
    candidate.close()
    files.withIndex(sessionId, index =>
      files.promoteReplacement(
        index,
        {
          input: {
            sessionId,
            operationId: to,
            expected: {
              incarnation: from,
              historyRevision: current.historyRevision
            },
            mode: { kind: 'fresh' },
            historyChange: { kind: 'replacement' }
          },
          definition,
          result: { from, to, status: 'confirmed' },
          step: 'committed'
        },
        current.historyRevision + 1,
        false
      )
    )
  }
  promote(incarnation, 'archived' as Incarnation)
  promote('archived' as Incarnation, 'active' as Incarnation)
  expect(history.epoch(sessionId)).toBeTypeOf('string')
  const warmed = archived
  expect(warmed).toBeGreaterThan(0)
  expect(history.epoch(sessionId)).toBeTypeOf('string')
  expect(archived).toBe(warmed)
  const guard = history.guardEpoch(sessionId, history.epoch(sessionId))
  try {
    expect(guard.check()).toBe(true)
    expect(guard.check()).toBe(true)
    expect(archived).toBe(warmed)
  } finally {
    guard.close()
  }
})

test('a rewrite fails the epoch check and leaves no connection', () => {
  const { files, directory } = setup()
  const history = createSessionHistory(files)
  const epoch = history.epoch(sessionId)
  const guard = history.guardEpoch(sessionId, epoch)
  try {
    expect(guard.check()).toBe(true)
    const db = new DatabaseSync(join(directory, 'session.sqlite'))
    try {
      db.exec(
        'UPDATE history SET value = value WHERE position = (SELECT MIN(position) FROM history)'
      )
    } finally {
      db.close()
    }
    expect(guard.check()).toBe(false)
    expect(openSessionStoreCount()).toBe(0)
    expect(guard.check()).toBe(false)
    expect(openSessionStoreCount()).toBe(0)
  } finally {
    guard.close()
  }
})

test('deleting the session cancels the guard without leaving a connection', async () => {
  const { files } = setup()
  const history = createSessionHistory(files)
  const epoch = history.epoch(sessionId)
  const guard = history.guardEpoch(sessionId, epoch)
  const removing = files.removeSessionFiles(sessionId)
  try {
    expect(() => guard.check()).toThrow(HyperFailure)
    expect(() => guard.check()).toThrow(
      expect.objectContaining({ kind: 'cancelled' })
    )
    expect(openSessionStoreCount()).toBe(0)
  } finally {
    guard.close()
    await removing
  }
})

test('a held guard reborrows when the attached store is replaced', async () => {
  const { files, directory } = setup()
  let attached = DurableSessionStore.open(directory)
  const history = createSessionHistory(files, undefined, () => attached)
  const epoch = history.epoch(sessionId)
  const guard = history.guardEpoch(sessionId, epoch)
  try {
    expect(guard.check()).toBe(true)
    expect(openSessionStoreCount()).toBe(1)
    attached.close()
    attached = DurableSessionStore.open(directory)
    await Promise.resolve()
    expect(guard.check()).toBe(true)
    expect(openSessionStoreCount()).toBe(1)
    const db = new DatabaseSync(join(directory, 'session.sqlite'))
    try {
      db.exec(
        'UPDATE history SET value = value WHERE position = (SELECT MIN(position) FROM history)'
      )
    } finally {
      db.close()
    }
    await Promise.resolve()
    expect(guard.check()).toBe(false)
    expect(openSessionStoreCount()).toBe(1)
  } finally {
    guard.close()
    attached.close()
  }
  expect(openSessionStoreCount()).toBe(0)
})

test('a held guard refreshes on promotion and sees a rewrite in the new child', async () => {
  const { files } = setup()
  const history = createSessionHistory(files)
  const epoch = history.epoch(sessionId)
  const guard = history.guardEpoch(sessionId, epoch)
  const next = 'child' as Incarnation
  try {
    expect(guard.check()).toBe(true)
    expect(openSessionStoreCount()).toBe(1)
    const current = history.snapshot(sessionId)
    const definition = { ...current.definition, incarnation: next }
    const candidate = DurableSessionStore.create(
      files.incarnation(sessionId, next),
      definition
    )
    candidate.close()
    files.withIndex(sessionId, index =>
      files.promoteReplacement(
        index,
        {
          input: {
            sessionId,
            operationId: next,
            expected: {
              incarnation,
              historyRevision: current.historyRevision
            },
            mode: { kind: 'fresh' },
            historyChange: { kind: 'replacement' }
          },
          definition,
          result: { from: incarnation, to: next, status: 'confirmed' },
          step: 'committed'
        },
        current.historyRevision + 1,
        false
      )
    )
    await Promise.resolve()
    expect(guard.check()).toBe(true)
    expect(history.epoch(sessionId)).toBe(epoch)
    expect(openSessionStoreCount()).toBe(2)
    const childDir = files.incarnation(sessionId, next)
    const child = DurableSessionStore.open(childDir)
    try {
      child.appendHistory('child-row', [
        makeEntry(
          sessionId,
          { type: 'notice', message: 'child' },
          'child',
          1
        ) as JsonValue
      ])
    } finally {
      child.close()
    }
    expect(guard.check()).toBe(true)
    const db = new DatabaseSync(join(childDir, 'session.sqlite'))
    try {
      db.exec(
        'UPDATE history SET value = value WHERE position = (SELECT MIN(position) FROM history)'
      )
    } finally {
      db.close()
    }
    await Promise.resolve()
    expect(guard.check()).toBe(false)
    expect(openSessionStoreCount()).toBe(0)
  } finally {
    guard.close()
  }
  expect(openSessionStoreCount()).toBe(0)
})

test('releasing the folder cancels the guard and refuses another', () => {
  const { files } = setup()
  const history = createSessionHistory(files)
  const epoch = history.epoch(sessionId)
  const guard = history.guardEpoch(sessionId, epoch)
  files.releaseHistoryReaders()
  try {
    expect(() => guard.assertOpen()).toThrow(
      expect.objectContaining({ kind: 'cancelled' })
    )
    expect(() => guard.check()).toThrow(
      expect.objectContaining({ kind: 'cancelled' })
    )
    expect(() => history.guardEpoch(sessionId, epoch)).toThrow(
      expect.objectContaining({ kind: 'cancelled' })
    )
    expect(openSessionStoreCount()).toBe(0)
  } finally {
    guard.close()
    files.allowHistoryReaders()
  }
  const again = history.guardEpoch(sessionId, epoch)
  again.close()
  expect(openSessionStoreCount()).toBe(0)
})
