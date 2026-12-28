import { expect, test } from 'vitest'
import { unreadModelName } from '../../events/model-name.js'
import type { LogEntry } from '../../events/schema.js'
import { TurnId } from '../../events/turn-id.js'
import {
  type IndexedConversationItem,
  TurnIndex,
  type TurnIndexResult
} from '../turn-index.js'
import { turnFacts } from '../turns.js'
import {
  lateDecision,
  lateSteerBoundary,
  overlappingSteerBoundary,
  reassignedLateSteer,
  turns
} from './history-fixture.js'
import { generated } from './turn-index-generator.js'

const logs: [string, LogEntry[]][] = [
  ['turns', turns(['first', 'second', 'third'])],
  ['late decision', lateDecision()],
  ['late steer boundary', lateSteerBoundary()],
  ['overlapping steer boundary', overlappingSteerBoundary()],
  ['reassigned late steer', reassignedLateSteer()],
  ...Array.from(
    { length: Number(process.env['SEEDS'] ?? 40) },
    (_, seed) =>
      [`generated ${seed}`, generated(seed + 1)] as [string, LogEntry[]]
  )
]

// An item names its turn by id: a turn begun before the checkpoint is
// carried as a stub (it is outside any range a restore serves), while the
// turns begun after it are compared whole above.
const comparable = (item: IndexedConversationItem) => {
  const { replaced: _replaced, turn, ...rest } = item
  return { ...rest, turn: turn?.id ?? null }
}
const positionsIn = (item: IndexedConversationItem): number[] => [
  item.position,
  ...(item.replaced ?? []).flatMap(positionsIn)
]
type Deep = Omit<ReturnType<typeof comparable>, never> & { replaced?: Deep[] }
const deep = (item: IndexedConversationItem): Deep => ({
  ...comparable(item),
  ...(item.replaced === undefined ? {} : { replaced: item.replaced.map(deep) })
})
const refsOf = (index: TurnIndexResult, id: TurnId) => [
  index.resolve(id),
  index.resolve(TurnId.you(id)),
  index.resolve(TurnId.agent(id))
]

test.each(
  logs
)('a builder restored at any point continues %s exactly as the whole build', (_name, log) => {
  const whole = TurnIndex.build(log)
  const positions = new Map(log.map((item, at) => [item.id, at]))
  const factsInput = {
    start: new Map(whole.turns.map(turn => [turn.started, turn])),
    visibleIds: new Set(whole.items.map(({ item }) => item.id)),
    model: unreadModelName('initial'),
    name: (_provider: string, model: string) => unreadModelName(model)
  }
  const wholeFacts = turnFacts(factsInput)
  for (const [at, item] of log.entries()) wholeFacts.push(item, at)
  for (let point = 0; point <= log.length; point++) {
    const prefix = TurnIndex.builder()
    for (const item of log.slice(0, point)) prefix.push(item)
    const startedBefore = prefix.finish().turns.length
    // A checkpoint is plain data: it survives being saved and read back.
    const saved = JSON.parse(JSON.stringify(prefix.checkpoint()))
    const restored = TurnIndex.builder(null, saved)
    for (const item of log.slice(point)) restored.push(item)
    const after = restored.finish()
    expect(after.turns).toEqual(whole.turns.slice(startedBefore))
    for (const turn of after.turns) {
      expect(refsOf(after, turn.id)).toEqual(refsOf(whole, turn.id))
      for (const tool of turn.tools)
        expect(after.resolve(tool.id)).toEqual(whole.resolve(tool.id))
    }
    expect(
      [...after.reboundPositions].filter(at => at >= point).sort()
    ).toEqual([...whole.reboundPositions].filter(at => at >= point).sort())
    const wholeAfter = whole.items.filter(item => item.position >= point)
    const byPosition = (items: readonly IndexedConversationItem[]) =>
      items
        .map(comparable)
        .sort(
          (a, b) =>
            a.position - b.position || a.item.id.localeCompare(b.item.id)
        )
    expect(byPosition(after.items)).toEqual(byPosition(wholeAfter))
    // In order too, unless a compaction after the point replaced an item
    // before it: the whole build splices it there, a restored one appends
    // it. Step 3 owns that case (its bounded reads start before such cuts).
    const cutBefore = wholeAfter.some(item =>
      (item.replaced ?? []).flatMap(positionsIn).some(at => at < point)
    )
    if (!cutBefore)
      expect(after.items.map(comparable)).toEqual(wholeAfter.map(comparable))
    // A compaction that replaced only items after the point holds them all.
    for (const item of wholeAfter) {
      if (item.replaced === undefined) continue
      if (item.replaced.flatMap(positionsIn).some(at => at < point)) continue
      expect(
        deep(after.items.find(other => other.item.id === item.item.id)!)
      ).toEqual(deep(item))
    }
    // The per-turn facts pass, restored at the same point.
    const prefixFacts = turnFacts(factsInput)
    for (const [at, item] of log.slice(0, point).entries())
      prefixFacts.push(item, at)
    const restoredFacts = turnFacts({
      ...factsInput,
      from: JSON.parse(JSON.stringify(prefixFacts.checkpoint()))
    })
    for (const [at, item] of log.slice(point).entries())
      restoredFacts.push(item, point + at)
    const facts = (of: typeof restoredFacts) => ({
      turns: after.turns.map(turn => [
        of.turnModels.get(turn.id),
        of.latestPosition.get(turn.id),
        of.summaries.get(turn.id)
      ]),
      tools: [...of.completedTools]
        .filter(([started]) => (positions.get(started) ?? -1) >= point)
        .sort(),
      unattached: [...of.unattachedSummaries].filter(at => at >= point).sort()
    })
    expect(facts(restoredFacts)).toEqual(facts(wholeFacts))
  }
})

/** The facts pass as it registered vendor ids before: from the whole index, at turn.started. */
const factsByStart = (
  log: readonly LogEntry[],
  index: TurnIndexResult
): ReturnType<typeof turnFacts> => {
  const start = new Map(index.turns.map(turn => [turn.started, turn]))
  // Turns started tagged register at once in either pass; an untagged one
  // registers its learned id at its start here, as the old pass did.
  const facts = turnFacts({
    start,
    visibleIds: new Set(index.items.map(({ item }) => item.id)),
    model: unreadModelName('initial'),
    name: (_provider: string, model: string) => unreadModelName(model)
  })
  const rewritten = log.map(item => {
    if (item.type !== 'turn.started' || item.turnId !== undefined) return item
    const vendorTurnId = start.get(item.id)?.vendorTurnId
    return vendorTurnId == null ? item : { ...item, turnId: vendorTurnId }
  })
  for (const [at, item] of rewritten.entries()) facts.push(item, at)
  return facts
}

test('the facts pass learns vendor ids as it goes, the same as registering them at turn start', () => {
  for (const [, log] of logs) {
    const index = TurnIndex.build(log)
    const learned = turnFacts({
      start: new Map(index.turns.map(turn => [turn.started, turn])),
      visibleIds: new Set(index.items.map(({ item }) => item.id)),
      model: unreadModelName('initial'),
      name: (_provider: string, model: string) => unreadModelName(model)
    })
    for (const [at, item] of log.entries()) learned.push(item, at)
    const old = factsByStart(log, index)
    for (const key of [
      'turnModels',
      'latestPosition',
      'summaries',
      'completedTools'
    ] as const)
      expect([...learned[key]]).toEqual([...old[key]])
    expect([...learned.unattachedSummaries]).toEqual([
      ...old.unattachedSummaries
    ])
  }
})

test('the whole build is the builder fed once', () => {
  for (const [, log] of logs) {
    const fed = TurnIndex.builder()
    for (const item of log) fed.push(item)
    const once = fed.finish()
    const whole = TurnIndex.build(log)
    expect(once.turns).toEqual(whole.turns)
    expect(once.items).toEqual(whole.items)
    // Watching the cuts changes nothing about the build.
    const watched = TurnIndex.builder(null, undefined, { cut: () => {} })
    for (const item of log) watched.push(item)
    const seen = watched.finish()
    expect(seen.turns).toEqual(whole.turns)
    expect(seen.items).toEqual(whole.items)
  }
})
