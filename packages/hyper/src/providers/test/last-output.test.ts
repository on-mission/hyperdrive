import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { expect, test, vi } from 'vitest'
import type * as Platform from '../../platform/index.js'
import { testAgentEnvironment, testTempRoot } from '../../test/temp-root.js'
import { createAntigravityConnections } from '../antigravity/connection.js'
import { openAppServer } from '../codex/app-server.js'
import { probeGrok } from '../grok-cli/probe.js'
import { drainAfterExit } from '../process-output.js'

let current: Platform.RunningProcess
vi.mock('../../platform/index.js', async original => ({
  ...(await original<typeof Platform>()),
  startAttached: async () => current,
  stopProcess: async () => undefined
}))

test.each([
  ['codex', 'reply'],
  ['codex', 'error'],
  ['grok', 'reply'],
  ['grok', 'error'],
  ['antigravity', 'reply'],
  ['antigravity', 'error'],
  ['antigravity', 'paused']
] as const)('%s receives its complete buffered %s after exit', async (provider, outcome) => {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  const exit = Promise.withResolvers<Platform.ProcessExit>()
  const written = Promise.withResolvers<void>()
  current = { pid: 10001, stdin, stdout, stderr, exited: exit.promise }
  stdin.on('data', data => {
    const request = JSON.parse(String(data)) as { id: number }
    if (provider === 'grok' && request.id === 1) {
      stdout.write(JSON.stringify({ id: 1, result: { ready: true } }) + '\n')
      return
    }
    stdout.cork()
    if (outcome === 'paused') {
      stdout.pause()
      stdout.write(
        (
          JSON.stringify({
            jsonrpc: '2.0',
            method: 'notice',
            params: { text: 'x'.repeat(64) }
          }) + '\n'
        ).repeat(1500)
      )
    }
    if (outcome !== 'error')
      stdout.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: request.id,
          result: { ok: true }
        }) + '\n'
      )
    else {
      stderr.cork()
      stderr.write('last diagnostic')
    }
    written.resolve()
  })
  let operation: Promise<unknown>
  if (provider === 'codex') {
    const server = await openAppServer({
      clientName: 'test',
      executable: '/test'
    })
    operation = server.request('initialize', {
      clientInfo: { name: 'test', title: 'test', version: '1' },
      capabilities: { experimentalApi: false, optOutNotificationMethods: [] }
    })
  } else if (provider === 'antigravity') {
    const connections = createAntigravityConnections({
      executable: () => '/test',
      clientName: 'test'
    })
    operation = connections.openProbe(new AbortController().signal)
  } else {
    operation = probeGrok({
      executable: '/test',
      env: testAgentEnvironment(),
      signal: new AbortController().signal,
      onProcess: () => {}
    })
  }
  const result = operation.then(
    value => ({ value }),
    error => ({ error })
  )
  await written.promise
  exit.resolve({ status: 0, signal: null })
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
  stdout.uncork()
  stdout.end()
  stderr.uncork()
  stderr.end()
  const settled = await result
  if (outcome !== 'error') expect(settled).toHaveProperty('value')
  else
    expect(settled).toMatchObject({
      error: { message: expect.stringContaining('last diagnostic') }
    })
})

test('drains a paused real pipe after exit without waiting for a grandchild', async () => {
  const root = await mkdtemp(join(testTempRoot(), 'hyper-helper-output-'))
  const gate = join(root, 'release')
  const grandchild = `const fs=require('node:fs');const t=setInterval(()=>{if(fs.existsSync(${JSON.stringify(gate)})){clearInterval(t);process.exit(0)}},10)`
  const program = `const fs=require('node:fs'),{spawn}=require('node:child_process');process.stdin.once('data',()=>{spawn(process.execPath,['-e',${JSON.stringify(grandchild)}],{stdio:['ignore','inherit','inherit']}).unref();const b=Buffer.concat([Buffer.alloc(60*1024,65),Buffer.from('END-MARKER\\n')]);for(let n=0;n<b.length;)n+=fs.writeSync(1,b,n,b.length-n);process.exit(0)})`
  const child = spawn(process.execPath, ['-e', program], {
    stdio: ['pipe', 'pipe', 'pipe']
  })
  const exited = new Promise<Platform.ProcessExit>(resolve =>
    child.once('exit', (status, signal) => resolve({ status, signal }))
  )
  const closed = once(child, 'close')
  const chunks: Buffer[] = []
  child.stdout.pause()
  child.stdout.on('data', chunk => chunks.push(Buffer.from(chunk)))
  child.stderr.on('data', () => {})
  try {
    const drained = drainAfterExit({
      pid: child.pid!,
      stdin: child.stdin,
      stdout: child.stdout,
      stderr: child.stderr,
      exited
    })
    child.stdin.end('go')
    await drained
    expect(Buffer.concat(chunks).toString()).toBe(
      'A'.repeat(60 * 1024) + 'END-MARKER\n'
    )
    if (process.platform !== 'win32')
      expect(child.stdout.readableEnded).toBe(false)
  } finally {
    await writeFile(gate, '')
    await closed
    await rm(root, { recursive: true, force: true })
  }
}, 15000)

test('a continuously writing grandchild cannot hold the exit drain', async () => {
  const root = await mkdtemp(join(testTempRoot(), 'hyper-continuous-output-'))
  const gate = join(root, 'release')
  const grandchild = `const fs=require('node:fs');const b=Buffer.alloc(65536,120);function write(){if(fs.existsSync(${JSON.stringify(gate)}))return;fs.writeSync(1,b);setImmediate(write)}write()`
  const program = `const fs=require('node:fs'),{spawn}=require('node:child_process');fs.writeSync(1,'the helper answer\\n');spawn(process.execPath,['-e',${JSON.stringify(grandchild)}],{stdio:['ignore','inherit','inherit']}).unref();setTimeout(()=>process.exit(0),40)`
  const child = spawn(process.execPath, ['-e', program], {
    stdio: ['pipe', 'pipe', 'pipe']
  })
  let exited = false
  const exit = new Promise<Platform.ProcessExit>(resolve =>
    child.once('exit', (status, signal) => {
      exited = true
      resolve({ status, signal })
    })
  )
  const closed = once(child, 'close')
  let afterExit = 0
  let prefix = ''
  child.stdout.on('data', chunk => {
    if (exited) afterExit += chunk.length
    if (prefix.length < 18)
      prefix += chunk.toString().slice(0, 18 - prefix.length)
  })
  const stdoutListeners = child.stdout.listenerCount('data')
  const stderrListeners = child.stderr.listenerCount('data')
  try {
    await drainAfterExit({
      pid: child.pid!,
      stdin: child.stdin,
      stdout: child.stdout,
      stderr: child.stderr,
      exited: exit
    })
    expect(prefix).toBe('the helper answer\n')
    expect(child.stdout.listenerCount('data')).toBe(stdoutListeners)
    expect(child.stderr.listenerCount('data')).toBe(stderrListeners)
    // On Windows the parent's pipe can close with the child even if the
    // grandchild inherited stdout. The portable bound is tested below.
    if (process.platform !== 'win32') {
      await once(child.stdout, 'data')
      expect(afterExit).toBeGreaterThan(0)
    }
  } finally {
    await writeFile(gate, '')
    await closed
    await rm(root, { recursive: true, force: true })
  }
  // Hold data ready on every turn to exercise the byte bound itself.
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  const done = Promise.withResolvers<Platform.ProcessExit>()
  let bytes = 0
  let writing = true
  stdout.on('data', chunk => {
    bytes += chunk.length
  })
  const baseline = stdout.listenerCount('data')
  const drain = drainAfterExit({
    pid: 10002,
    stdin,
    stdout,
    stderr,
    exited: done.promise
  })
  done.resolve({ status: 0, signal: null })
  const writeAgain = () => {
    if (!writing) return
    stdout.write(Buffer.alloc(64 * 1024))
    setImmediate(writeAgain)
  }
  writeAgain()
  try {
    await drain
    expect(bytes).toBeGreaterThan(1024 * 1024)
    expect(stdout.listenerCount('data')).toBe(baseline)
    expect(stderr.listenerCount('data')).toBe(0)
  } finally {
    writing = false
    stdin.destroy()
    stdout.destroy()
    stderr.destroy()
  }
}, 15000)
