import { expect, test } from 'vitest'

const goalText =
  '<system_notification source="goal">\nContinue working toward the active thread goal.\n\n<objective>\nreply DONE\n</objective>'
const usage = (inputTokens: number) => ({
  inputTokens,
  outputTokens: 1,
  cacheReadTokens: 0,
  cacheWriteTokens: 0
})
const delta = (update: Record<string, unknown>) =>
  JSON.stringify({ kind: 'delta', onDelta: { update }, commandId: 'turn-1' })

/**
 * One run as Cursor sends it (recorded on SDK 1.6.1): the consumer's turn
 * ends, Cursor appends a message of its own and runs a second turn.
 */
const run = async (
  appended: string,
  steer?: string,
  goalAfterSteer = false
) => {
  const { cursor } = await import('../index.js')
  const { FakeKeeper, incarnation, stdio } = await import(
    '../../../test/fake-keeper.js'
  )
  const bundle = cursor({ clientName: 'Hyper' })
  let { state } = bundle.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'new',
    folder: '/tmp',
    sessionId: 'session' as import('../../../events/values.js').SessionId,
    incarnation,
    settings: {},
    tools: { hash: '', tools: [] }
  })
  const keeper = new FakeKeeper()
  const out: unknown[] = []
  const apply = (entry: import('../../../keeper/record.js').RecordEntry) => {
    const result = bundle.agent.fold.apply(state, entry, {
      incarnation,
      startByte: 0,
      anchorAt: byteOffset => ({
        incarnation,
        connection: stdio,
        dir: entry.kind === 'bytes' ? entry.dir : 'in',
        seq: entry.stamp.seq,
        byteOffset
      })
    })
    state = result.state
    out.push(...result.out)
  }
  const sent = (frame: Record<string, unknown>) => {
    keeper.inbound(`${JSON.stringify(frame)}\n`)
    const entry = keeper.record.at(-1)!
    if (entry.kind !== 'bytes') throw new Error('Not bytes')
    apply({ ...entry, dir: 'out', opId: null })
  }
  sent({
    kind: 'prompt',
    commandId: 'turn-1',
    sessionKey: 'session',
    text: 'Go',
    modelId: 'default'
  })
  if (steer !== undefined)
    sent({
      kind: 'steer',
      commandId: 'steer-1',
      sessionKey: 'session',
      text: steer
    })
  keeper.inbound(
    `${[
      delta({ type: 'text-delta', text: 'OK' }),
      delta({ type: 'turn-ended', usage: usage(10) }),
      delta({
        type: 'user-message-appended',
        userMessage: { type: 'user_message', text: appended }
      }),
      ...(goalAfterSteer
        ? [
            delta({ type: 'turn-ended', usage: usage(5) }),
            delta({
              type: 'user-message-appended',
              userMessage: { type: 'user_message', text: goalText }
            })
          ]
        : []),
      delta({ type: 'text-delta', text: 'DONE' }),
      delta({ type: 'turn-ended', usage: usage(20) }),
      JSON.stringify({ kind: 'turn-finished', status: 'finished', error: null })
    ].join('\n')}\n`
  )
  apply(keeper.record.at(-1)!)
  return out.flatMap(item => {
    const output = item as { type: string; event?: Record<string, unknown> }
    return output.type === 'event' && output.event !== undefined
      ? [output.event]
      : []
  })
}

const turns = (events: Record<string, unknown>[]) =>
  events.filter(event =>
    ['turn.started', 'turn.completed', 'message.user', 'usage'].includes(
      String(event['type'])
    )
  )

test("a goal continuation is a turn Cursor started, caused by 'goal', with its message as sent", async () => {
  expect(turns(await run(goalText))).toMatchObject([
    { type: 'turn.started', turnId: 'turn-1' },
    { type: 'usage', turnId: 'turn-1', tokens: { input: 10 } },
    { type: 'turn.completed', turnId: 'turn-1', outcome: 'completed' },
    {
      type: 'turn.started',
      turnId: 'turn-1/vendor-1',
      startedBy: { kind: 'vendor', cause: { what: 'goal' } }
    },
    {
      type: 'message.user',
      turnId: 'turn-1/vendor-1',
      text: goalText,
      sentBy: { kind: 'vendor' }
    },
    { type: 'usage', turnId: 'turn-1/vendor-1', tokens: { input: 20 } },
    { type: 'turn.completed', turnId: 'turn-1/vendor-1', outcome: 'completed' }
  ])
})

test.each([
  '<system_notification source="background">\nA task finished.',
  '<system_notification>\nNo source.',
  'Plain words from Cursor.'
])("another or missing source gives 'other': %s", async text => {
  const started = turns(await run(text)).filter(
    event => event['type'] === 'turn.started'
  )
  expect(started.at(-1)).toMatchObject({
    startedBy: { kind: 'vendor', cause: { what: 'other' } }
  })
})

test('a steer Cursor delivers inside the run stays in the turn', async () => {
  const started = turns(
    await run('Also check the tests', 'Also check the tests')
  ).filter(event => event['type'] === 'turn.started')
  expect(started).toHaveLength(1)
})

test('usage sums across a steer and starts fresh on a goal continuation', async () => {
  const steer = 'Also check the tests'
  const events = turns(await run(steer, steer, true))
  expect(events.filter(event => event['type'] === 'usage')).toMatchObject([
    { type: 'usage', turnId: 'turn-1', tokens: { input: 15, output: 2 } },
    {
      type: 'usage',
      turnId: 'turn-1/vendor-1',
      tokens: { input: 20, output: 1 }
    }
  ])
  expect(
    events.filter(event => event['type'] === 'turn.started')
  ).toMatchObject([
    { turnId: 'turn-1' },
    {
      turnId: 'turn-1/vendor-1',
      startedBy: { kind: 'vendor', cause: { what: 'goal' } }
    }
  ])
})
