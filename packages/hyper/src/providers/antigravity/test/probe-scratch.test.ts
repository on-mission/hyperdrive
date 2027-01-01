import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, onTestFinished, test, vi } from 'vitest'
import { HyperFailure } from '../../../failure.js'
import { dataFolder } from '../../../platform/data-folder.js'
import { nodeStandIn } from '../../../test/node-stand-in.js'
import { antigravityProviderId } from '../provider-id.js'
import { createAntigravityServices } from '../services.js'

const resolved = vi.hoisted(() => ({
  calls: 0,
  allowed: 1,
  path: '',
  launches: [] as Record<string, string>[],
  commands: [] as { argv: readonly string[]; env: Record<string, string> }[]
}))

vi.mock('../../../platform/index.js', async original => {
  const actual = await original<typeof import('../../../platform/index.js')>()
  return {
    ...actual,
    findExecutable: (request: Parameters<typeof actual.findExecutable>[0]) => {
      resolved.calls += 1
      if (resolved.calls > resolved.allowed)
        return '/missing/agy-should-not-run'
      return resolved.path || actual.findExecutable(request)
    },
    runCommand: (input: {
      argv: readonly string[]
      env: Record<string, string>
    }) => {
      resolved.commands.push({ argv: input.argv, env: input.env })
      return actual.runCommand(input)
    },
    startAttached: (input: {
      argv: readonly string[]
      env?: Record<string, string>
      recordStart?: true
    }) => {
      if (input.env !== undefined) resolved.launches.push(input.env)
      return actual.startAttached(input)
    }
  }
})

const sessionId = '11111111-1111-4111-8111-111111111111'

const history = vi.hoisted(() => ({
  records: [] as { vendorSessionId: string }[],
  calls: [] as string[],
  envs: [] as Record<string, string>[],
  swapHome: false
}))

vi.mock('../history.js', () => ({
  readAntigravityHistory: async (input: {
    scratchId?: string
    env?: Record<string, string>
  }) => {
    history.calls.push(input.scratchId ?? '')
    if (input.env !== undefined) history.envs.push(input.env)
    if (history.swapHome)
      process.env['HOME'] = `/tmp/hyper-agy-profile-${history.envs.length}`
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
  if (process.argv.includes('--dry-run') && mode === 'fail-after-delete' && fs.existsSync(log + '.gone')) {
    process.stderr.write('Error: conversation "' + id + '" not found');
    process.exit(1);
  }
  if (process.argv.includes('--dry-run')) {
    const header = 'Matched 1 conversation(s) to delete (416.0 KB on disk):';
    const columns = '  ID                                    SIZE      MODIFIED    ROLE  TITLE';
    const row = (value) => '  ' + value + '  416.0 KB  2026-12-29  main  (untitled)';
    const footer = 'Dry run only; no changes made.';
    const other = '22222222-2222-4222-8222-222222222222';
    const document = (body) => console.log(body.join('\\n'));
    if (mode === 'two-ids') {
      document([header, columns, row(id), row(other), '', footer]);
      process.exit(0);
    }
    if (mode === 'conflicting-counts') {
      document([
        'Matched 2 conversation(s) to delete (832.0 KB on disk):',
        header,
        columns,
        row(id),
        '',
        footer
      ]);
      process.exit(0);
    }
    if (mode === 'truncated' || mode === 'limits-and-cleanup' || mode === 'catalogue-and-cleanup') {
      document([header, columns, '  ' + id]);
      process.exit(0);
    }
    document([header, columns, row(id), '', footer]);
    process.exit(0);
  }
  if (process.argv.includes('--yes') && mode === 'flaky-delete') {
    const count = Number(fs.existsSync(log + '.yes') ? fs.readFileSync(log + '.yes', 'utf8') : '0') + 1;
    fs.writeFileSync(log + '.yes', String(count));
    if (count < 3) {
      process.stderr.write('1 error(s) occurred during delete');
      process.exit(1);
    }
    process.exit(0);
  }
  if (process.argv.includes('--yes') && mode === 'fail-after-delete') {
    fs.writeFileSync(log + '.gone', '');
    process.stderr.write('1 error(s) occurred during delete');
    process.exit(1);
  }
  if (process.argv.includes('--yes') && mode === 'refuse-while-flagged') {
    const flag = process.env.HYPER_TEST_REFUSE;
    if (flag && fs.existsSync(flag)) {
      process.stderr.write('1 error(s) occurred during delete');
      process.exit(1);
    }
    process.exit(0);
  }
  if (process.argv.includes('--yes') && mode === 'slow-delete') {
    require('node:child_process').execFileSync('/bin/sleep', ['0.2']);
    fs.appendFileSync(log, 'deleted ' + id + '\\n');
    process.exit(0);
  }
  if (process.argv.includes('--yes') && mode === 'delete-fails') {
    process.stderr.write('1 error(s) occurred during delete');
    process.exit(1);
  }
  if (process.argv.includes('--yes')) process.exit(0);
  process.exit(1);
}
if (process.argv[2] === 'usage' && mode === 'limits-and-cleanup') {
  process.stderr.write('usage read failed for the test');
  process.exit(1);
}
const readline = require('node:readline');
const send = (id, result) => console.log(JSON.stringify({ jsonrpc: '2.0', id, result }));
readline.createInterface({ input: process.stdin }).on('line', line => {
  const { id, method } = JSON.parse(line);
  if (method === 'initialize') send(id, { authMethods: [{ id: 'oauth-personal' }] });
  if (method === 'session/new') {
    const sid = mode === 'refuse-while-flagged' ? require('node:crypto').randomUUID() : ${JSON.stringify(sessionId)};
    fs.appendFileSync(log, 'session ' + sid + '\\n');
    if (mode === 'signed-out') {
      console.log(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32000, message: 'Authentication required' } }));
      return;
    }
    if (mode === 'catalogue-and-cleanup') {
      send(id, { sessionId: sid });
      return;
    }
    send(id, {
      sessionId: sid,
      models: { availableModels: [{ modelId: 'gemini-4-carbon', name: 'Carbon' }], currentModelId: 'gemini-4-carbon' },
      modes: { availableModes: [{ id: 'default' }], currentModeId: 'default' }
    });
  }
});
`

const open = async (
  mode: string,
  versionFailsOnce = false,
  resolutions = 1,
  extra: { dataDirectory?: string } = {}
) => {
  const reports: string[] = []
  history.records = []
  history.calls = []
  history.envs = []
  history.swapHome = false
  resolved.calls = 0
  resolved.allowed = resolutions
  resolved.launches = []
  resolved.commands = []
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
  resolved.path = executable
  service = createAntigravityServices(
    { clientName: 'test', executable, ...extra },
    line => reports.push(line),
    { cleanupRetryDelaysMs: [1, 1, 1] }
  )
  const lines = () =>
    readFileSync(log, 'utf8')
      .split('\n')
      .filter(line => line.length > 0)
  return { service, lines, reports }
}

const signal = () => new AbortController().signal

test('a successful status probe deletes that session, and an unchanged binary is not versioned again', async () => {
  const home = process.env['HOME']
  onTestFinished(() => {
    if (home === undefined) delete process.env['HOME']
    else process.env['HOME'] = home
  })
  const { service, lines } = await open('signed-in', false, 3)
  history.swapHome = true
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
  expect(resolved.calls).toBe(3)
  expect(history.envs).toHaveLength(3)
  for (const env of history.envs) {
    expect(
      resolved.launches.filter(launch => launch['HOME'] === env['HOME'])
    ).toHaveLength(1)
    const preview = resolved.commands.filter(
      command =>
        command.argv.includes('--dry-run') &&
        command.env['HOME'] === env['HOME']
    )
    const deleted = resolved.commands.filter(
      command =>
        command.argv.includes('--yes') && command.env['HOME'] === env['HOME']
    )
    expect(preview).toHaveLength(1)
    expect(deleted).toHaveLength(1)
  }
  expect(history.envs.map(env => env['HOME'])).toEqual([
    home,
    '/tmp/hyper-agy-profile-1',
    '/tmp/hyper-agy-profile-2'
  ])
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

test.each([
  ['two-ids', 'two ids under a Matched 1 header'],
  ['conflicting-counts', 'a Matched 2 header and a Matched 1 header'],
  ['truncated', 'output that ends at the probe id']
])('a dry-run with %s refuses the delete and keeps the status answer', async mode => {
  const { service, lines, reports } = await open(mode)
  await expect(service.account.read(signal())).resolves.toMatchObject({
    kind: 'installed',
    signIn: { kind: 'signed-in' }
  })
  expect(reports).toEqual([
    'hyper antigravity: diagnostic: probe cleanup: Antigravity did not confirm that exactly the scratch conversation could be deleted.'
  ])
  expect(history.calls).toEqual([])
  expect(
    lines().some(line => line.startsWith('conversations clean --dry-run'))
  ).toBe(true)
  expect(
    lines().some(line => line.startsWith('conversations clean --yes'))
  ).toBe(false)
  expect(resolved.calls).toBe(1)
})

test('a probe session that already has usage is left in place', async () => {
  const { service, lines, reports } = await open('signed-in')
  history.records = [{ vendorSessionId: sessionId }]
  await expect(service.account.read(signal())).resolves.toMatchObject({
    kind: 'installed',
    signIn: { kind: 'signed-in' }
  })
  expect(reports).toEqual([
    'hyper antigravity: diagnostic: probe cleanup: Antigravity probe session has usage to preserve. Its conversation was kept.'
  ])
  expect(history.calls).toEqual([sessionId])
  expect(
    lines().some(line => line.startsWith('conversations clean --yes'))
  ).toBe(false)
})

test('a status answer is kept when deleting its probe session fails', async () => {
  const { service, lines, reports } = await open('delete-fails')
  await expect(service.account.read(signal())).resolves.toMatchObject({
    kind: 'installed',
    signIn: { kind: 'signed-in' }
  })
  expect(
    lines().some(line => line.startsWith('conversations clean --yes'))
  ).toBe(true)
  expect(reports).toEqual([
    expect.stringContaining('1 error(s) occurred during delete')
  ])
})

test('a catalogue answer is kept when deleting its probe session fails', async () => {
  const { service, reports } = await open('delete-fails')
  const catalogue = await service.models.catalogue({ signal: signal() })
  expect(catalogue.models.map(model => model.id)).toEqual(['gemini-4-carbon'])
  expect(reports).toEqual([
    expect.stringContaining('1 error(s) occurred during delete')
  ])
})

test('two catalogue reads at once share one probe and one cleanup', async () => {
  const { service, lines } = await open('signed-in', false, 4)
  const [first, second] = await Promise.all([
    service.models.catalogue({ signal: signal(), refresh: true }),
    service.models.catalogue({ signal: signal() })
  ])
  expect(first.models.map(model => model.id)).toEqual(['gemini-4-carbon'])
  expect(second).toBe(first)
  expect(lines().filter(line => line.startsWith('acp'))).toHaveLength(1)
  expect(
    lines().filter(line => line.startsWith('conversations clean --yes'))
  ).toHaveLength(1)
})

test('cleanups in one process run one at a time', async () => {
  const { service, lines } = await open('slow-delete', false, 4)
  await Promise.all([
    service.account.read(signal()),
    service.models.catalogue({ signal: signal(), refresh: true })
  ])
  const steps = lines().filter(
    line =>
      line.startsWith('conversations clean --yes') ||
      line.startsWith('deleted ')
  )
  expect(
    steps.map(line => (line.startsWith('deleted ') ? 'deleted' : 'clean'))
  ).toEqual(['clean', 'deleted', 'clean', 'deleted'])
})

test('a refused delete is retried until agy accepts it', async () => {
  const { service, lines, reports } = await open('flaky-delete')
  await expect(service.account.read(signal())).resolves.toMatchObject({
    kind: 'installed',
    signIn: { kind: 'signed-in' }
  })
  expect(
    lines().filter(line => line.startsWith('conversations clean --yes'))
  ).toHaveLength(3)
  expect(reports).toEqual([])
})

test('a delete that reports failure but removed the scratch is a success', async () => {
  const { service, lines, reports } = await open('fail-after-delete')
  await expect(service.account.read(signal())).resolves.toMatchObject({
    kind: 'installed',
    signIn: { kind: 'signed-in' }
  })
  expect(
    lines().filter(line => line.startsWith('conversations clean --yes'))
  ).toHaveLength(1)
  expect(reports).toEqual([])
})

test('a delete that is never accepted is tried four times, and agy output is kept', async () => {
  const { service, lines, reports } = await open('delete-fails')
  await expect(service.account.read(signal())).resolves.toMatchObject({
    kind: 'installed',
    signIn: { kind: 'signed-in' }
  })
  expect(
    lines().filter(line => line.startsWith('conversations clean --yes'))
  ).toHaveLength(4)
  expect(reports).toEqual([
    expect.stringContaining(
      'after 4 attempts (exit 1).\n1 error(s) occurred during delete'
    )
  ])
})

const pendingFileIn = (dataDirectory: string) =>
  join(
    dataFolder.provider(dataDirectory, antigravityProviderId),
    'pending-scratch.json'
  )
const sessionOf = (lines: () => string[]) => {
  const line = lines().find(entry => entry.startsWith('session '))
  if (line === undefined) throw new Error('no session line')
  return line.slice('session '.length)
}

test('a scratch left after every retry is deleted first by the next probe', async () => {
  const dataDirectory = await mkdtemp(join(tmpdir(), 'hyper-agy-data-'))
  onTestFinished(() =>
    rm(dataDirectory, { recursive: true, force: true, maxRetries: 5 })
  )
  const flag = join(dataDirectory, 'refuse')
  process.env['HYPER_TEST_REFUSE'] = flag
  onTestFinished(() => {
    delete process.env['HYPER_TEST_REFUSE']
  })
  writeFileSync(flag, '')

  const first = await open('refuse-while-flagged', false, 4, { dataDirectory })
  await expect(first.service.account.read(signal())).resolves.toMatchObject({
    kind: 'installed'
  })
  const leftover = sessionOf(first.lines)
  expect(
    first.lines().filter(line => line.startsWith('conversations clean --yes'))
  ).toHaveLength(4)
  expect(
    JSON.parse(readFileSync(pendingFileIn(dataDirectory), 'utf8'))
  ).toEqual([leftover])

  unlinkSync(flag)
  const second = await open('refuse-while-flagged', false, 4, { dataDirectory })
  await expect(second.service.account.read(signal())).resolves.toMatchObject({
    kind: 'installed'
  })
  const own = sessionOf(second.lines)
  expect(
    second
      .lines()
      .filter(line => line.startsWith('conversations clean --yes'))
      .map(line => line.split(' ').at(-1))
  ).toEqual([leftover, own])
  expect(
    JSON.parse(readFileSync(pendingFileIn(dataDirectory), 'utf8'))
  ).toEqual([])
})

test('the next probe ignores pending entries that are not scratch ids', async () => {
  const dataDirectory = await mkdtemp(join(tmpdir(), 'hyper-agy-data-'))
  onTestFinished(() =>
    rm(dataDirectory, { recursive: true, force: true, maxRetries: 5 })
  )
  mkdirSync(join(dataFolder.provider(dataDirectory, antigravityProviderId)), {
    recursive: true
  })
  writeFileSync(
    pendingFileIn(dataDirectory),
    JSON.stringify(['not-a-scratch-id'])
  )
  const { service, lines } = await open('signed-in', false, 4, {
    dataDirectory
  })
  await service.account.read(signal())
  expect(lines().some(line => line.includes('not-a-scratch-id'))).toBe(false)
})

test('a limits failure is kept when cleanup also fails', async () => {
  const { service, lines } = await open('limits-and-cleanup')
  const error = await service.account.limits(signal()).then(
    () => {
      throw new Error('limits should have failed')
    },
    (caught: unknown) => caught
  )
  expect(error).toBeInstanceOf(HyperFailure)
  expect(error).toMatchObject({
    kind: 'provider-unavailable',
    message: expect.stringContaining('usage read failed for the test')
  })
  expect((error as HyperFailure).message).not.toContain(
    'Antigravity did not confirm that exactly the scratch conversation could be deleted.'
  )
  expect(
    lines().some(line => line.startsWith('conversations clean --yes'))
  ).toBe(false)
})

test('a catalogue failure is kept when cleanup also fails', async () => {
  const { service, lines } = await open('catalogue-and-cleanup')
  const error = await service.models.catalogue({ signal: signal() }).then(
    () => {
      throw new Error('catalogue should have failed')
    },
    (caught: unknown) => caught
  )
  expect(error).toBeInstanceOf(HyperFailure)
  expect(
    (error as HyperFailure).message.startsWith(
      'Antigravity did not report its models.'
    )
  ).toBe(true)
  expect((error as HyperFailure).message).not.toContain(
    'Antigravity did not confirm that exactly the scratch conversation could be deleted.'
  )
  expect(
    lines().some(line => line.startsWith('conversations clean --yes'))
  ).toBe(false)
})

test('a version read that fails is tried again', async () => {
  const { service, lines } = await open('signed-in', true, 3)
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
