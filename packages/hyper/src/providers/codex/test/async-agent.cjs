const fs = require('node:fs')
const readline = require('node:readline')
const emit = frame => process.stdout.write(`${JSON.stringify(frame)}\n`)
let turn = 0
readline.createInterface({ input: process.stdin }).on('line', line => {
  const request = JSON.parse(line)
  if (request.method === 'initialize') emit({ id: request.id, result: {} })
  if (request.method === 'thread/start')
    emit({ id: request.id, result: { thread: { id: 'async-thread' } } })
  if (request.method === 'turn/start') {
    turn++
    const id = `async-turn-${turn}`
    if (turn > 1)
      fs.appendFileSync(
        'async-replies',
        `${JSON.stringify(request.params.input)}\n`
      )
    emit({ id: request.id, result: { turn: { id } } })
    emit({
      method: 'turn/started',
      params: { threadId: 'async-thread', turn: { id } }
    })
    if (turn === 1)
      emit({
        method: 'item/completed',
        params: {
          threadId: 'async-thread',
          turnId: id,
          item: {
            type: 'agentMessage',
            id: 'async-item',
            text: 'Continue?',
            delivery: 'async',
            questions: [{ title: 'Continue?', options: [] }]
          }
        }
      })
    emit({
      method: 'turn/completed',
      params: {
        threadId: 'async-thread',
        turn: { id, status: 'completed', items: [] }
      }
    })
  }
})
