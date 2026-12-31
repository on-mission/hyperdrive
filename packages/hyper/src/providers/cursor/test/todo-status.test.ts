import { expect, test } from 'vitest'
import { mapCursorUpdate, type Update } from '../events.js'

test('Cursor todo updates preserve the in-progress step in the plan', () => {
  // Recorded from SDK 1.6.1 on grok-4.7, with call IDs omitted or replaced.
  const todos = [
    { content: 'Draft', status: 'completed' },
    { content: 'Review', status: 'inProgress' },
    { content: 'Publish', status: 'pending' }
  ]
  const update: Update = {
    type: 'tool-call-completed',
    callId: 'todo-call',
    toolCall: {
      type: 'updateTodos',
      args: { todos },
      result: { status: 'success', value: { todos, totalCount: 3 } }
    }
  }

  const events = mapCursorUpdate('session', 'turn', 'grok-4.7', update)
  expect(events.find(event => event.type === 'plan')).toMatchObject({
    state: 'snapshot',
    steps: [
      { text: 'Draft', status: 'completed' },
      { text: 'Review', status: 'in_progress' },
      { text: 'Publish', status: 'pending' }
    ]
  })
})
