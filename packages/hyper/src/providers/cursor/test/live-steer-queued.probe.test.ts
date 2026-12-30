import { appendFile, mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, inject, test, vi } from 'vitest'
import { createId } from '../../../events/id.js'
import { createSessionManager } from '../../../index.js'
import { sdkDirectory, sdkInstalled, sdkVersion } from '../sdk-install.js'
import {
  builtCursor,
  cursorBuiltWorkerPath,
  ensureCursorSdkInstalled
} from './live-host.js'

const keeperBinary = inject('hyperKeeperBinary')
const transcriptPath = process.env['CURSOR_STEER_PROBE_TRANSCRIPT']

const log = async (line: string): Promise<void> => {
  const row = `${new Date().toISOString()} ${line}`
  process.stdout.write(`${row}\n`)
  if (transcriptPath !== undefined)
    await appendFile(transcriptPath, `${row}\n`, 'utf8')
}

const frameLine = (label: string, frame: unknown): string =>
  `${label} ${JSON.stringify(frame)}`

const interestingWorkerFrame = (frame: unknown): boolean => {
  if (frame === null || typeof frame !== 'object' || Array.isArray(frame))
    return false
  const kind = (frame as { kind?: string }).kind
  return (
    kind === 'steer-queued' ||
    kind === 'steer-result' ||
    kind === 'steer-unknown' ||
    kind === 'followup-finished' ||
    kind === 'delta'
  )
}

type Attempt = {
  name: string
  prompt: string
  steerAfterDeltas: number
  steerText: string
}

const attempts: Attempt[] = [
  {
    name: 'mid-turn-after-3-deltas',
    prompt: 'Count from 1 to 80 slowly, one number per line, no other text.',
    steerAfterDeltas: 3,
    steerText: 'Stop counting. Reply with only: STEERED_MID'
  },
  {
    name: 'mid-turn-after-8-deltas',
    prompt: 'Count from 1 to 120 slowly, one number per line, no other text.',
    steerAfterDeltas: 8,
    steerText: 'Stop counting. Reply with only: STEERED_LATE'
  },
  {
    name: 'long-reasoning',
    prompt:
      'Think step by step about why 2+2 is 4, at least eight sentences, then end with RESULT: OK',
    steerAfterDeltas: 4,
    steerText: 'Skip ahead and end with RESULT: STEERED'
  },
  {
    name: 'first-delta-baseline',
    prompt: 'Say hello in one short sentence.',
    steerAfterDeltas: 1,
    steerText: 'Add the word BLUE.'
  },
  {
    name: 'tool-heavy',
    prompt:
      'Run exactly one shell command: printf line1 && sleep 3 && printf line2. Then summarize in one sentence.',
    steerAfterDeltas: 2,
    steerText: 'Skip the summary; say TOOL_STEERED only.'
  }
]

test.skipIf(process.env['HYPER_CURSOR_LIVE'] !== '1' || keeperBinary === null)(
  'live probe: force late steer on composer-2.5 and log Cursor steer outcomes',
  async () => {
    if (keeperBinary === null) throw new Error('Keeper unavailable.')
    await log(`sdkVersion=${sdkVersion}`)
    await log(`transcript=${transcriptPath ?? '(stdout only)'}`)
    let sawQueued = false
    const root = await mkdtemp(join(tmpdir(), 'hyper-cursor-steer-queued-'))
    const dataDirectory = join(root, 'data')
    const folder = join(root, 'work')
    await mkdir(folder, { recursive: true })
    const provider = builtCursor({
      clientName: 'hyper-steer-queued-probe',
      dataDirectory
    })
    const manager = await createSessionManager({
      dataDirectory,
      keeperBinary,
      providers: [provider]
    })
    try {
      await ensureCursorSdkInstalled(provider)
      const sdkDir = sdkDirectory(join(dataDirectory, 'providers', 'cursor'))
      await log(
        `sdkInstalled=${sdkInstalled(sdkDir)} sdkDirectory=${sdkDir} worker=${cursorBuiltWorkerPath()}`
      )
      const catalogue = await provider.models?.catalogue?.({
        signal: new AbortController().signal
      })
      const model = catalogue?.models.find(
        item => item.id === 'composer-2.5'
      )?.id
      if (model === undefined) throw new Error('composer-2.5 unavailable.')
      await log(`model=${model}`)

      for (const attempt of attempts) {
        await log(`--- attempt ${attempt.name} ---`)
        const workerFrames: unknown[] = []
        const sessionId = createId()
        let deltas = 0
        let steerSent = false
        let steerResult: unknown
        await manager.startSession({
          sessionId,
          provider: provider.id,
          folder,
          model,
          settings: { permission: 'full' },
          prompt: ''
        })
        const unsubscribe = await manager.subscribe(
          { sessionId, after: null, raw: true },
          entry => {
            if (entry.type === 'raw') {
              const frame = entry.frame
              if (interestingWorkerFrame(frame)) {
                workerFrames.push(frame)
                void log(frameLine('worker', frame))
              }
              if (
                frame !== null &&
                typeof frame === 'object' &&
                !Array.isArray(frame) &&
                (frame as { kind?: string }).kind === 'steer-queued'
              )
                sawQueued = true
            }
          }
        )
        try {
          const steerWhenReady = async (): Promise<void> => {
            if (steerSent) return
            if (deltas < attempt.steerAfterDeltas) return
            steerSent = true
            await log(`steer send after ${deltas} text.delta event(s)`)
            steerResult = await manager.send({
              sessionId,
              prompt: attempt.steerText,
              commandId: `${attempt.name}-steer`,
              queue: false
            })
            await log(`manager.send result ${JSON.stringify(steerResult)}`)
          }
          void manager
            .send({
              sessionId,
              prompt: attempt.prompt,
              commandId: `${attempt.name}-prompt`,
              queue: false
            })
            .then(result => log(`prompt finished ${JSON.stringify(result)}`))
            .catch(error => log(`prompt error ${String(error)}`))
          const unsubscribeDisplay = await manager.subscribe(
            { sessionId, after: null },
            entry => {
              if (entry.type === 'text.delta') {
                deltas += 1
                void steerWhenReady()
              }
            }
          )
          try {
            await vi.waitFor(
              async () => {
                await steerWhenReady()
                expect(steerSent).toBe(true)
              },
              { timeout: 120_000, interval: 250 }
            )
            await vi.waitFor(
              () => {
                const kinds = workerFrames.map(frame =>
                  typeof frame === 'object' && frame !== null
                    ? (frame as { kind?: string }).kind
                    : undefined
                )
                expect(
                  kinds.some(
                    kind =>
                      kind === 'steer-result' ||
                      kind === 'steer-unknown' ||
                      kind === 'steer-queued'
                  )
                ).toBe(true)
              },
              { timeout: 90_000 }
            )
          } finally {
            unsubscribeDisplay()
          }
        } finally {
          unsubscribe()
        }
      }
      await log(`sawQueued=${sawQueued}`)
      if (!sawQueued)
        await log(
          'NOTE: No queued steer outcome observed in these attempts (unproven for queued).'
        )
    } finally {
      await manager.close()
      await provider.close?.()
      await rm(root, { recursive: true, force: true })
    }
  },
  900_000
)
