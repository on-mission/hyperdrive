import { readFileSync } from 'node:fs'
import { expect, test } from 'vitest'
import type { SessionId } from '../../../events/values.js'
import { FakeKeeper, incarnation, stdio } from '../../../test/fake-keeper.js'
import { claude } from '../index.js'

type Fixture = {
  running: string
  wake: string
  queued: string
  frames: { dir: 'in' | 'out'; frame: unknown }[]
}

// Claude started a wakeup of its own just after a turn ended, and Hyper wrote
// its queued prompt while that wakeup ran (recorded order, texts replaced).
test("a prompt written while Claude runs its own wakeup gets its own turn, after the wakeup's", () => {
  const fixture = JSON.parse(
    readFileSync(
      new URL('./fixtures/wake-before-queued-prompt.json', import.meta.url),
      'utf8'
    )
  ) as Fixture
  const provider = claude({ clientName: 'Hyper' })
  const { state } = provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'new',
    folder: '/',
    sessionId: 'session-1' as SessionId,
    incarnation,
    settings: {},
    tools: { hash: '', tools: [] }
  })
  state.ready = true
  state.turn = fixture.running
  state.promptStarts[fixture.running] = true
  const keeper = new FakeKeeper()
  const outputs: { type: string; [key: string]: unknown }[] = []
  for (const { dir, frame } of fixture.frames) {
    keeper.inbound(`${JSON.stringify(frame)}\n`)
    const recorded = keeper.record.at(-1)
    if (recorded?.kind !== 'bytes') throw new Error('Missing frame')
    const entry = { ...recorded, dir }
    outputs.push(
      ...provider.agent.fold.apply(state, entry, {
        incarnation,
        startByte: 0,
        anchorAt: byteOffset => ({
          incarnation,
          connection: stdio,
          dir,
          seq: entry.stamp.seq,
          byteOffset
        })
      }).out
    )
  }
  const vendor = `vendor/${fixture.wake}`
  const seen = outputs.flatMap(item => {
    if (item.type === 'turn-started')
      return [['turn-started', item['turnId'], item['commandId'] ?? null]]
    if (item.type !== 'event' && item.type !== 'final') return []
    const event = item['event'] as Record<string, unknown>
    if (event['type'] === 'turn.started')
      return [['turn.started', event['turnId'], event['startedBy'] ?? null]]
    if (event['type'] === 'message.user')
      return [['message.user', event['turnId'], event['text']]]
    if (event['type'] === 'text.completed')
      return [['text.completed', event['turnId'], event['text']]]
    if (
      event['type'] === 'turn.completed' ||
      event['type'] === 'turn.confirmed'
    )
      return [[event['type'], event['turnId'], null]]
    return []
  })
  expect(seen).toEqual([
    ['turn.completed', fixture.running, null],
    ['turn-started', vendor, null],
    ['turn.started', vendor, { kind: 'vendor', cause: { what: 'schedule' } }],
    ['message.user', vendor, 'Continue the task: step 2.'],
    ['text.completed', vendor, 'Nothing more to do on step 2.'],
    ['turn.completed', vendor, null],
    ['turn-started', fixture.queued, fixture.queued],
    ['turn.started', fixture.queued, null],
    ['turn.confirmed', fixture.queued, null],
    ['text.completed', fixture.queued, 'Switching the parser.'],
    ['turn.completed', fixture.queued, null]
  ])
})
