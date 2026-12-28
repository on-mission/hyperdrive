const fs = require('node:fs')
const readline = require('node:readline')
const frames = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'))
const helperStart = frames.find(frame => frame.method === 'turn/started')
const collab = frames.find(
  frame => frame.params?.item?.type === 'collabAgentToolCall'
)
const root = collab.params.threadId
const rootTurn = collab.params.turnId
const helper = helperStart.params.threadId
const helperTurn = helperStart.params.turn.id
const emit = frame => process.stdout.write(`${JSON.stringify(frame)}\n`)
const request = (id, method, params) =>
  emit({
    id,
    method,
    params: {
      threadId: helper,
      turnId: helperTurn,
      itemId: `item-${id}`,
      ...params
    }
  })
readline.createInterface({ input: process.stdin }).on('line', line => {
  const frame = JSON.parse(line)
  if (frame.method === 'initialize') emit({ id: frame.id, result: {} })
  if (frame.method === 'config/read')
    emit({ id: frame.id, result: { config: {} } })
  if (frame.method === 'experimentalFeature/list')
    emit({ id: frame.id, result: { data: [], nextCursor: null } })
  if (frame.method === 'thread/start')
    emit({ id: frame.id, result: { thread: { id: root } } })
  if (frame.method === 'turn/start') {
    emit({ id: frame.id, result: { turn: { id: rootTurn } } })
    emit({
      method: 'turn/started',
      params: { threadId: root, turn: { id: rootTurn } }
    })
    emit({
      method: 'item/started',
      params: {
        threadId: root,
        turnId: rootTurn,
        item: {
          type: 'collabAgentToolCall',
          id: 'spawn',
          tool: 'spawnAgent',
          status: 'inProgress',
          receiverThreadIds: [helper],
          prompt: 'help'
        }
      }
    })
    emit(helperStart)
    emit({
      method: 'turn/completed',
      params: {
        threadId: root,
        turn: { id: rootTurn, status: 'completed', items: [] }
      }
    })
    request(1, 'item/tool/call', {
      callId: 'helper-call',
      tool: 'fixture_ping',
      arguments: {}
    })
  }
  if (frame.id === 1 && frame.result) {
    fs.appendFileSync(
      'helper-replies',
      JSON.stringify({ id: 1, result: frame.result }) + '\n'
    )
    request(2, 'item/commandExecution/requestApproval', {
      kind: 'command',
      command: 'echo hi',
      cwd: '/tmp',
      reason: 'fixture',
      availableDecisions: ['accept', 'decline', 'cancel']
    })
  }
  if (frame.id === 2 && frame.result) {
    fs.appendFileSync(
      'helper-replies',
      JSON.stringify({ id: 2, result: frame.result }) + '\n'
    )
    request(3, 'item/tool/requestUserInput', {
      isBlocking: true,
      questions: [{ id: 'q', header: '', question: 'Helper question?' }]
    })
  }
  if (frame.id === 3 && frame.result) {
    fs.appendFileSync(
      'helper-replies',
      JSON.stringify({ id: 3, result: frame.result }) + '\n'
    )
    emit({
      method: 'turn/completed',
      params: {
        threadId: helper,
        turn: { id: helperTurn, status: 'completed', items: [] }
      }
    })
  }
})
