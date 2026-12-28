// Explicit opt-in. Deletes only the thread this process just created.
const { spawn, execFileSync } = require('node:child_process')
const { mkdtemp, rm } = require('node:fs/promises')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const readline = require('node:readline')
if (process.env.HYPER_CODEX_DELETE_PROBE !== '1')
  throw new Error(
    'Set HYPER_CODEX_DELETE_PROBE=1 to run the throwaway deletion probe.'
  )
;(async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'hyper-codex-delete-probe-'))
  const child = spawn(
    process.env.HYPER_CODEX_EXECUTABLE ||
      execFileSync('which', ['codex'], { encoding: 'utf8' }).trim(),
    ['--no-daemon', 'app-server', '--listen', 'stdio://'],
    { cwd, env: process.env, stdio: ['pipe', 'pipe', 'ignore'] }
  )
  const pending = new Map()
  let turnResolve
  let turnReject
  let ownedId
  let deleted = false
  let nextId = 0
  const turnEnd = new Promise((resolve, reject) => {
    turnResolve = resolve
    turnReject = reject
  })
  const timeout = setTimeout(() => {
    turnReject(new Error('probe timed out'))
    for (const p of pending.values()) p.reject(new Error('probe timed out'))
  }, 60000)
  const send = (method, params) =>
    new Promise((resolve, reject) => {
      const id = ++nextId
      pending.set(id, { resolve, reject })
      child.stdin.write(`${JSON.stringify({ id, method, params })}\n`)
    })
  readline.createInterface({ input: child.stdout }).on('line', line => {
    const frame = JSON.parse(line)
    if (frame.method === 'turn/completed') turnResolve(frame.params.turn)
    const p = pending.get(frame.id)
    if (p) {
      pending.delete(frame.id)
      if (frame.error)
        p.reject(new Error(`${frame.error.code}: ${frame.error.message}`))
      else p.resolve(frame.result)
    }
  })
  child.on('error', error => {
    turnReject(error)
    for (const p of pending.values()) p.reject(error)
  })
  try {
    await send('initialize', {
      clientInfo: {
        name: 'hyper-delete-probe',
        title: 'Hyper delete probe',
        version: '1'
      },
      capabilities: { experimentalApi: true }
    })
    child.stdin.write(`${JSON.stringify({ method: 'initialized' })}\n`)
    const started = await send('thread/start', {
      cwd,
      model: 'gpt-6.1-terra',
      approvalPolicy: 'never',
      sandbox: 'read-only',
      config: {},
      developerInstructions: 'Only answer the tiny request. Do not use tools.'
    })
    ownedId = started.thread.id
    if (typeof ownedId !== 'string' || !ownedId)
      throw new Error('thread/start did not return the created ID')
    await send('turn/start', {
      threadId: ownedId,
      input: [{ type: 'text', text: 'Say hi.' }],
      model: 'gpt-6.1-terra',
      summary: 'auto',
      sandboxPolicy: { type: 'readOnly' }
    })
    const turn = await turnEnd
    if (turn.status !== 'completed')
      throw new Error(`turn did not complete: ${turn.status}`)
    const query = { includedThreadIds: [ownedId], limit: 10 }
    const before = await send('thread/list', query)
    if (!before.data.some(thread => thread.id === ownedId))
      throw new Error(
        'created thread is not in the filtered list before deletion'
      )
    await send('thread/delete', { threadId: ownedId })
    deleted = true
    const after = await send('thread/list', query)
    if (after.data.some(thread => thread.id === ownedId))
      throw new Error('deleted thread remains in filtered list')
    console.log(
      JSON.stringify({
        cli: '0.177.4',
        ownedThreadId: ownedId,
        listedBefore: true,
        deleteSucceeded: true,
        listedAfter: false
      })
    )
  } finally {
    clearTimeout(timeout)
    child.stdin.end()
    child.kill('SIGTERM')
    await rm(cwd, { recursive: true, force: true })
    if (ownedId && !deleted)
      console.error(
        `Throwaway thread ${ownedId} was not deleted by this probe.`
      )
  }
})().catch(error => {
  console.error(String(error))
  process.exitCode = 1
})
