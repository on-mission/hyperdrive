// Offline load generator: reuses an actual 0.177.4 text-delta frame shape.
const fs = require('node:fs')
const readline = require('node:readline')
const rows = fs
  .readFileSync(process.argv[2], 'utf8')
  .trim()
  .split('\n')
  .map(JSON.parse)
let inputBytes = ''
let template
for (const row of rows) {
  if (row.kind !== 'bytes' || row.dir !== 'in') continue
  inputBytes += Buffer.from(row.bytes, 'base64').toString('utf8')
  const lines = inputBytes.split('\n')
  inputBytes = lines.pop()
  for (const line of lines) {
    const frame = JSON.parse(line)
    if (frame.method === 'item/agentMessage/delta') template ??= frame
  }
}
if (!template) throw new Error('fixture lacks a text delta')
const fragment = String(template.params.delta)
  .repeat(1100)
  .slice(0, 1100)
  .padEnd(1100, 'x')
const total = 4200
let sent = 0
let full = ''
let first = true
const emit = frame => process.stdout.write(`${JSON.stringify(frame)}\n`)
const thread = 'synthetic-thread'
function writeNext() {
  if (sent === total) {
    emit({
      method: 'item/completed',
      params: {
        threadId: thread,
        turnId: 'synthetic-turn',
        item: { type: 'agentMessage', id: 'synthetic-item', text: full }
      }
    })
    emit({
      method: 'turn/completed',
      params: {
        threadId: thread,
        turn: { id: 'synthetic-turn', status: 'completed', items: [] }
      }
    })
    return
  }
  sent++
  full += fragment
  emit({
    ...template,
    params: {
      ...template.params,
      threadId: thread,
      turnId: 'synthetic-turn',
      itemId: 'synthetic-item',
      delta: fragment
    }
  })
  setTimeout(writeNext, 2)
}
readline.createInterface({ input: process.stdin }).on('line', line => {
  const request = JSON.parse(line)
  if (request.method === 'initialize') emit({ id: request.id, result: {} })
  if (request.method === 'thread/start') {
    emit({ id: request.id, result: { thread: { id: thread } } })
    emit({ method: 'thread/started', params: { thread: { id: thread } } })
  }
  if (request.method === 'turn/start') {
    const turn = first ? 'synthetic-turn' : 'synthetic-second'
    emit({ id: request.id, result: { turn: { id: turn } } })
    emit({
      method: 'turn/started',
      params: { threadId: thread, turn: { id: turn } }
    })
    emit({
      method: 'item/started',
      params: {
        threadId: thread,
        turnId: turn,
        item: {
          type: 'agentMessage',
          id: first ? 'synthetic-item' : 'second-item',
          text: ''
        }
      }
    })
    if (first) {
      first = false
      writeNext()
    } else {
      emit({
        method: 'item/agentMessage/delta',
        params: {
          threadId: thread,
          turnId: turn,
          itemId: 'second-item',
          delta: 'hi'
        }
      })
      emit({
        method: 'item/completed',
        params: {
          threadId: thread,
          turnId: turn,
          item: { type: 'agentMessage', id: 'second-item', text: 'hi' }
        }
      })
      emit({
        method: 'turn/completed',
        params: {
          threadId: thread,
          turn: { id: turn, status: 'completed', items: [] }
        }
      })
    }
  }
})
