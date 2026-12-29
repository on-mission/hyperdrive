import type { Diagnostic } from '../manager/public.js'

/** Measures uninterrupted synchronous slices, leaving waits between them out. */
export const storeWork = (
  report: ((diagnostic: Diagnostic) => void) | undefined,
  step: string,
  sessionId: string,
  incarnation: string | (() => string | undefined),
  now = () => performance.now()
) => {
  if (report === undefined) return undefined
  const phases = new Map<string, number>()
  let startedAt: number | undefined
  let endedAt = 0
  let total = 0
  let maxSlice = 0
  const start = () => {
    startedAt ??= Date.now()
    const began = now()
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
        total += elapsed
        maxSlice = Math.max(maxSlice, elapsed)
        endedAt = Date.now()
      }
    }
  }
  return {
    start,
    finish(details?: string) {
      if (total < 500) return
      const times = [...phases]
        .map(([name, ms]) => `${name}Ms=${ms.toFixed(1)}`)
        .join(' ')
      try {
        report({
          sessionId,
          message:
            `Slow store work ${step} session=${sessionId} incarnation=${(typeof incarnation === 'function' ? incarnation() : incarnation) ?? 'unknown'} ` +
            `startedAt=${new Date(startedAt!).toISOString()} endedAt=${new Date(endedAt).toISOString()} ` +
            `syncMs=${total.toFixed(1)} maxSliceMs=${maxSlice.toFixed(1)} ${times}` +
            (details === undefined ? '' : ` ${details}`)
        })
      } catch {
        // A report observer cannot change the result of store work.
      }
    }
  }
}

export type StoreWork = ReturnType<typeof storeWork>
export type StoreSlice = ReturnType<NonNullable<StoreWork>['start']>
