import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { beforeEach, expect, test, vi } from 'vitest'
import { testTempRoot } from '../../test/temp-root.js'
import { createAntigravityServices } from '../antigravity/services.js'
import { sdkDirectory, sdkEntry, sdkVersion } from '../claude/sdk-install.js'
import { createClaudeServices } from '../claude/services.js'
import { createCodexServices } from '../codex/services.js'
import { createCursorServices } from '../cursor/services.js'
import { createGrokServices } from '../grok-cli/services.js'

const mocks = vi.hoisted(() => ({
  run: vi.fn(),
  openAppServer: vi.fn(),
  readScratchHistory: vi.fn(),
  readAntigravityHistory: vi.fn(),
  readCursorScratchHistory: vi.fn(),
  cursorCall: vi.fn(),
  harness: ''
}))

vi.mock('../../platform/index.js', async original => ({
  ...(await original<typeof import('../../platform/index.js')>()),
  findExecutable: () => mocks.harness,
  runCommand: ({ argv }: { argv: readonly string[] }) => mocks.run({ argv })
}))
vi.mock('../codex/app-server.js', async original => ({
  ...(await original<typeof import('../codex/app-server.js')>()),
  handshake: async () => {},
  openAppServer: mocks.openAppServer
}))
vi.mock('../../usage/history.js', async original => ({
  ...(await original<typeof import('../../usage/history.js')>()),
  readScratchHistory: mocks.readScratchHistory
}))
vi.mock('../antigravity/history.js', async original => ({
  ...(await original<typeof import('../antigravity/history.js')>()),
  readAntigravityHistory: mocks.readAntigravityHistory
}))
vi.mock('../cursor/history.js', async original => ({
  ...(await original<typeof import('../cursor/history.js')>()),
  readCursorScratchHistory: mocks.readCursorScratchHistory
}))
vi.mock('../cursor/worker-client.js', async original => ({
  ...(await original<typeof import('../cursor/worker-client.js')>()),
  createCursorWorker: () => ({
    call: mocks.cursorCall,
    isRunning: false,
    generation: 1,
    stop: async () => {}
  })
}))

const uuid = '19a0aa53-8c97-4c47-80ed-19d4b2e04a83'
const arbitraryIds = ['', '-x', '*', '../x']
const output = (stdout = '') => ({
  status: 0,
  stdout,
  stderr: '',
  timedOut: false
})
const target = (vendorSessionId: string, folder = '/workspace') => ({
  vendorSessionId,
  nodeBinary: process.execPath,
  settings: { folder },
  preserveUsage: vi.fn(async () => {})
})

const antigravitySource = (files: number) => ({
  provider: 'antigravity',
  folders: ['Antigravity local history'],
  found: true,
  unlistedFolders: 0,
  files,
  filesSkipped: 0,
  filesFromCache: 0,
  unreadableFiles: 0,
  failedFiles: 0,
  records: 0,
  duplicates: 0,
  malformed: 0,
  pending: 0,
  earliestAt: null,
  durationMs: 0
})

beforeEach(async () => {
  vi.resetAllMocks()
  if (mocks.harness.length === 0) {
    const directory = await mkdtemp(
      join(testTempRoot(), 'hyper-scratch-harness-')
    )
    mocks.harness = join(directory, 'harness')
    await writeFile(mocks.harness, '')
  }
  mocks.run.mockResolvedValue(output())
  mocks.readScratchHistory.mockResolvedValue([])
  mocks.readAntigravityHistory.mockResolvedValue({
    records: [],
    sources: [antigravitySource(1)]
  })
  mocks.cursorCall.mockResolvedValue('deleted')
})

const withClaude = async (
  id: string,
  run: (
    services: ReturnType<typeof createClaudeServices>,
    root: string
  ) => Promise<void>
) => {
  const root = await mkdtemp(
    join(testTempRoot(), 'hyper-claude-scratch-guard-')
  )
  try {
    const providerDirectory = join(root, 'providers', 'claude')
    const entry = sdkEntry(providerDirectory)
    await mkdir(join(entry, '..'), { recursive: true })
    await writeFile(entry, '')
    await writeFile(
      join(sdkDirectory(providerDirectory), 'complete'),
      sdkVersion
    )
    const project = join(root, 'projects', 'project')
    await mkdir(project, { recursive: true })
    // Even with a matching transcript, an invalid ID must not launch deletion.
    await writeFile(join(project, `${id}.jsonl`), '')
    const services = createClaudeServices({
      clientName: 'Test',
      dataDirectory: root,
      home: root
    })
    try {
      await run(services, root)
    } finally {
      await services.close()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

test('Claude gives the worker the exact scratch ID and workspace', async () => {
  await withClaude(uuid, async (services, root) => {
    await expect(services.deleteScratch(target(uuid, root))).resolves.toBe(
      'deleted'
    )
    expect(mocks.run).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        argv: [
          process.execPath,
          expect.stringMatching(/worker-main\.js$/),
          join(root, 'providers', 'claude'),
          '--delete-scratch',
          uuid,
          root
        ]
      })
    )
  })
})

test('Grok preserves the scratch usage, then sends the exact ID as one CLI argument', async () => {
  const home = await mkdtemp(join(testTempRoot(), 'hyper-grok-scratch-'))
  const session = join(home, 'sessions', '%2Fworkspace', 'scratch-A_1')
  await mkdir(session, { recursive: true })
  await writeFile(
    join(session, 'usage.json'),
    JSON.stringify({
      sessionId: 'scratch-A_1',
      turns: [
        {
          endedAt: '2026-12-20T10:00:00.000Z',
          primaryModelId: 'grok-4.7-build',
          inputTokens: 120,
          outputTokens: 30,
          cachedReadTokens: 100,
          cacheCreationTokens: 0,
          reasoningTokens: 5,
          costUsdTicks: 10_000_000
        }
      ]
    })
  )
  const services = createGrokServices({ clientName: 'Test', home })
  try {
    mocks.run.mockResolvedValueOnce(output('Usage: grok sessions delete'))
    const input = target('scratch-A_1')
    await expect(services.deleteScratch(input)).resolves.toBe('deleted')
    expect(input.preserveUsage).toHaveBeenCalledExactlyOnceWith([
      expect.objectContaining({
        vendorSessionId: 'scratch-A_1',
        model: 'grok-4.7-build',
        reportedCostUsd: 0.001,
        tokens: expect.objectContaining({ input: 120, output: 30 })
      })
    ])
    expect(mocks.run.mock.calls.map(([call]) => call.argv)).toEqual([
      [mocks.harness, 'sessions', 'delete', '--help'],
      [mocks.harness, 'sessions', 'delete', 'scratch-A_1']
    ])
    expect(input.preserveUsage.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.run.mock.invocationCallOrder[1] ?? 0
    )
  } finally {
    await services.stopEverything()
    await rm(home, { recursive: true, force: true })
  }
})

test('Grok deletes a found scratch that saved no usage', async () => {
  const home = await mkdtemp(join(testTempRoot(), 'hyper-grok-scratch-'))
  await mkdir(join(home, 'sessions', '%2Fworkspace', 'scratch-B_2'), {
    recursive: true
  })
  const services = createGrokServices({ clientName: 'Test', home })
  try {
    mocks.run.mockResolvedValueOnce(output('Usage: grok sessions delete'))
    const input = target('scratch-B_2')
    await expect(services.deleteScratch(input)).resolves.toBe('deleted')
    expect(input.preserveUsage).toHaveBeenCalledExactlyOnceWith([])
    expect(mocks.run.mock.calls.at(-1)?.[0].argv).toEqual([
      mocks.harness,
      'sessions',
      'delete',
      'scratch-B_2'
    ])
  } finally {
    await services.stopEverything()
    await rm(home, { recursive: true, force: true })
  }
})

test('Grok keeps a scratch whose session folder is not found', async () => {
  const home = await mkdtemp(join(testTempRoot(), 'hyper-grok-scratch-'))
  const services = createGrokServices({ clientName: 'Test', home })
  try {
    mocks.run.mockResolvedValueOnce(output('Usage: grok sessions delete'))
    const input = target('scratch-C_3')
    await expect(services.deleteScratch(input)).rejects.toThrow(
      "Grok could not find the scratch conversation's usage record. Its conversation was kept."
    )
    expect(input.preserveUsage).not.toHaveBeenCalled()
    expect(mocks.run.mock.calls.map(([call]) => call.argv.at(-1))).toEqual([
      '--help'
    ])
  } finally {
    await services.stopEverything()
    await rm(home, { recursive: true, force: true })
  }
})

const confirmedPreview = (id: string) =>
  [
    'Matched 1 conversation(s) to delete (416.0 KB on disk):',
    '  ID                                    SIZE      MODIFIED    ROLE  TITLE',
    `  ${id}  416.0 KB  2026-12-29  main  (untitled)`,
    '',
    'Dry run only; no changes made.',
    ''
  ].join('\n')

const prepareAntigravity = (id: string, preview?: string) => {
  mocks.run
    .mockResolvedValueOnce(output('Usage: conversations clean [id...]'))
    .mockResolvedValueOnce(output(preview ?? confirmedPreview(id)))
  return createAntigravityServices({ clientName: 'Test' })
}

test('Antigravity previews and deletes the exact scratch ID', async () => {
  const services = prepareAntigravity(uuid)
  try {
    await expect(services.deleteScratch(target(uuid))).resolves.toBe('deleted')
    expect(mocks.run.mock.calls.map(([input]) => input.argv)).toEqual([
      [mocks.harness, 'conversations', 'clean', '--help'],
      [mocks.harness, 'conversations', 'clean', '--dry-run', uuid],
      [mocks.harness, 'conversations', 'clean', '--yes', uuid]
    ])
  } finally {
    await services.close()
  }
})

test('Antigravity keeps the scratch when the executable changes before delete', async () => {
  mocks.run.mockImplementation(
    async ({ argv }: { argv: readonly string[] }) => {
      if (argv.includes('--dry-run')) {
        const later = new Date(Date.now() + 120_000)
        await utimes(mocks.harness, later, later)
        return output(confirmedPreview(uuid))
      }
      return output('Usage: conversations clean [id...]')
    }
  )
  const services = createAntigravityServices({ clientName: 'Test' })
  try {
    await expect(services.deleteScratch(target(uuid))).rejects.toThrow(
      'The Antigravity executable changed before the scratch conversation could be deleted. Its conversation was kept.'
    )
    expect(mocks.run.mock.calls.map(([input]) => input.argv)).toEqual([
      [mocks.harness, 'conversations', 'clean', '--help'],
      [mocks.harness, 'conversations', 'clean', '--dry-run', uuid]
    ])
  } finally {
    await services.close()
  }
})

test('Antigravity keeps a scratch whose database is not found', async () => {
  const services = prepareAntigravity(uuid)
  mocks.readAntigravityHistory.mockResolvedValue({
    records: [],
    sources: [antigravitySource(0)]
  })
  try {
    const input = target(uuid)
    await expect(services.deleteScratch(input)).rejects.toThrow(
      "Antigravity could not find the scratch conversation's usage record. Its conversation was kept."
    )
    expect(input.preserveUsage).not.toHaveBeenCalled()
    expect(mocks.run.mock.calls.map(([call]) => call.argv.at(-2))).toEqual([
      'clean',
      '--dry-run'
    ])
  } finally {
    await services.close()
  }
})

test.each(
  arbitraryIds
)('Antigravity refuses scratch ID %j before running cleanup', async id => {
  const services = prepareAntigravity(id)
  try {
    await expect(services.deleteScratch(target(id))).rejects.toThrow(
      'Antigravity did not identify the scratch conversation'
    )
    expect(mocks.run).not.toHaveBeenCalled()
  } finally {
    await services.close()
  }
})

test.each([
  `Matched 2 conversation(s) to delete\n${uuid} label\n`,
  'Matched 1 conversation(s) to delete\nother-id label\n'
])('Antigravity does not approve an imprecise preview', async preview => {
  const services = prepareAntigravity(uuid, preview)
  try {
    await expect(services.deleteScratch(target(uuid))).rejects.toThrow(
      'Antigravity did not confirm that exactly the scratch conversation could be deleted'
    )
    expect(mocks.run.mock.calls.map(([input]) => input.argv.at(-2))).toEqual([
      'clean',
      '--dry-run'
    ])
    expect(mocks.readAntigravityHistory).not.toHaveBeenCalled()
  } finally {
    await services.close()
  }
})

const prepareCodex = (id: string, path: string | null) => {
  const request = vi
    .fn()
    .mockResolvedValueOnce({ thread: { id, path } })
    .mockResolvedValue({})
  mocks.openAppServer.mockResolvedValue({
    request,
    stop: async () => {},
    closed: Promise.resolve()
  })
  return { services: createCodexServices({ clientName: 'Test' }), request }
}

test('Codex reads and deletes the exact scratch thread', async () => {
  const { services, request } = prepareCodex(uuid, '/workspace/scratch.jsonl')
  try {
    await expect(services.deleteScratch(target(uuid))).resolves.toBe('deleted')
    expect(request.mock.calls).toEqual([
      ['thread/read', { threadId: uuid, includeTurns: false }],
      ['thread/delete', { threadId: uuid }]
    ])
  } finally {
    await services.close()
  }
})

test.each([
  ['another-thread', '/workspace/scratch.jsonl'],
  [uuid, 'relative.jsonl'],
  [uuid, null]
])('Codex refuses an unverified scratch thread with ID %j and path %j', async (id, path) => {
  const { services, request } = prepareCodex(id, path)
  try {
    await expect(services.deleteScratch(target(uuid))).rejects.toThrow(
      'Codex did not identify a saved transcript for the scratch thread'
    )
    expect(request.mock.calls.map(([method]) => method)).toEqual([
      'thread/read'
    ])
    expect(mocks.readScratchHistory).not.toHaveBeenCalled()
  } finally {
    await services.close()
  }
})

test('Cursor preserves the scratch usage, then forwards the exact local agent ID and workspace', async () => {
  const services = createCursorServices(
    {
      clientName: 'Test',
      dataDirectory: '/fixture'
    },
    process.execPath
  )
  try {
    const id = `agent-${uuid}`
    const usage = [{ vendorSessionId: id, dedupeKey: 'cursor:run-1' }]
    mocks.readCursorScratchHistory.mockResolvedValue(usage)
    const input = target(id)
    await expect(services.deleteScratch(input)).resolves.toBe('deleted')
    expect(mocks.readCursorScratchHistory).toHaveBeenCalledExactlyOnceWith(
      {},
      { agentId: id, cwd: '/workspace' },
      expect.any(AbortSignal)
    )
    expect(input.preserveUsage).toHaveBeenCalledExactlyOnceWith(usage)
    expect(mocks.cursorCall).toHaveBeenCalledExactlyOnceWith('delete-scratch', {
      scratchId: id,
      cwd: '/workspace'
    })
    expect(input.preserveUsage.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.cursorCall.mock.invocationCallOrder[0] ?? 0
    )
  } finally {
    await services.close()
  }
})
