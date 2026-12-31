import type { Diagnostic } from '../manager/public.js'
import { openSessionStoreCount } from './session-store.js'

const memoryNote = (): string => {
  const { external, arrayBuffers } = process.memoryUsage()
  return ` openStores=${openSessionStoreCount()} external=${external} arrayBuffers=${arrayBuffers}`
}

const threadCpuMs = (): number => {
  const { user, system } = process.threadCpuUsage()
  return (user + system) / 1000
}

/**
 * Measures uninterrupted synchronous slices, leaving waits between them out.
 * `cpuMs` is this thread's CPU time inside the slices: far below `syncMs`
 * means the slices mostly waited in the kernel (disk or file locks).
 */
export const storeWork = (
  report: ((diagnostic: Diagnostic) => void) | undefined,
  step: string,
  sessionId: string,
  incarnation: string | (() => string | undefined),
  now = () => performance.now(),
  cpu = threadCpuMs
) => {
  if (report === undefined) return undefined
  const phases = new Map<string, number>()
  let startedAt: number | undefined
  let endedAt = 0
  let total = 0
  let totalCpu = 0
  let maxSlice = 0
  let maxSliceCpu = 0
  const start = () => {
    startedAt ??= Date.now()
    const began = now()
    const beganCpu = cpu()
    let last = began
    return {
      phase(name: string) {
        const end = now()
        phases.set(name, (phases.get(name) ?? 0) + end - last)
        last = end
      },
      end(name: string) {
        this.phase(name)
        const elapsed = last - began
        const elapsedCpu = cpu() - beganCpu
        total += elapsed
        totalCpu += elapsedCpu
        if (elapsed >= maxSlice) {
          maxSlice = elapsed
          maxSliceCpu = elapsedCpu
        }
        endedAt = Date.now()
      }
    }
  }
  return {
    start,
    finish(
      details?: string,
      wall?: { startedAt: number; endedAt: number; elapsedMs: number },
      writer?: { writeDiagnostics(): string }
    ) {
      if ((wall?.elapsedMs ?? total) < 500) return
      const times = [...phases]
        .map(([name, ms]) => `${name}Ms=${ms.toFixed(1)}`)
        .join(' ')
      try {
        report({
          sessionId,
          message:
            `Slow store work ${step} session=${sessionId} incarnation=${(typeof incarnation === 'function' ? incarnation() : incarnation) ?? 'unknown'} ` +
            `startedAt=${new Date(wall?.startedAt ?? startedAt!).toISOString()} endedAt=${new Date(wall?.endedAt ?? endedAt).toISOString()} ` +
            `syncMs=${total.toFixed(1)} cpuMs=${totalCpu.toFixed(1)} maxSliceMs=${maxSlice.toFixed(1)} maxSliceCpuMs=${maxSliceCpu.toFixed(1)} ${times}` +
            (details === undefined ? '' : ` ${details}`) +
            (writer === undefined ? '' : ` ${writer.writeDiagnostics()}`) +
            memoryNote()
        })
      } catch {
        // A report observer cannot change the result of store work.
      }
    }
  }
}

export type StoreWork = ReturnType<typeof storeWork>
export type StoreSlice = ReturnType<NonNullable<StoreWork>['start']>

/**
 * Reports a slow phase's elapsed time, including time spent awaiting work.
 * `detail` adds what the work's own parts took, from the time it began and
 * ended.
 */
export const slowWork = async <T>(
  report: ((diagnostic: Diagnostic) => void) | undefined,
  phase: string,
  sessionId: string,
  work: () => Promise<T>,
  commandId?: string,
  detail?: (began: number, ended: number) => string
): Promise<T> => {
  if (report === undefined) return work()
  const startedAt = Date.now()
  const began = performance.now()
  try {
    return await work()
  } finally {
    const ended = performance.now()
    const elapsed = ended - began
    if (elapsed >= 500) {
      try {
        report({
          sessionId,
          message:
            `Slow store work ${phase} session=${sessionId}` +
            (commandId === undefined ? '' : ` commandId=${commandId}`) +
            ` startedAt=${new Date(startedAt).toISOString()} endedAt=${new Date().toISOString()} elapsedMs=${elapsed.toFixed(1)}` +
            (detail === undefined ? '' : detail(began, ended)) +
            memoryNote()
        })
      } catch {
        // A report observer cannot change the result of store work.
      }
    }
  }
}
