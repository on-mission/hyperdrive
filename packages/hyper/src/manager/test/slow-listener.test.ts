import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout } from 'node:timers/promises'
import { expect, onTestFinished, test } from 'vitest'
import { makeEntry } from '../../events/projection.js'
import type { JsonValue } from '../../events/values.js'
import { DurableSessionStore } from '../../host/session-store.js'
import { backgroundTurn } from '../../host/time-slice.js'
import { incarnation, sessionId } from '../../test/fake-keeper.js'
import { fixtureDefinition } from '../../test/fake-provider.js'
import { createTestSessionManager } from '../../test/session-manager.js'

const count = 14

test.each([
  'message page',
  'position',
  'subscription'
] as const)('a listener that takes its time does not cost a %s its priority', async way => {
  const root = await mkdtemp(join(tmpdir(), 'hyper-slow-listener-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const store = DurableSessionStore.create(
    join(root, 'sessions', sessionId),
    fixtureDefinition(sessionId, incarnation, {}, { hash: '', tools: [] })
  )
  store.appendHistory(
    'messages',
    Array.from(
      { length: count },
      (_, index) =>
        makeEntry(
          sessionId,
          { type: 'message.user', text: 'question', steer: false },
          `m${index}`,
          index + 1
        ) as JsonValue
    )
  )
  store.close()
  const manager = await createTestSessionManager({
    dataDirectory: root,
    socketRoot: root,
    keeperBinary: 'unused',
    providers: []
  })
  onTestFinished(() => manager.close())
  const { epoch } = await manager.read({ sessionId, messages: 1 }, () => {})
  if (epoch === undefined) throw Error('Missing the epoch of the page')

  let units = 0
  let stopped = false
  const background = (async () => {
    while (!stopped) {
      units++
      await backgroundTurn()
    }
  })()
  onTestFinished(async () => {
    stopped = true
    await background
  })

  let taken = 0
  let resumed = 0
  const done = Promise.withResolvers<void>()
  const listener = async () => {
    if (taken++ === 0) {
      await setTimeout(250)
      resumed = units
    }
    // Longer than a slice, so the read hands the loop back after each entry.
    const from = performance.now()
    while (performance.now() - from < 11);
    if (taken === count) done.resolve()
  }
  if (way === 'subscription')
    await manager.subscribe({ sessionId, after: null }, listener)
  else
    await manager.read(
      way === 'position'
        ? { sessionId, after: { epoch, seq: 0 } }
        : { sessionId, messages: count },
      listener
    )
  await done.promise
  // A read without priority lets background work go first at every entry.
  expect(units - resumed).toBeLessThanOrEqual(3)
})
