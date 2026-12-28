// Synthetic load generator, not Claude or an SDK session. Emits the worker
// envelope and SDK stream shapes captured in the real Claude fixtures.
const readline = require('node:readline')
const emit = frame => process.stdout.write(`${JSON.stringify(frame)}\n`)
const delta = 'x'.repeat(1100)
const total = 4200
let count = 0
let full = ''
function next() {
  if (count === total) {
    emit({
      kind: 'message',
      message: {
        type: 'assistant',
        message: {
          id: 'synthetic-message',
          content: [{ type: 'text', text: full }]
        }
      }
    })
    emit({ kind: 'message', message: { type: 'result', is_error: false } })
    return
  }
  count += 1
  full += delta
  emit({
    kind: 'message',
    message: {
      type: 'stream_event',
      api_message_id: 'synthetic-message',
      event: {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: delta }
      }
    }
  })
  setTimeout(next, 2)
}
readline.createInterface({ input: process.stdin }).on('line', line => {
  const frame = JSON.parse(line)
  if (frame.kind === 'start') emit({ kind: 'started' })
  if (frame.kind === 'input') {
    emit({
      kind: 'message',
      message: {
        type: 'system',
        subtype: 'init',
        session_id: 'synthetic-session'
      }
    })
    emit({
      kind: 'message',
      message: {
        type: 'stream_event',
        api_message_id: 'synthetic-message',
        event: {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'text', text: '' }
        }
      }
    })
    next()
  }
})
