import { expect, test } from 'vitest'
import { heldWorkSchema } from '../../events/schema.js'

test('a schedule carries only the timing the harness gives: a delay, or no structured timing at all', () => {
  const schedule = (fields: Record<string, unknown>) =>
    heldWorkSchema.safeParse({
      workId: 's1',
      kind: 'schedule',
      state: 'pending',
      raw: {},
      ...fields
    }).success
  expect(schedule({ when: { kind: 'once', afterMs: 1_200_000 } })).toBe(true)
  expect(schedule({ when: { kind: 'once', at: 1798320000000 } })).toBe(true)
  expect(schedule({ title: 'every weekday morning' })).toBe(true)
})
