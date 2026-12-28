import type { Diagnostic } from '../../manager/public.js'

/** Optional phase markers for a single explicit session deletion or agent stop. */
export const changeDiagnostic = (
  report: ((diagnostic: Diagnostic) => void) | undefined,
  operation: 'deleteSession' | 'stopAgent',
  sessionId: string
) => {
  const origin = performance.now()
  return (phase: string) => {
    const started = performance.now()
    const emit = (state: 'start' | 'end' | 'error', error?: unknown) => {
      try {
        report?.({
          sessionId,
          ...(state === 'error' ? { error } : {}),
          message: `${operation} sessionId=${sessionId} phase=${phase} state=${state} elapsedMs=${Math.round(performance.now() - origin)} phaseMs=${Math.round(performance.now() - started)}`
        })
      } catch {
        // Diagnostics are observers and cannot affect the operation.
      }
    }
    emit('start')
    return (state: 'end' | 'error' = 'end', error?: unknown) =>
      emit(state, error)
  }
}

export type ChangeDiagnostic = ReturnType<typeof changeDiagnostic>
