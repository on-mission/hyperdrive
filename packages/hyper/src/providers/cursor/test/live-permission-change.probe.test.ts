import { appendFile, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, inject, test, vi } from 'vitest'
import { createId } from '../../../events/id.js'
import type { PublicEntry } from '../../../events/schema.js'
import { createSessionManager } from '../../../index.js'
import { builtCursor, ensureCursorSdkInstalled } from './live-host.js'

const keeperBinary =
  process.env['HYPER_KEEPER_BINARY'] ?? inject('hyperKeeperBinary')
const transcriptPath = process.env['CURSOR_PERMISSION_CHANGE_TRANSCRIPT']

const log = async (line: string): Promise<void> => {
  const row = `${new Date().toISOString()} ${line}`
  process.stdout.write(`${row}\n`)
  if (transcriptPath !== undefined)
    await appendFile(transcriptPath, `${row}\n`, 'utf8')
}

const assertShellRanForMarker = (
  entries: PublicEntry[],
  marker: string
): void => {
  const proof = `${marker}.proof.txt`
  expect(
    entries.some(
      entry =>
        entry.type === 'tool.started' &&
        entry.kind === 'file-change' &&
        (entry.subject?.includes(proof) ?? entry.input.includes(proof))
    )
  ).toBe(false)
  const shellStarts = entries.filter(entry => {
    if (entry.type !== 'tool.started' || entry.kind !== 'command') return false
    return (
      entry.subject?.includes(marker) === true ||
      entry.input.includes(marker) ||
      entry.subject?.includes('printf') === true
    )
  })
  expect(shellStarts.length).toBeGreaterThan(0)
  for (const started of shellStarts) {
    if (started.type !== 'tool.started') continue
    const completed = entries.find(
      entry =>
        entry.type === 'tool.completed' &&
        entry.toolCallId === started.toolCallId &&
        entry.status === 'completed'
    )
    expect(completed).toBeDefined()
    if (
      completed !== undefined &&
      completed.type === 'tool.completed' &&
      completed.status === 'completed' &&
      completed.exitCode !== undefined
    )
      expect(completed.exitCode).toBe(0)
  }
}

const shellApprovals = (entries: PublicEntry[]) =>
  entries.filter(
    (entry): entry is Extract<PublicEntry, { type: 'approval.requested' }> =>
      entry.type === 'approval.requested' &&
      entry.request !== null &&
      typeof entry.request === 'object' &&
      !Array.isArray(entry.request) &&
      (entry.request as { kind?: string }).kind === 'shell'
  )

const waitIdle = async (
  manager: Awaited<ReturnType<typeof createSessionManager>>,
  sessionId: string
): Promise<void> => {
  await vi.waitFor(
    async () => {
      expect((await manager.getSession({ sessionId })).state).toBe('idle')
    },
    { timeout: 300_000, interval: 500 }
  )
}

const agentPid = async (
  manager: Awaited<ReturnType<typeof createSessionManager>>,
  sessionId: string
): Promise<number | null> => {
  const pid = (await manager.getSession({ sessionId })).process?.pid
  return pid ?? null
}

const runPrintfTurn = async (
  manager: Awaited<ReturnType<typeof createSessionManager>>,
  sessionId: string,
  marker: string,
  folder: string
): Promise<PublicEntry[]> => {
  const proofFile = join(folder, `${marker}.proof.txt`)
  const entries: PublicEntry[] = []
  await manager.send({
    queue: false,
    sessionId,
    prompt: `Run exactly one shell command that writes ${marker} into ${proofFile} (use printf). Reply ${marker}_ONLY.`,
    commandId: createId()
  })
  await vi.waitFor(
    async () => {
      entries.length = 0
      await manager.read({ sessionId }, entry => {
        entries.push(entry)
      })
      expect(entries.some(entry => entry.type === 'turn.completed')).toBe(true)
    },
    { timeout: 300_000, interval: 500 }
  )
  await vi.waitFor(
    async () => {
      expect(await readFile(proofFile, 'utf8')).toContain(marker)
    },
    { timeout: 300_000, interval: 500 }
  )
  await waitIdle(manager, sessionId)
  return entries
}

test.skipIf(process.env['HYPER_CURSOR_LIVE'] !== '1' || keeperBinary === null)(
  'permission change restarts agent: full to accept-edits to full',
  async () => {
    if (keeperBinary === null) throw new Error('Keeper unavailable.')
    const root = await mkdtemp(join(tmpdir(), 'hyper-cursor-perm-change-'))
    const dataDirectory = join(root, 'data')
    const folder = join(root, 'work')
    await mkdir(dataDirectory, { recursive: true })
    await mkdir(folder, { recursive: true })
    const provider = builtCursor({ clientName: 'hyper-live', dataDirectory })
    const manager = await createSessionManager({
      dataDirectory,
      keeperBinary,
      providers: [provider]
    })
    try {
      await ensureCursorSdkInstalled(provider)
      const catalogue = await provider.models?.catalogue?.({
        signal: new AbortController().signal
      })
      const model =
        catalogue?.models.find(item => item.id === 'composer-2.5')?.id ??
        catalogue?.models[0]?.id
      if (model === undefined) throw new Error('No Cursor model available.')

      const { sessionId } = await manager.startSession({
        provider: provider.id,
        folder,
        model,
        settings: { permission: 'full' },
        commandId: createId(),
        prompt: 'Reply READY_ONLY.'
      })
      await waitIdle(manager, sessionId)
      const pidAfterStart = await agentPid(manager, sessionId)

      const fullEntries = await runPrintfTurn(
        manager,
        sessionId,
        'PERM_FULL_A',
        folder
      )
      const fullApprovals = shellApprovals(fullEntries).length
      await log(
        `after full start shellApprovals=${fullApprovals} agentPid=${JSON.stringify(pidAfterStart)}`
      )
      expect(fullApprovals).toBe(0)
      assertShellRanForMarker(fullEntries, 'PERM_FULL_A')

      await manager.changeSelection({
        sessionId,
        model,
        settings: { permission: 'accept-edits' }
      })
      await waitIdle(manager, sessionId)
      const pidAfterAcceptEdits = await agentPid(manager, sessionId)
      expect(pidAfterAcceptEdits).not.toBeNull()
      if (pidAfterStart !== null)
        expect(pidAfterAcceptEdits).not.toBe(pidAfterStart)

      const askProof = join(folder, 'PERM_ASK_B.proof.txt')
      const askEntries: PublicEntry[] = []
      await manager.send({
        queue: false,
        sessionId,
        prompt: `Run exactly one shell command that writes PERM_ASK_B into ${askProof} (use printf). Reply PERM_ASK_B_ONLY.`,
        commandId: createId()
      })
      await vi.waitFor(
        async () => {
          askEntries.length = 0
          await manager.read({ sessionId }, entry => {
            askEntries.push(entry)
          })
          expect(shellApprovals(askEntries).length).toBeGreaterThan(0)
        },
        { timeout: 120_000, interval: 300 }
      )
      const pending = shellApprovals(askEntries)[0]
      expect(pending).toBeDefined()
      await manager.answerApproval({
        sessionId,
        approvalId: pending!.approvalId,
        commandId: createId(),
        response: { kind: 'approved' }
      })
      await vi.waitFor(
        async () => {
          expect(await readFile(askProof, 'utf8')).toContain('PERM_ASK_B')
        },
        { timeout: 120_000, interval: 500 }
      )
      await waitIdle(manager, sessionId)
      await log(
        `accept-edits shell approval answered agentPid=${JSON.stringify(pidAfterAcceptEdits)}`
      )

      await manager.changeSelection({
        sessionId,
        model,
        settings: { permission: 'full' }
      })
      await waitIdle(manager, sessionId)
      const pidAfterFullAgain = await agentPid(manager, sessionId)
      expect(pidAfterFullAgain).not.toBeNull()
      if (pidAfterAcceptEdits !== null)
        expect(pidAfterFullAgain).not.toBe(pidAfterAcceptEdits)

      await runPrintfTurn(manager, sessionId, 'PERM_FULL_C', folder)
      const allAfterC: PublicEntry[] = []
      await manager.read({ sessionId }, entry => {
        allAfterC.push(entry)
      })
      const fullAgain = allAfterC
      const shellAsksOnFullTurn = shellApprovals(fullAgain).some(entry => {
        const command =
          entry.request !== null &&
          typeof entry.request === 'object' &&
          !Array.isArray(entry.request) &&
          (entry.request as { command?: string }).command
        return typeof command === 'string' && command.includes('PERM_FULL_C')
      })
      await log(
        `after back to full shellAsksOnLastTurn=${shellAsksOnFullTurn} agentPid=${JSON.stringify(pidAfterFullAgain)} agentPids=${JSON.stringify([pidAfterStart, pidAfterAcceptEdits, pidAfterFullAgain])}`
      )
      expect(shellAsksOnFullTurn).toBe(false)
      assertShellRanForMarker(fullAgain, 'PERM_FULL_C')
    } finally {
      await manager.close()
      await provider.close?.()
      await rm(root, { recursive: true, force: true })
    }
  },
  900_000
)
