import { expect, test } from 'vitest'
import {
  changeSelectionInputSchema,
  startSessionInputSchema
} from '../../events/session-types.js'
import { settingsSchema } from '../../providers/catalogue.js'
import { serveRequestSchema } from '../wire.js'

test.each([
  '',
  false,
  7
])('start, change and switch share the same setting value schema: %j', value => {
  const settings = { effort: value }
  const start = {
    sessionId: 's',
    provider: 'p',
    folder: '/tmp',
    model: 'm',
    prompt: '',
    settings
  }
  const change = { sessionId: 's', model: 'm', settings }
  const changeWire = { operation: 'changeSelection', ...change }
  const startWire = { operation: 'startSession', ...start }
  const switchWire = {
    operation: 'switchSession',
    sessionId: 's',
    provider: 'p',
    model: 'm',
    settings,
    handoff: 'context',
    throughEventId: 'entry'
  }
  const expected = typeof value !== 'number'
  expect(settingsSchema.safeParse(settings).success).toBe(expected)
  expect(startSessionInputSchema.safeParse(start).success).toBe(expected)
  expect(changeSelectionInputSchema.safeParse(change).success).toBe(expected)
  expect(serveRequestSchema.safeParse(startWire).success).toBe(expected)
  expect(serveRequestSchema.safeParse(changeWire).success).toBe(expected)
  expect(serveRequestSchema.safeParse(switchWire).success).toBe(expected)
})
