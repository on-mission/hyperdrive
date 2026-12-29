import { expect, test } from 'vitest'
import {
  lateDecision,
  lateSteerBoundary,
  overlappingSteerBoundary,
  reassignedLateSteer
} from '../../conversation/test/history-fixture.js'
import { sourceKey } from '../../keeper/record.js'
import { incarnation, sessionId, stdio } from '../../test/fake-keeper.js'
import { fixtureDefinition } from '../../test/fake-provider.js'
import { createSharedProjection } from '../projection.js'
import type { LogEntry } from '../schema.js'
import { sequenceStride } from '../sequence.js'
import { createSequencedProjection } from '../sequenced-projection.js'
import type { JsonValue } from '../values.js'

const definition = fixtureDefinition(
  sessionId,
  incarnation,
  {},
  { hash: 'empty', tools: [] }
)
const key = (seq: number, byteOffset: number, kind: string) =>
  sourceKey({
    anchor: { incarnation, connection: stdio, dir: 'in', seq, byteOffset },
    kind
  })
// Saved changes, with a batch of display events and raw frames after every third.
const rows = (log: LogEntry[]) =>
  log
    .flatMap((change, index) => {
      const row = { incarnation, definition, resume: undefined }
      const saved = {
        ...row,
        type: 'change' as const,
        change: change as unknown as JsonValue
      }
      if (index % 3 !== 2) return [saved]
      const batch = {
        ...row,
        type: 'batch' as const,
        batch: {
          savedSeq: index,
          activeTurnId: null,
          ends: [],
          resume: undefined,
          display: [
            {
              type: 'event' as const,
              key: key(index, 0, 'notice'),
              event: { type: 'notice', message: `n${index}`, at: index }
            }
          ],
          raw: [
            {
              type: 'raw' as const,
              key: key(index, 0, 'raw'),
              frame: `f${index}`,
              at: index
            }
          ]
        }
      }
      return [saved, batch]
    })
    .map((row, index) => ({
      ...row,
      cursor: { entry: index + 1, eventIndex: null }
    }))

test.each([
  ['a late decision', lateDecision],
  ['a late steer', lateSteerBoundary],
  ['an overlapping steer', overlappingSteerBoundary],
  ['a reassigned steer', reassignedLateSteer]
])('a log projected a row at a time reads the same as all at once: %s', (_name, log) => {
  const entries = rows(log())
  const meta = {
    definition,
    resume: undefined,
    historyRevision: entries.length
  }
  for (const raw of [true, false]) {
    const whole = createSharedProjection('session-1')({ ...meta, entries }, raw)
    const project = createSharedProjection('session-1')
    const paged = entries.flatMap(row =>
      project({ ...meta, entries: [row] }, raw)
    )
    expect(paged).toEqual(whole)
    const types = new Set(whole.map(entry => entry.type))
    expect(types).toContain('turn.started')
    expect(types).toContain('notice')
    if (raw) expect(types).toContain('raw')
  }
})

test('an oversized reader checkpoint is skipped before cloning', () => {
  const project = createSharedProjection('session-1')
  const entries = rows(lateDecision())
  const projected = project(
    { definition, resume: undefined, historyRevision: entries.length, entries },
    true
  )
  const anchor = projected.at(-1)!
  expect(project.readerCheckpoint(anchor)).toEqual(project.checkpoint())
  const oversized: LogEntry = {
    id: anchor.id,
    sessionId: anchor.sessionId,
    at: anchor.at,
    formatVersion: 1,
    type: 'raw',
    frame: 'x'.repeat(512 * 1024)
  }
  expect(project.readerCheckpoint(oversized)).toBeUndefined()
  expect(project.readerCheckpoint(anchor)).toEqual(project.checkpoint())
})

test('canonical sequence survives a checkpoint with held approvals and includes raw entries', () => {
  const entries = rows(lateDecision())
  const meta = {
    definition,
    resume: undefined,
    historyRevision: entries.length
  }
  const create = (checkpoint?: Parameters<typeof createSharedProjection>[4]) =>
    createSharedProjection(
      'session-1',
      undefined,
      undefined,
      undefined,
      checkpoint
    )
  const whole = createSequencedProjection(create)
  const full = [...whole.iterate({ ...meta, entries })]
  const split = createSequencedProjection(create)
  const replay = entries.flatMap(row => {
    const next = createSequencedProjection(create, split.checkpoint())
    // Keep the same whole-row checkpoint in the iterator and across resumes.
    const expected = [...split.iterate({ ...meta, entries: [row] })]
    expect([...next.iterate({ ...meta, entries: [row] })]).toEqual(expected)
    return expected
  })
  expect(replay).toEqual(full)
  const positions = full.map(entry => ('seq' in entry ? entry.seq : -1))
  expect(
    positions.every((position, index) => position > (positions[index - 1] ?? 0))
  ).toBe(true)
  expect(full.some(entry => entry.type === 'raw')).toBe(true)
  expect(whole.position()).toEqual({
    through: (entries.length + 1) * sequenceStride - 1,
    lastSeq: positions.at(-1),
    lastEntryId: full.at(-1)?.id,
    overflow: false
  })
})

test('checkpoints require a drained row and empty overflow rows still exhaust capacity', () => {
  const entries = rows(lateDecision())
  const create = () => createSharedProjection('session-1')
  const projection = createSequencedProjection(create)
  const meta = {
    definition,
    resume: undefined,
    historyRevision: entries.length
  }
  const iterator = projection.iterate({ ...meta, entries })
  expect(iterator.next().done).toBe(false)
  expect(() => projection.checkpoint()).toThrow('partially drained')
  for (const _ of iterator) {
    /* drain */
  }
  expect(() => projection.checkpoint()).not.toThrow()

  const row = entries.find(entry => entry.type === 'batch')
  if (row?.type !== 'batch') throw Error('No batch in fixture')
  const empty = {
    ...row,
    cursor: {
      entry: Math.floor(Number.MAX_SAFE_INTEGER / sequenceStride) + 1,
      eventIndex: null
    },
    batch: { ...row.batch, display: [], raw: [] }
  }
  const overflow = createSequencedProjection(create)
  expect([...overflow.iterate({ ...meta, entries: [empty] })]).toEqual([])
  expect(overflow.position().overflow).toBe(true)
})
