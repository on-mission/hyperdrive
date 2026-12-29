import { readFileSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, onTestFinished, test, vi } from 'vitest'
import { nodeStandIn } from '../../../test/node-stand-in.js'
import { createAntigravityServices } from '../services.js'

const sessionId = '11111111-1111-4111-8111-111111111111'

const history = vi.hoisted(() => ({
  records: [] as { vendorSessionId: string }[],
  calls: [] as string[]
}))

vi.mock('../history.js', () => ({
  readAntigravityHistory: async (input: { scratchId?: string }) => {
    history.calls.push(input.scratchId ?? '')
    return {
      records: history.records,
      sources: [
        {
          provider: 'antigravity',
          folders: ['Antigravity local history'],
          found: true,
          unlistedFolders: 0,
          files: 1,
          filesSkipped: 0,
          filesFromCache: 0,
          unreadableFiles: 0,
          failedFiles: 0,
          records: history.records.length,
          duplicates: 0,
          malformed: 0,
          pending: 0,
          earliestAt: null,
          durationMs: 0
        }
      ]
    }
  }
}))

const source = (
  mode: string,
  log: string,
  versionFailsOnce: boolean
) => `const fs = require('node:fs');
const mode = ${JSON.stringify(mode)};
const log = ${JSON.stringify(log)};
const versionCount = ${JSON.stringify(`${log}.versions`)};
const note = () => fs.appendFileSync(log, process.argv.slice(2).join(' ') + '\\n');
note();
if (process.argv.includes('--version')) {
  const next = Number(fs.existsSync(versionCount) ? fs.readFileSync(versionCount, 'utf8') : '0') + 1;
  fs.writeFileSync(versionCount, String(next));
  if (${versionFailsOnce ? 'true' : 'false'} && next === 1) process.exit(1);
  console.log('1.6.4');
  process.exit(0);
}
if (process.argv[2] === 'conversations' && process.argv[3] === 'clean') {
  const id = process.argv.at(-1);
  if (process.argv.includes('--help')) {
    console.log('Usage: conversations clean [id...]');
    process.exit(0);
  }
  if (process.argv.includes('--dry-run')) {
    if (mode === 'mismatch') {
      console.log('Matched 2 conversation(s) to delete\\n' + id + ' one\\nother two');
      process.exit(0);
    }
    console.log('Matched 1 conversation(s) to delete\\n' + id + ' (untitled)');
    process.exit(0);
  }
  if (process.argv.includes('--yes')) process.exit(0);
  process.exit(1);
}
const readline = require('node:readline');
const send = (id, result) => console.log(JSON.stringify({ jsonrpc: '2.0', id, result }));
readline.createInterface({ input: process.stdin }).on('line', line => {
  const { id, method } = JSON.parse(line);
  if (method === 'initialize') send(id, { authMethods: [{ id: 'oauth-personal' }] });
  if (method === 'session/new') {
    if (mode === 'signed-out') {
      console.log(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32000, message: 'Authentication required' } }));
      return;
    }
    send(id, {
      sessionId: ${JSON.stringify(sessionId)},
      models: { availableModels: [{ modelId: 'gemini-4-carbon', name: 'Carbon' }], currentModelId: 'gemini-4-carbon' },
      modes: { availableModes: [{ id: 'default' }], currentModeId: 'default' }
    });
  }
});
`

const open = async (mode: string, versionFailsOnce = false) => {
  history.records = []
  history.calls = []
  const dir = await mkdtemp(join(tmpdir(), 'hyper-agy-probe-'))
  const log = join(dir, 'argv.log')
  writeFileSync(log, '')
  let service: ReturnType<typeof createAntigravityServices> | undefined
  onTestFinished(async () => {
    await service?.close()
    await rm(dir, { recursive: true, force: true, maxRetries: 5 })
  })
  const executable = nodeStandIn(join(dir, 'agy'), {
    source: source(mode, log, versionFailsOnce)
  })
  service = createAntigravityServices({ clientName: 'test', executable })
  const lines = () =>
    readFileSync(log, 'utf8')
      .split('\n')
      .filter(line => line.length > 0)
  return { service, lines }
}

const signal = () => new AbortController().signal

test('a successful status probe deletes that session, and an unchanged binary is not versioned again', async () => {
  const { service, lines } = await open('signed-in')
  const first = await service.account.read(signal())
  const second = await service.account.read(signal())
  const catalogue = await service.models.catalogue({ signal: signal() })
  expect(first).toMatchObject({
    kind: 'installed',
    version: '1.6.4',
    signIn: { kind: 'signed-in' }
  })
  expect(second).toMatchObject({ version: '1.6.4' })
  expect(catalogue.models.map(model => model.id)).toEqual(['gemini-4-carbon'])
  expect(history.calls).toEqual([sessionId, sessionId, sessionId])
  expect(lines().filter(line => line === '--version')).toEqual(['--version'])
  expect(
    lines().filter(line => line.startsWith('conversations clean --yes'))
  ).toEqual([
    `conversations clean --yes ${sessionId}`,
    `conversations clean --yes ${sessionId}`,
    `conversations clean --yes ${sessionId}`
  ])
})

test('a signed-out refusal creates no session to delete', async () => {
  const { service, lines } = await open('signed-out')
  await expect(service.account.read(signal())).resolves.toMatchObject({
    kind: 'installed',
    version: '1.6.4',
    signIn: { kind: 'signed-out' }
  })
  expect(history.calls).toEqual([])
  expect(lines().some(line => line.startsWith('conversations clean'))).toBe(
    false
  )
})

test('a dry-run that does not name exactly one session refuses the delete', async () => {
  const { service, lines } = await open('mismatch')
  await expect(service.account.read(signal())).rejects.toThrow(
    'Antigravity did not confirm that exactly the scratch conversation could be deleted.'
  )
  expect(history.calls).toEqual([])
  expect(
    lines().some(line => line.startsWith('conversations clean --dry-run'))
  ).toBe(true)
  expect(
    lines().some(line => line.startsWith('conversations clean --yes'))
  ).toBe(false)
})

test('a probe session that already has usage is left in place', async () => {
  const { service, lines } = await open('signed-in')
  history.records = [{ vendorSessionId: sessionId }]
  await expect(service.account.read(signal())).rejects.toThrow(
    'Antigravity probe session has usage to preserve. Its conversation was kept.'
  )
  expect(history.calls).toEqual([sessionId])
  expect(
    lines().some(line => line.startsWith('conversations clean --yes'))
  ).toBe(false)
})

test('a version read that fails is tried again', async () => {
  const { service, lines } = await open('signed-in', true)
  const first = await service.account.read(signal())
  const second = await service.account.read(signal())
  const third = await service.account.read(signal())
  expect(first).toMatchObject({ kind: 'installed', version: undefined })
  expect(second).toMatchObject({ version: '1.6.4' })
  expect(third).toMatchObject({ version: '1.6.4' })
  expect(lines().filter(line => line === '--version')).toEqual([
    '--version',
    '--version'
  ])
})
