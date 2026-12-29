import { appendFile, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, inject, test, vi } from 'vitest'
import { createId } from '../../../events/id.js'
import type { SharedEntry } from '../../../events/schema.js'
import { createSessionManager } from '../../../index.js'
import { builtCursor, ensureCursorSdkInstalled } from './live-host.js'

const keeperBinary =
  process.env['HYPER_KEEPER_BINARY'] ?? inject('hyperKeeperBinary')
const transcriptPath = process.env['CURSOR_PERMISSION_LEVELS_TRANSCRIPT']

const log = async (line: string): Promise<void> => {
  const row = `${new Date().toISOString()} ${line}`
  process.stdout.write(`${row}\n`)
  if (transcriptPath !== undefined)
    await appendFile(transcriptPath, `${row}\n`, 'utf8')
}

const shellApprovals = (entries: SharedEntry[]) =>
  entries.filter(
    (entry): entry is Extract<SharedEntry, { type: 'approval.requested' }> =>
      entry.type === 'approval.requested' &&
      entry.request !== null &&
      typeof entry.request === 'object' &&
      !Array.isArray(entry.request) &&
      (entry.request as { kind?: string }).kind === 'shell'
  )

test.skipIf(process.env['HYPER_CURSOR_LIVE'] !== '1' || keeperBinary === null)(
  'full access runs shell without Hyper approvals; accept-edits asks',
  async () => {
    if (keeperBinary === null) throw new Error('Keeper unavailable.')
    const root = await mkdtemp(join(tmpdir(), 'hyper-cursor-perm-levels-'))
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

      const readEntries = async (sessionId: string): Promise<SharedEntry[]> => {
        const entries: SharedEntry[] = []
        await manager.read({ sessionId }, entry => {
          entries.push(entry)
        })
        return entries
      }

      const runShellTurn = async (
        permission: 'full' | 'accept-edits',
        label: string
      ): Promise<number> => {
        const proofFile = join(folder, `${label}.proof.txt`)
        const { sessionId } = await manager.startSession({
          provider: provider.id,
          folder,
          model,
          settings: { permission },
          commandId: createId(),
          prompt: `Run exactly one shell command that writes ${label} into ${proofFile} (use printf). Reply ${label}_ONLY.`
        })
        if (permission === 'accept-edits') {
          await vi.waitFor(
            async () => {
              expect(
                shellApprovals(await readEntries(sessionId)).length
              ).toBeGreaterThan(0)
            },
            { timeout: 120_000, interval: 300 }
          )
          const entries = await readEntries(sessionId)
          const count = shellApprovals(entries).length
          await log(
            `${permission} session=${sessionId} shellApprovals=${count}`
          )
          const pending = shellApprovals(entries)[0]
          if (pending !== undefined) {
            await manager.answerApproval({
              sessionId,
              approvalId: pending.approvalId,
              commandId: createId(),
              response: { kind: 'approved' }
            })
          }
          await vi.waitFor(
            async () => {
              expect(
                (await readEntries(sessionId)).some(
                  entry => entry.type === 'turn.completed'
                )
              ).toBe(true)
            },
            { timeout: 120_000, interval: 500 }
          )
          expect(await readFile(proofFile, 'utf8')).toContain(label)
          return count
        }
        await vi.waitFor(
          async () => {
            expect(
              (await readEntries(sessionId)).some(
                entry => entry.type === 'turn.completed'
              )
            ).toBe(true)
          },
          { timeout: 300_000, interval: 500 }
        )
        const count = shellApprovals(await readEntries(sessionId)).length
        await log(`${permission} session=${sessionId} shellApprovals=${count}`)
        await vi.waitFor(async () => {
          expect(await readFile(proofFile, 'utf8')).toContain(label)
        })
        return count
      }

      const fullCount = await runShellTurn('full', 'PERM_FULL')
      const editsCount = await runShellTurn('accept-edits', 'PERM_EDITS')
      expect(fullCount).toBe(0)
      expect(editsCount).toBeGreaterThan(0)
    } finally {
      await manager.close()
      await provider.close?.()
      await rm(root, { recursive: true, force: true })
    }
  },
  600_000
)
