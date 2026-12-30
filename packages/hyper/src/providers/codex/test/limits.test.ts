import { expect, test } from 'vitest'
import type { SessionId } from '../../../events/values.js'
import type {
  ConnectionId,
  Incarnation,
  RecordEntry
} from '../../../keeper/record.js'
import type { FoldContext } from '../../contract.js'
import { codex } from '../index.js'
import { accountLimitsFrom, limitsFromRead, mergeRateLimits } from '../usage.js'

const incarnation = 'limits-fixture' as Incarnation
const connection = 'stdio#0' as ConnectionId
const full = {
  rateLimits: {
    limitId: 'codex',
    planType: 'pro',
    primary: { usedPercent: 20, windowDurationMins: 300, resetsAt: 2000 },
    secondary: { usedPercent: 30, windowDurationMins: 10080, resetsAt: 3000 }
  },
  ordinaryUsageAllowed: true
}
const partial = {
  rateLimits: {
    limitId: 'codex',
    primary: { usedPercent: 40, windowDurationMins: 300, resetsAt: 2000 },
    secondary: null
  }
}
function fixture() {
  const provider = codex({ clientName: 'Hyper' })
  const { state } = provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'new',
    folder: '/',
    sessionId: 'session' as SessionId,
    incarnation,
    settings: {},
    tools: { tools: [], hash: '' }
  })
  const frame = (value: unknown, seq: number, dir: 'in' | 'out' = 'in') => {
    const entry: RecordEntry = {
      kind: 'bytes',
      dir,
      connection,
      opId: null,
      bytes: Buffer.from(`${JSON.stringify(value)}\n`),
      stamp: { seq, wallMs: seq, monoMs: seq, formatVersion: 1 }
    }
    const context: FoldContext = {
      incarnation,
      startByte: 0,
      anchorAt: byteOffset => ({
        incarnation,
        connection,
        dir,
        seq,
        byteOffset
      })
    }
    return provider.agent.fold.apply(state, entry, context).out
  }
  const event = (out: ReturnType<typeof frame>) =>
    out.find(item => item.type === 'event' && item.event.type === 'limits')
  frame(
    { id: 'limits/read/0', method: 'account/rateLimits/read', params: {} },
    1,
    'out'
  )
  return { provider, state, frame, event }
}

test('limits partial push preserves the other window and its timestamp', () => {
  const { frame, event } = fixture()
  frame({ id: 'limits/read/0', result: full }, 2)
  const expected = mergeRateLimits(
    mergeRateLimits(null, full, 2, 'full'),
    partial,
    3,
    'partial'
  )
  if (!expected) throw new Error('limits missing')
  expect(
    event(frame({ method: 'account/rateLimits/updated', params: partial }, 3))
  ).toMatchObject({
    type: 'event',
    event: { type: 'limits', ...accountLimitsFrom(expected) }
  })
})
test('limits push during the read is merged after the read', () => {
  const { frame, event } = fixture()
  expect(
    event(frame({ method: 'account/rateLimits/updated', params: partial }, 2))
  ).toBeUndefined()
  const expected = mergeRateLimits(
    mergeRateLimits(null, full, 3, 'full'),
    partial,
    2,
    'partial'
  )
  if (!expected) throw new Error('limits missing')
  expect(event(frame({ id: 'limits/read/0', result: full }, 3))).toMatchObject({
    type: 'event',
    event: { type: 'limits', ...accountLimitsFrom(expected) }
  })
})

test('a failed read retains the vendor error and later pushes still work', () => {
  const { frame, event } = fixture()
  const failure = {
    id: 'limits/read/0',
    error: { code: -1, message: 'unavailable' }
  }
  const out = frame(failure, 2)
  expect(out).toContainEqual(
    expect.objectContaining({ type: 'raw', frame: failure })
  )
  expect(out).toContainEqual(
    expect.objectContaining({
      type: 'event',
      event: expect.objectContaining({ type: 'error', message: 'unavailable' })
    })
  )
  expect(
    event(frame({ method: 'account/rateLimits/updated', params: partial }, 3))
  ).toBeDefined()
})

test('a stop is reported without inventing a percentage or reset', () => {
  const limits = limitsFromRead(
    {
      rateLimits: { rateLimitReachedType: 'rate_limit_reached' }
    },
    1
  )
  expect(
    limits.windows.find(window => window.name === 'rate_limit_reached')
  ).toMatchObject({
    status: 'rate_limit_reached',
    usedPercent: null,
    resetsAt: null
  })
})

test('a full plan with available credits never blocks the next prompt', () => {
  const { provider, state, frame } = fixture()
  frame(
    {
      id: 'limits/read/0',
      result: {
        rateLimits: {
          primary: { usedPercent: 100 },
          credits: { hasCredits: true, unlimited: false, balance: '1' },
          rateLimitReachedType: 'rate_limit_reached'
        },
        ordinaryUsageAllowed: false
      }
    },
    2
  )
  state.thread = 'thread'
  state.settings['sandbox'] = 'danger-full-access'
  const writes = provider.agent.driver.encode(
    state,
    { type: 'prompt', text: 'next' },
    'next'
  )
  if (!Array.isArray(writes) || !writes[0] || !('bytes' in writes[0]))
    throw new Error('prompt was blocked')
  expect(JSON.parse(Buffer.from(writes[0].bytes).toString())).toMatchObject({
    method: 'turn/start'
  })
})

test('multiple buckets and finite individual limits remain distinct across pushes', () => {
  const main = { limitId: 'codex', primary: { usedPercent: 10, resetsAt: 5 } }
  const other = {
    limitId: 'other',
    limitName: 'Other models',
    primary: { usedPercent: 20, resetsAt: 9 },
    individualLimit: { limit: '10', remainingPercent: 75, resetsAt: 12 }
  }
  const body = {
    rateLimits: main,
    rateLimitsByLimitId: { codex: main, other },
    future: true
  }
  const direct = limitsFromRead(body, 1)
  expect(direct.raw).toEqual(body)
  expect(direct.windows).toMatchObject([
    { name: 'primary', usedPercent: 10 },
    { name: 'other:primary', usedPercent: 20, label: { text: 'Other models' } },
    { name: 'other:individual', usedPercent: 25, resetsAt: 12000 }
  ])
  const held = mergeRateLimits(null, body, 1, 'full')
  const changed = mergeRateLimits(
    held,
    { rateLimits: { limitId: 'other', primary: { usedPercent: 30 } } },
    2,
    'partial'
  )
  if (!changed) throw new Error('missing limits')
  expect(accountLimitsFrom(changed).windows).toMatchObject([
    { name: 'primary', usedPercent: 10 },
    { name: 'other:primary', usedPercent: 30, resetsAt: 9000 },
    { name: 'other:individual', usedPercent: 25 }
  ])
  const unlimited = limitsFromRead(
    {
      rateLimits: {
        ...main,
        individualLimit: {
          limit: 'unlimited',
          remainingPercent: 100,
          resetsAt: 12
        }
      }
    },
    1
  )
  expect(unlimited.windows.some(window => window.name === 'individual')).toBe(
    false
  )
  const removed = mergeRateLimits(
    changed,
    {
      rateLimits: {
        limitId: 'other',
        individualLimit: {
          limit: 'unlimited',
          remainingPercent: 100,
          resetsAt: 12
        }
      }
    },
    3,
    'partial'
  )
  expect(
    removed?.windows.some(window => window.name === 'other:individual')
  ).toBe(false)
})

test('all rate-limit updates received during a read stay queued', () => {
  const { state, frame } = fixture()
  for (let i = 0; i < 40; i++)
    frame({ method: 'account/rateLimits/updated', params: partial }, i + 2)
  expect(state.limitsPending).toHaveLength(40)
})
