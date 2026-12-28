const fs = require('node:fs')
const readline = require('node:readline')
const emit = frame => process.stdout.write(`${JSON.stringify(frame)}\n`)
readline.createInterface({ input: process.stdin }).on('line', line => {
  const request = JSON.parse(line)
  if (request.method === 'initialize') emit({ id: request.id, result: {} })
  if (request.method === 'thread/start')
    emit({ id: request.id, result: { thread: { id: 'question-thread' } } })
  if (request.method === 'turn/start') {
    emit({ id: request.id, result: { turn: { id: 'question-turn' } } })
    emit({
      method: 'turn/started',
      params: { threadId: 'question-thread', turn: { id: 'question-turn' } }
    })
    emit({
      id: 17,
      method: 'item/tool/requestUserInput',
      params: {
        threadId: 'question-thread',
        turnId: 'question-turn',
        itemId: 'question-item',
        isBlocking: true,
        questions: [
          { id: 'q1', header: '', question: 'First?' },
          { id: 'q2', header: '', question: 'Second?' }
        ]
      }
    })
  }
  if (request.id === 17 && request.result) {
    fs.appendFileSync('question-replies', `${JSON.stringify(request.result)}\n`)
    emit({ method: 'serverRequest/resolved', params: { requestId: 17 } })
    emit({
      method: 'turn/completed',
      params: {
        threadId: 'question-thread',
        turn: { id: 'question-turn', status: 'completed', items: [] }
      }
    })
  }
})
