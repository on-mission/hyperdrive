import { type LogEntry, logEntrySchema } from '../../events/schema.js'

export const entry = (id: string, body: Record<string, unknown>): LogEntry =>
  logEntrySchema.parse({
    formatVersion: 1,
    id,
    sessionId: 'session-1',
    at: Number(id.match(/\d+/u)?.[0] ?? 0),
    ...body
  })

export const lateDecision = (): LogEntry[] => {
  const history = turns(['first', 'only the cache', 'third'])
  history.splice(
    2,
    0,
    entry('e40', {
      type: 'approval.requested',
      turnId: 'vendor-1',
      approvalId: 'a',
      subject: { kind: 'other', title: 'delete the build' },
      choices: []
    })
  )
  const secondStart = history.findIndex(item => item.id === 'e11')
  history.splice(
    secondStart + 1,
    0,
    entry('e41', {
      type: 'approval.resolved',
      turnId: 'vendor-1',
      approvalId: 'a',
      outcome: 'approved',
      choiceId: 'yes'
    })
  )
  return history
}

export const lateSteerBoundary = (): LogEntry[] => {
  const history = turns(['first', 'second', 'unused', 'fourth'])
  history.splice(
    history.findIndex(item => item.id === 'e20'),
    1
  )
  history.splice(
    history.findIndex(item => item.id === 'e12'),
    0,
    entry('e50', {
      type: 'message.user',
      messageId: 'steer',
      text: 'next turn steer',
      steer: true,
      turnId: 'vendor-3'
    })
  )
  history.splice(
    history.findIndex(item => item.id === 'e21'),
    0,
    entry('e51', {
      type: 'message.resolved',
      messageId: 'steer',
      outcome: 'delivered'
    })
  )
  return history
}

export const overlappingSteerBoundary = (): LogEntry[] => {
  const history = lateSteerBoundary()
  const start = history.splice(
    history.findIndex(item => item.id === 'e21'),
    1
  )[0]
  if (start === undefined) throw new Error('Missing third turn start')
  history.splice(
    history.findIndex(item => item.id === 'e12'),
    0,
    start
  )
  return history
}

export const reassignedLateSteer = (): LogEntry[] => {
  const history = turns(['first', 'unused', 'third'])
  history.splice(
    history.findIndex(item => item.id === 'e10'),
    1
  )
  history.splice(
    history.findIndex(item => item.id === 'e11'),
    0,
    entry('e50', {
      type: 'message.user',
      messageId: 'steer',
      text: 'late steer',
      steer: true,
      turnId: 'vendor-1'
    }),
    entry('e51', {
      type: 'message.resolved',
      messageId: 'steer',
      outcome: 'delivered'
    })
  )
  return history
}

export const turns = (messages: readonly string[]): LogEntry[] =>
  messages.flatMap((text, index) => {
    const base = index * 10
    const turnId = `vendor-${index + 1}`
    return [
      entry(`e${base}`, {
        type: 'message.user',
        messageId: `message-${index + 1}`,
        text,
        steer: false
      }),
      entry(`e${base + 1}`, { type: 'turn.started', turnId }),
      entry(`e${base + 2}`, {
        type: 'text.completed',
        turnId,
        text: `answer ${index + 1}`
      }),
      entry(`e${base + 3}`, {
        type: 'turn.completed',
        turnId,
        outcome: 'completed'
      })
    ]
  })
