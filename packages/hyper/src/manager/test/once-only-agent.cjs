const fs = require('node:fs')
const readline = require('node:readline')
const [dir, scenario] = process.argv.slice(2)
const say = frame => process.stdout.write(`${JSON.stringify(frame)}\n`)
let attempts = 0
readline.createInterface({ input: process.stdin }).on('line', line => {
  const frame = JSON.parse(line)
  if (frame.method === 'initialize') return say({ id: frame.id, result: {} })
  if (frame.method === 'account/rateLimits/read')
    return say({ id: frame.id, result: { rateLimits: null } })
  if (frame.method === 'thread/start')
    return say({ id: frame.id, result: { thread: { id: 'thread' } } })
  if (frame.method === 'thread/resume')
    return say({ id: frame.id, result: { thread: { id: 'thread' } } })
  if (frame.method === 'turn/start') {
    fs.appendFileSync(`${dir}/writes`, `${frame.id}\n`)
    attempts++
    if (scenario === 'receipt') {
      const turn = `turn-${attempts}`
      say({ id: frame.id, result: { turn: { id: turn } } })
      say({
        method: 'turn/started',
        params: { threadId: 'thread', turn: { id: turn } }
      })
      say({
        method: 'turn/completed',
        params: {
          threadId: 'thread',
          turn: { id: turn, status: 'completed', items: [], error: null }
        }
      })
      return
    }
    if (scenario.startsWith('reload') && attempts === 1)
      return say({
        id: frame.id,
        error: { code: -32600, message: 'thread not found: thread' }
      })
    fs.writeFileSync(`${dir}/submitted`, '')
    const gate = setInterval(() => {
      if (!fs.existsSync(`${dir}/start-turn`)) return
      clearInterval(gate)
      say({ id: frame.id, result: { turn: { id: 'turn' } } })
      say({
        method: 'turn/started',
        params: { threadId: 'thread', turn: { id: 'turn' } }
      })
    }, 10)
    return
  }
  if (frame.method === 'turn/interrupt') {
    fs.appendFileSync(`${dir}/interrupts`, `${frame.params.turnId}\n`)
    say({ id: frame.id, result: {} })
    say({
      method: 'turn/completed',
      params: {
        threadId: 'thread',
        turn: { id: 'turn', status: 'interrupted', items: [], error: null }
      }
    })
  }
})
