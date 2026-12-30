import { expect, test } from 'vitest'
import { logEntrySchema } from '../../../events/schema.js'
import type { SessionId } from '../../../events/values.js'
import type { ConnectionId, Incarnation } from '../../../keeper/record.js'
import { CodexFailure } from '../failure.js'
import { codex } from '../index.js'

const sessionId = 'failure-fixture' as SessionId
const incarnation = 'failure-fixture' as Incarnation
const connection = 'stdio#0' as ConnectionId

const fixture = () => {
  const { fold } = codex({ clientName: 'Hyper' }).agent
  let { state } = fold.initial({
    nodeBinary: process.execPath,
    mode: 'continue',
    sessionId,
    incarnation,
    folder: '/',
    settings: {},
    tools: { tools: [], hash: '' },
    body: { thread: 'root', settings: {} }
  })
  let seq = 0
  const feed = (frame: unknown, dir: 'in' | 'out' = 'in') => {
    const current = seq++
    const result = fold.apply(
      state,
      {
        kind: 'bytes',
        dir,
        connection,
        opId: null,
        bytes: Buffer.from(`${JSON.stringify(frame)}\n`),
        stamp: {
          seq: current,
          wallMs: current,
          monoMs: current,
          formatVersion: 1
        }
      },
      {
        incarnation,
        startByte: 0,
        anchorAt: byteOffset => ({
          incarnation,
          connection,
          dir,
          seq: current,
          byteOffset
        })
      }
    )
    state = result.state
    return result.out
  }
  const readFailure = (out: ReturnType<typeof feed>) => {
    const completed = out.find(
      item => item.type === 'event' && item.event.type === 'turn.completed'
    )
    if (completed?.type !== 'event') throw new Error('Expected a failed turn')
    const entry = logEntrySchema.parse({
      ...completed.event,
      sessionId,
      at: seq,
      formatVersion: 1,
      id: 'failure-event'
    })
    if (entry.type !== 'turn.completed' || entry.outcome !== 'failed')
      throw new Error('Expected a failed turn')
    return entry.failure
  }
  const complete = (error: unknown) =>
    readFailure(
      feed({
        method: 'turn/completed',
        params: {
          threadId: 'root',
          turn: { id: 'turn', status: 'failed', error, items: [] }
        }
      })
    )
  return { feed, complete, readFailure }
}

const cases = [
  ['unauthorized', 'signed-out'],
  ['usageLimitExceeded', 'limit-reached'],
  ['gatewaySpendLimitExceeded', 'limit-reached'],
  ['contextWindowExceeded', 'context-too-long'],
  ['modelNotFound', 'model-unavailable'],
  ['futureVariant', 'other']
] as const

test('a connection failure carrying the vendor 401 is signed-out', () => {
  // Codex 0.179 signed out: the as-is turn error.
  const error = {
    message:
      'unexpected status 401 Unauthorized: Missing bearer or basic authentication in header',
    codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 401 } },
    additionalDetails: null
  }
  expect(fixture().complete(error)).toMatchObject({
    kind: 'signed-out',
    vendorCode: 'httpConnectionFailed',
    raw: error
  })
  expect(
    fixture().complete({
      ...error,
      codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 502 } }
    })
  ).toMatchObject({ kind: 'provider-unavailable' })
})

test.each(
  cases
)('%s classifies a terminal turn and a refused prompt as %s', (variant, kind) => {
  const error = {
    message: 'vendor message  \noriginal whitespace',
    codexErrorInfo: variant,
    extra: { unrecognized: [1, null, false] }
  }
  expect(fixture().complete(error)).toMatchObject({
    kind,
    provider: 'codex',
    sessionId,
    turnId: 'turn',
    vendorCode: variant,
    message: error.message,
    raw: error
  })
  const { feed, readFailure } = fixture()
  feed(
    {
      id: 'command/prompt/0',
      method: 'turn/start',
      params: { threadId: 'root' }
    },
    'out'
  )
  const rpc = {
    code: -32600,
    message: error.message,
    data: error,
    requestData: [1, 2]
  }
  expect(
    readFailure(feed({ id: 'command/prompt/0', error: rpc }))
  ).toMatchObject({
    kind,
    message: error.message,
    vendorCode: -32600,
    raw: rpc
  })
})

test('turn failure keeps the completion message while using earlier structured code', () => {
  const { feed, complete } = fixture()
  const earlier = {
    message: 'earlier details',
    codexErrorInfo: { usageLimitExceeded: { httpStatusCode: 429 } },
    unknown: 'preserved'
  }
  feed({
    method: 'turn/started',
    params: { threadId: 'root', turn: { id: 'turn' } }
  })
  feed({
    method: 'account/rateLimits/updated',
    params: { rateLimits: { rateLimitReachedType: 'rate_limit_reached' } }
  })
  feed({
    method: 'error',
    params: {
      threadId: 'root',
      turnId: 'turn',
      willRetry: false,
      error: earlier
    }
  })
  const completion = {
    message:
      "You've hit your usage limit. Upgrade to Pro or try again at Nov 11th, 2026 3:37 PM.",
    codexErrorInfo: null
  }
  const failure = complete(completion)
  expect(failure).toMatchObject({
    message: completion.message,
    kind: 'limit-reached',
    // Codex drops the seconds: the first whole minute past the reset.
    resetsAt: new Date(2026, 10, 11, 15, 38).getTime(),
    vendorCode: 'usageLimitExceeded',
    raw: { completion, earlier }
  })
  // Codex's stop word names no window, so no limit is named.
  expect(failure).not.toHaveProperty('limit')
})

test("a limit's reset is read only from Codex's own sentence", () => {
  const { resetFromMessage } = CodexFailure
  const at = new Date(2026, 11, 26, 9, 5).getTime()
  expect(
    resetFromMessage("You've hit your usage limit. Try again at 3:37 PM.", at)
  ).toBe(new Date(2026, 11, 26, 15, 38).getTime())
  expect(resetFromMessage('Try again at Jan 1st, 2027 12:00 AM.', at)).toBe(
    new Date(2027, 0, 1, 0, 1).getTime()
  )
  expect(
    resetFromMessage('Try again at Nov 11st, 2026 3:37 PM.', at)
  ).toBeNull()
  expect(resetFromMessage('Try again at 13:37 PM.', at)).toBeNull()
  expect(resetFromMessage('Try again later.', at)).toBeNull()
  // A sentence earlier in the text never wins over Codex's closing one.
  expect(
    resetFromMessage(
      'Tip: try again at 9:00 AM. You have hit your usage limit. Try again at 3:37 PM.',
      at
    )
  ).toBe(new Date(2026, 11, 26, 15, 38).getTime())
})
