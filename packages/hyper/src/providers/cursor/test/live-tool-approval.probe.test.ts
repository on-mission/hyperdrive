import {
  access,
  appendFile,
  mkdir,
  mkdtemp,
  readFile,
  rm
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, inject, test, vi } from 'vitest'
import { createId } from '../../../events/id.js'
import type { PublicEntry } from '../../../events/schema.js'
import { createSessionManager } from '../../../index.js'
import { builtCursor, ensureCursorSdkInstalled } from './live-host.js'

const keeperBinary =
  process.env['HYPER_KEEPER_BINARY'] ?? inject('hyperKeeperBinary')
const transcriptPath = process.env['CURSOR_TOOL_APPROVAL_TRANSCRIPT']

const log = async (line: string): Promise<void> => {
  const row = `${new Date().toISOString()} ${line}`
  process.stdout.write(`${row}\n`)
  if (transcriptPath !== undefined)
    await appendFile(transcriptPath, `${row}\n`, 'utf8')
}

const shellCommand = (request: unknown): string | undefined => {
  if (request === null || typeof request !== 'object' || Array.isArray(request))
    return undefined
  const direct = request as { kind?: string; command?: string }
  if (direct.kind === 'shell' && typeof direct.command === 'string')
    return direct.command
  return undefined
}

const waitForFile = async (
  path: string,
  timeoutMs = 120_000
): Promise<void> => {
  await vi.waitFor(
    async () => {
      expect(await readFile(path, 'utf8')).toBeTruthy()
    },
    { timeout: timeoutMs, interval: 500 }
  )
}

const waitForTurn = async (
  manager: Awaited<ReturnType<typeof createSessionManager>>,
  sessionId: string
): Promise<void> => {
  await vi.waitFor(
    async () => {
      const entries: PublicEntry[] = []
      await manager.read({ sessionId }, entry => {
        entries.push(entry)
      })
      expect(entries.some(entry => entry.type === 'turn.completed')).toBe(true)
    },
    { timeout: 300_000, interval: 500 }
  )
}

const waitForShellApproval = async (
  manager: Awaited<ReturnType<typeof createSessionManager>>,
  sessionId: string,
  marker: string
): Promise<string> => {
  let approvalId: string | undefined
  await vi.waitFor(
    async () => {
      const entries: PublicEntry[] = []
      await manager.read({ sessionId }, entry => {
        entries.push(entry)
      })
      const resolved = new Set(
        entries
          .filter(
            (
              entry
            ): entry is Extract<PublicEntry, { type: 'approval.resolved' }> =>
              entry.type === 'approval.resolved'
          )
          .map(entry => entry.approvalId)
      )
      const pending = entries.filter(
        (
          entry
        ): entry is Extract<PublicEntry, { type: 'approval.requested' }> =>
          entry.type === 'approval.requested' && !resolved.has(entry.approvalId)
      )
      const match = pending.find(entry => {
        const command = shellCommand(entry.request)
        return command !== undefined && command.includes(marker)
      })
      expect(match).toBeDefined()
      approvalId = match!.approvalId
    },
    { timeout: 120_000, interval: 300 }
  )
  if (approvalId === undefined) throw new Error('missing approval id')
  return approvalId
}

test.skipIf(process.env['HYPER_CURSOR_LIVE'] !== '1' || keeperBinary === null)(
  'accept-edits: allow, deny, stop, and detach reattach (separate sessions)',
  async () => {
    if (keeperBinary === null) throw new Error('Keeper unavailable.')
    const root = await mkdtemp(join(tmpdir(), 'hyper-cursor-approval-probe-'))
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

    const allowFile = join(folder, 'hyper-allow.txt')
    const denyFile = join(folder, 'hyper-deny.txt')
    const stopFile = join(folder, 'hyper-stop-never.txt')
    const detachFile = join(folder, 'hyper-detach.txt')
    const allowMarker = 'HYPER_ALLOW_MARK'
    const denyMarker = 'HYPER_DENY_MARK'
    const stopMarker = 'HYPER_STOP_MARK'
    const detachMarker = 'HYPER_DETACH_MARK'

    try {
      await ensureCursorSdkInstalled(provider)
      const catalogue = await provider.models?.catalogue?.({
        signal: new AbortController().signal
      })
      const acceptEdits =
        catalogue?.models[0]?.options.find(
          option => option.role === 'permission'
        )?.kind === 'select'
          ? (
              catalogue.models[0].options.find(
                option => option.role === 'permission'
              ) as { choices: { id: string; unavailable?: unknown }[] }
            ).choices.find(choice => choice.id === 'accept-edits')?.unavailable
          : undefined
      if (acceptEdits !== undefined)
        throw new Error('accept-edits unavailable in catalogue; need SDK 1.6.1')
      const model =
        catalogue?.models.find(item => item.id === 'composer-2.5')?.id ??
        catalogue?.models[0]?.id
      if (model === undefined) throw new Error('No Cursor model available.')

      // Allow: own session, unique marker, approve before turn ends
      const allowSession = await manager.startSession({
        provider: provider.id,
        folder,
        model,
        settings: { permission: 'accept-edits' },
        commandId: createId(),
        prompt: `Run exactly one shell command that writes ${allowMarker} into ${allowFile} (use printf). Reply ALLOW_DONE only.`
      })
      const allowApprovalId = await waitForShellApproval(
        manager,
        allowSession.sessionId,
        allowMarker
      )
      await log(`allow approvalId=${JSON.stringify(allowApprovalId)}`)
      await manager.answerApproval({
        sessionId: allowSession.sessionId,
        approvalId: allowApprovalId,
        commandId: createId(),
        response: { kind: 'approved' }
      })
      await waitForTurn(manager, allowSession.sessionId)
      await waitForFile(allowFile)
      expect(await readFile(allowFile, 'utf8')).toContain(allowMarker)

      // Deny: own session; file must not appear
      const denySession = await manager.startSession({
        provider: provider.id,
        folder,
        model,
        settings: { permission: 'accept-edits' },
        commandId: createId(),
        prompt: `Run exactly one shell command that writes ${denyMarker} into ${denyFile}. Reply DENY_DONE only.`
      })
      const denyApprovalId = await waitForShellApproval(
        manager,
        denySession.sessionId,
        denyMarker
      )
      await log(`deny approvalId=${JSON.stringify(denyApprovalId)}`)
      await manager.answerApproval({
        sessionId: denySession.sessionId,
        approvalId: denyApprovalId,
        commandId: createId(),
        response: { kind: 'rejected', reason: '' }
      })
      await waitForTurn(manager, denySession.sessionId)
      await expect(access(denyFile)).rejects.toThrow()

      // Stop while approval pending; marker file must not appear
      const stopSession = await manager.startSession({
        provider: provider.id,
        folder,
        model,
        settings: { permission: 'accept-edits' },
        commandId: createId(),
        prompt: `Run exactly one shell command that writes ${stopMarker} into ${stopFile} (use printf). Reply STOP_PENDING only.`
      })
      const stopApprovalId = await waitForShellApproval(
        manager,
        stopSession.sessionId,
        stopMarker
      )
      const stopCommandId = createId()
      await log(
        `stop approvalId=${JSON.stringify(stopApprovalId)} sending stop commandId=${stopCommandId}`
      )
      expect(
        await manager.stop({
          sessionId: stopSession.sessionId,
          commandId: stopCommandId
        })
      ).toBe('stopped')
      await waitForTurn(manager, stopSession.sessionId)
      await expect(access(stopFile)).rejects.toThrow()
      const stopEntries: PublicEntry[] = []
      await manager.read({ sessionId: stopSession.sessionId }, entry => {
        stopEntries.push(entry)
      })
      const stopResolved = stopEntries.find(
        (entry): entry is Extract<PublicEntry, { type: 'approval.resolved' }> =>
          entry.type === 'approval.resolved' &&
          entry.approvalId === stopApprovalId
      )
      expect(stopResolved?.outcome).toBe('cancelled')
      expect(
        (await manager.getSession({ sessionId: stopSession.sessionId }))
          .openApprovalIds
      ).toEqual([])

      // Detach with open approval; approve after reattach; file must appear
      const detachSession = await manager.startSession({
        provider: provider.id,
        folder,
        model,
        settings: { permission: 'accept-edits' },
        commandId: createId(),
        prompt: `Run exactly one shell command that writes ${detachMarker} into ${detachFile} (use printf). Reply DETACH_PENDING only.`
      })
      const detachApprovalId = await waitForShellApproval(
        manager,
        detachSession.sessionId,
        detachMarker
      )
      await log(`detach approvalId=${JSON.stringify(detachApprovalId)}`)
      const dataDir = manager.dataDirectory
      await manager.detach()
      await manager.close()
      const manager2 = await createSessionManager({
        dataDirectory: dataDir,
        keeperBinary,
        providers: [
          builtCursor({ clientName: 'hyper-live', dataDirectory: dataDir })
        ]
      })
      try {
        await vi.waitFor(async () => {
          expect(
            (await manager2.getSession({ sessionId: detachSession.sessionId }))
              .openApprovalIds
          ).toContain(detachApprovalId)
        })
        await manager2.answerApproval({
          sessionId: detachSession.sessionId,
          approvalId: detachApprovalId,
          commandId: createId(),
          response: { kind: 'approved' }
        })
        await waitForTurn(manager2, detachSession.sessionId)
        await waitForFile(detachFile)
        expect(await readFile(detachFile, 'utf8')).toContain(detachMarker)
      } finally {
        await manager2.close()
      }
    } finally {
      await manager.close().catch(() => undefined)
      await provider.close?.()
      await rm(root, { recursive: true, force: true })
    }
  },
  900_000
)
