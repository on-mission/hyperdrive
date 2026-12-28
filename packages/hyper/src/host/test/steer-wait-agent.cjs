const fs = require('node:fs')
const readline = require('node:readline')
const [provider, root, scenario] = process.argv.slice(2)
const say = frame => process.stdout.write(`${JSON.stringify(frame)}\n`)
const rpc = (id, result) => say({ jsonrpc: '2.0', id, result })
let prompt,
  steer,
  turn = 'turn'
const lines = readline.createInterface({ input: process.stdin })
lines.on('line', line => {
  const frame = JSON.parse(line)
  if (frame.method === 'initialize')
    return rpc(frame.id, {
      protocolVersion: 1,
      agentInfo: { version: '1.6.0' },
      agentCapabilities: {}
    })
  if (frame.method === 'thread/start')
    return rpc(frame.id, { thread: { id: 'thread' } })
  if (frame.method === 'account/rateLimits/read')
    return rpc(frame.id, { rateLimits: null })
  if (frame.method === 'session/new')
    return rpc(frame.id, { sessionId: 'thread' })
  if (frame.method === 'session/set_model') return rpc(frame.id, {})
  if (frame.kind === 'open') return say({ kind: 'opened', agentId: 'thread' })
  if (frame.method === 'turn/start') {
    if (scenario.startsWith('late-act-now') && prompt !== undefined) {
      turn = 'act-now'
      const started = {
        method: 'turn/started',
        params: { threadId: 'thread', turn: { id: turn } }
      }
      const echo = {
        method: 'item/completed',
        params: {
          threadId: 'thread',
          turnId: turn,
          item: {
            id: 'steer-echo',
            type: 'userMessage',
            clientId: steer.params.clientUserMessageId,
            content: steer.params.input
          }
        }
      }
      if (scenario === 'late-act-now-reply-first')
        rpc(frame.id, { turn: { id: turn } })
      process.stdout.write(
        `${JSON.stringify(started)}\n${JSON.stringify(echo)}\n`,
        () => fs.writeFileSync(`${root}/act-now-echo`, '')
      )
      if (scenario !== 'late-act-now-reply-first') {
        const gate = setInterval(() => {
          if (!fs.existsSync(`${root}/act-now-reply`)) return
          clearInterval(gate)
          rpc(frame.id, {
            turn: {
              id: scenario === 'late-act-now-other' ? 'another-turn' : turn
            }
          })
        }, 10)
      }
      return
    }
    prompt = frame.id
    rpc(frame.id, { turn: { id: turn } })
    say({
      method: 'turn/started',
      params: { threadId: 'thread', turn: { id: turn } }
    })
    if (scenario === 'legacy-unsettled')
      say({
        method: 'turn/started',
        params: { threadId: 'helper-thread', turn: { id: 'helper-live' } }
      })
    return
  }
  if (frame.kind === 'prompt') {
    prompt = frame.commandId
    return
  }
  if (frame.method === 'session/prompt') {
    if (prompt === undefined) {
      prompt = frame.id
      return
    }
    steer = frame
    fs.writeFileSync(`${root}/steer`, '')
    return
  }
  if (
    frame.method === 'turn/steer' ||
    frame.method === '_x.ai/interject' ||
    frame.kind === 'steer'
  ) {
    steer = frame
    fs.appendFileSync(`${root}/steer-writes`, 'steer\n')
    if (
      provider === 'codex' &&
      (scenario === 'accepted-stop' ||
        scenario.startsWith('late-act-now') ||
        scenario === 'legacy-unsettled')
    )
      rpc(frame.id, { turnId: turn })
    fs.writeFileSync(`${root}/steer`, '')
    return
  }
  if (
    frame.method === 'turn/interrupt' ||
    frame.method === 'session/cancel' ||
    frame.kind === 'interrupt'
  ) {
    if (provider === 'codex') {
      if (turn === 'act-now') {
        fs.appendFileSync(
          `${root}/act-now-interrupt`,
          `${frame.params.turnId}\n`
        )
        rpc(frame.id, {})
        return
      }
      rpc(frame.id, {})
      const end = {
        method: 'turn/completed',
        params: {
          threadId: 'thread',
          turn: { id: turn, status: 'interrupted', items: [], error: null }
        }
      }
      if (scenario === 'ack-at-end')
        process.stdout.write(
          JSON.stringify({ id: steer.id, result: {} }) +
            '\n' +
            JSON.stringify(end) +
            '\n'
        )
      else say(end)
    } else if (provider === 'cursor')
      say({ kind: 'turn-finished', status: 'cancelled', error: null })
    else {
      rpc(prompt, { stopReason: 'cancelled' })
      if (provider === 'antigravity' && steer)
        rpc(steer.id, { stopReason: 'cancelled' })
    }
    fs.writeFileSync(`${root}/ended`, '')
    if (provider !== 'antigravity') {
      const gate = setInterval(() => {
        if (!fs.existsSync(`${root}/answer`)) return
        clearInterval(gate)
        if (fs.readFileSync(`${root}/answer`, 'utf8') === 'delivered') {
          if (provider === 'cursor')
            say({
              kind: 'steer-result',
              commandId: steer.commandId,
              outcome: 'accepted'
            })
          else {
            rpc(steer.id, {})
            say({
              method: 'item/completed',
              params: {
                threadId: 'thread',
                turnId: turn,
                item: {
                  id: 'steer-echo',
                  type: 'userMessage',
                  clientId: steer.params.clientUserMessageId,
                  content: steer.params.input
                }
              }
            })
          }
        } else if (provider === 'cursor')
          say({
            kind: 'steer-unknown',
            commandId: steer.commandId,
            error: { message: 'fixture unknown' }
          })
        else
          say({
            jsonrpc: '2.0',
            id: steer.id,
            error: { code: -32603, message: 'fixture unknown' }
          })
      }, 10)
    }
    return
  }
  if (frame.id !== undefined) rpc(frame.id, {})
})
