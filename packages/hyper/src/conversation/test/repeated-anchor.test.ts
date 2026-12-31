import { expect, test } from 'vitest'
import { planSwitch } from '../switch.js'
import { entry, turns } from './history-fixture.js'
import { fakeHost, name, sessionId } from './turn-index-fake-host.js'

test('a handoff back to a provider starts after the first entry with the id it saw last', async () => {
  const history = turns(['one', 'two', 'three'])
  const seen = history[3]!
  const log = [
    ...history.slice(0, 4),
    entry('e80', {
      type: 'session.switched',
      from: {
        bindingId: 'root',
        provider: 'fake',
        model: 'm',
        modelName: name('fake', 'm'),
        seenThrough: seen.id
      },
      to: {
        bindingId: 'second',
        provider: 'other',
        model: 'm',
        modelName: name('other', 'm'),
        settings: {},
        resumed: false
      },
      mode: 'full',
      turns: { first: 'T1', last: 'T1' },
      attachments: [],
      forkSummary: 'unsupported',
      handoff: 'text',
      estimatedTokens: 1
    }),
    ...history.slice(4, 8),
    // The same id again, after the second turn.
    entry(seen.id, { type: 'notice', message: 'repeated' }),
    ...history.slice(8)
  ]
  const { host } = fakeHost(log)
  const resume = { vendorSessionId: 'first' }
  const facts = await planSwitch(
    {
      ...host,
      *historyPages(...args: Parameters<typeof host.historyPages>) {
        for (const page of host.historyPages(...args))
          yield page.map(row => ({
            type: 'change' as const,
            cursor: row.cursor,
            incarnation: row.incarnation,
            definition: row.definition,
            resume,
            change: log[row.cursor.entry - 1] as never
          }))
      }
    } as typeof host,
    { sessionId, provider: 'fake' },
    { catalogue: async () => undefined, nameModel: name }
  )
  expect(facts).toMatchObject({ mode: 'delta', fromTurn: 'T2', toTurn: 'T3' })
})
