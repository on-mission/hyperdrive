import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, inject, test, vi } from 'vitest'
import type { PublicEntry } from '../../../events/schema.js'
import { createSessionManager } from '../../../index.js'
import { builtCursor, ensureCursorSdkInstalled } from './live-host.js'

const keeperBinary = inject('hyperKeeperBinary')

const workerFrame = (entry: PublicEntry): Record<string, unknown> | null => {
  if (
    entry.type !== 'raw' ||
    entry.frame === null ||
    typeof entry.frame !== 'object' ||
    Array.isArray(entry.frame)
  )
    return null
  return entry.frame as Record<string, unknown>
}

const deltaType = (frame: Record<string, unknown>): string | undefined => {
  const onDelta = frame['onDelta']
  const update =
    onDelta !== null &&
    typeof onDelta === 'object' &&
    !Array.isArray(onDelta) &&
    'update' in onDelta
      ? (onDelta as { update?: unknown }).update
      : frame['update']
  if (update === null || typeof update !== 'object' || Array.isArray(update))
    return undefined
  return (update as { type?: string }).type
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

const waitForBackgroundEnd = async (
  marker: string,
  lateFile: string,
  timeoutMs: number
): Promise<'marker' | 'late' | 'timeout'> => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      await access(marker)
      return 'marker'
    } catch {
      /* */
    }
    try {
      const text = await readFile(lateFile, 'utf8')
      if (text.includes('LATE')) return 'late'
    } catch {
      /* */
    }
    await sleep(250)
  }
  return 'timeout'
}

const noiseAfterTurn = new Set(['session.state', 'limits'])

const expectQuietAfterTurn = (
  deltas: string[],
  publicTypes: string[]
): void => {
  expect(deltas).toEqual([])
  expect(publicTypes.filter(type => !noiseAfterTurn.has(type))).toEqual([])
}

test.skipIf(process.env['HYPER_CURSOR_LIVE'] !== '1' || keeperBinary === null)(
  'live: background shell survives turn end (composer-2.5)',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'hyper-cursor-bg-shell-'))
    const dataDirectory = join(root, 'data')
    const folder = join(root, 'work')
    const marker = join(folder, 'shell-done.marker')
    const lateFile = join(folder, 'late.txt')
    await mkdir(dataDirectory, { recursive: true })
    await mkdir(folder, { recursive: true })
    const provider = builtCursor({
      clientName: 'hyper-bg-probe',
      dataDirectory
    })
    const manager = await createSessionManager({
      dataDirectory,
      keeperBinary: keeperBinary!,
      providers: [provider]
    })
    const entries: PublicEntry[] = []
    let afterTurn = false
    const afterTurnFinishedDeltas: string[] = []
    const afterTurnFinishedPublic: string[] = []
    try {
      await ensureCursorSdkInstalled(provider)
      const session = await manager.startSession({
        provider: provider.id,
        folder,
        model: 'composer-2.5',
        settings: { permission: 'full' },
        commandId: 'shell-bg',
        prompt: `In folder ${folder}: run one shell command only: (sleep 8; echo LATE > ${lateFile}; printf done > ${marker}) & Do not wait for it. Reply with only WAIT.`
      })
      const unsub = await manager.subscribe(
        { ...session, raw: true, after: null },
        entry => {
          entries.push(entry)
          if (entry.type === 'turn.completed' && entry.turnId === 'shell-bg') {
            afterTurn = true
            return
          }
          if (!afterTurn) return
          if (entry.type !== 'raw') afterTurnFinishedPublic.push(entry.type)
          const frame = workerFrame(entry)
          if (frame?.['kind'] === 'delta') {
            const dt = deltaType(frame)
            if (dt !== undefined) afterTurnFinishedDeltas.push(dt)
          }
        }
      )
      await vi.waitFor(
        () => {
          expect(
            entries.some(
              e => e.type === 'turn.completed' && e.turnId === 'shell-bg'
            )
          ).toBe(true)
        },
        { timeout: 180_000 }
      )
      let backgroundEnd = await waitForBackgroundEnd(marker, lateFile, 60_000)
      if (backgroundEnd === 'timeout') {
        await sleep(13_000)
        backgroundEnd =
          (await waitForBackgroundEnd(marker, lateFile, 2000)) === 'timeout'
            ? 'timeout'
            : 'marker'
      }
      await sleep(5000)
      unsub()
      const shellStarted = entries.some(
        e =>
          e.type === 'tool.started' &&
          e.turnId === 'shell-bg' &&
          'input' in e &&
          String(e.input).includes('sleep 8')
      )
      expect(shellStarted).toBe(true)
      console.log(
        'CURSOR-BG-SHELL',
        JSON.stringify({
          backgroundEnd,
          afterTurnFinishedDeltas,
          afterTurnFinishedPublic
        })
      )
      expectQuietAfterTurn(afterTurnFinishedDeltas, afterTurnFinishedPublic)
    } finally {
      const out = process.env['HYPER_CURSOR_PROBE_OUT']
      if (out !== undefined && out.length > 0)
        await writeFile(out, JSON.stringify({ entries }, null, 2)).catch(
          () => undefined
        )
      await manager.close()
      await provider.close?.()
      await rm(root, { recursive: true, force: true })
    }
  },
  300_000
)
