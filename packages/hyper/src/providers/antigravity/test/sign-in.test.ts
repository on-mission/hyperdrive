import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, onTestFinished, test, vi } from 'vitest'
import { nodeStandIn } from '../../../test/node-stand-in.js'
import { createAntigravityServices } from '../services.js'

const standIn = async (mode: string) => {
  vi.stubEnv('TERM', 'xterm')
  onTestFinished(() => {
    vi.unstubAllEnvs()
  })
  const dir = await mkdtemp(join(tmpdir(), 'hyper-agy-auth-'))
  const script = `const readline = require('node:readline');
const mode = ${JSON.stringify(mode)};
if (process.argv.includes('--version')) { console.log('1.6.0'); process.exit(0); }
const send = (id, result) => console.log(JSON.stringify({jsonrpc:'2.0', id, result}));
readline.createInterface({ input: process.stdin }).on('line', line => {
 const { id, method, params } = JSON.parse(line);
 if (method === 'initialize') send(id, {authMethods:[{id:'oauth-personal'}]});
 if (method === 'session/new') {
  if (mode === 'signed-out') console.log(JSON.stringify({jsonrpc:'2.0',id,error:{code:-32000,message:'Authentication required'}}));
  else send(id, {sessionId:'test-session'});
 }
 if (method === 'authenticate') {
  if (process.env.TERM) process.exit(4);
  if (params.methodId !== 'oauth-personal') process.exit(3);
  if (mode === 'exit') { process.stderr.write('vendor failure\\n'); process.exit(7); }
  if (mode === 'error') { process.stderr.write('vendor detail\\n'); setTimeout(() => console.log(JSON.stringify({jsonrpc:'2.0',id,error:{code:-32001,message:'vendor refused'}})), 20); return; }
  if (mode === 'no-link') { process.stderr.write('no link\\n'); send(id, {}); return; }
  process.stderr.write('Open: https://example.test/aut');
  setTimeout(() => { process.stderr.write('h?x=1\\n'); if (mode !== 'hold') send(id, {}); }, 20);
 }
});
`
  let service: ReturnType<typeof createAntigravityServices> | undefined
  onTestFinished(async () => {
    await service?.close()
    await rm(dir, { recursive: true, force: true, maxRetries: 5 })
  })
  const executable = nodeStandIn(join(dir, 'agy'), { source: script })
  service = createAntigravityServices({ clientName: 'test', executable })
  return service
}

test('publishes the complete fragmented link and confirms sign-in', async () => {
  const service = await standIn('success')
  const started = await service.account.signIn.start({
    signal: new AbortController().signal
  })
  expect(started.next).toBe('in-browser')
  if (started.next !== 'in-browser') throw new Error('wrong sign-in lane')
  expect(await started.link).toBe('https://example.test/auth?x=1')
  expect(await started.finished).toBe('signed-in')
})

test('cancellation stops the held authentication', async () => {
  const service = await standIn('hold')
  const started = await service.account.signIn.start({
    signal: new AbortController().signal
  })
  await expect(
    service.account.signIn.start({ signal: new AbortController().signal })
  ).rejects.toMatchObject({ kind: 'already-running' })
  await service.account.signIn.cancel()
  expect(await started.finished).toBe('cancelled')
})

test('does not report success when the account probe is signed out', async () => {
  const service = await standIn('signed-out')
  const started = await service.account.signIn.start({
    signal: new AbortController().signal
  })
  await expect(started.finished).rejects.toThrow(
    'Antigravity did not confirm sign-in.'
  )
})

test('browser sign-in succeeds without a link', async () => {
  const service = await standIn('no-link')
  const started = await service.account.signIn.start({
    signal: new AbortController().signal
  })
  expect(started.next).toBe('in-browser')
  if (started.next !== 'in-browser') throw new Error('wrong sign-in lane')
  expect(await started.finished).toBe('signed-in')
  expect(await started.link).toBeNull()
})

test('authenticate error retains stderr and the vendor error', async () => {
  const service = await standIn('error')
  const started = await service.account.signIn.start({
    signal: new AbortController().signal
  })
  const failure = await started.finished.catch(error => error)
  expect(failure.message).toContain('vendor refused')
  expect(failure.message).toContain('vendor detail')
})

test('reports the exit code and stderr if authentication exits', async () => {
  const service = await standIn('exit')
  const started = await service.account.signIn.start({
    signal: new AbortController().signal
  })
  await expect(started.finished).rejects.toThrow(/exit 7[\s\S]*vendor failure/)
})
