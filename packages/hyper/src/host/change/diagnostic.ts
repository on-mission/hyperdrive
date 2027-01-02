import type { Diagnostic } from '../../manager/public.js'

/** Optional phase markers for a single explicit session deletion or agent stop. */
export const changeDiagnostic = (
  report: ((diagnostic: Diagnostic) => void) | undefined,
  operation: 'deleteSession' | 'stopAgent' | 'restoreConversation',
  sessionId: string,
  commandId?: string
) => {
  const origin = performance.now()
  return (phase: string) => {
    const started = performance.now()
    const emit = (
      state: 'start' | 'end' | 'error',
      error?: unknown,
      detail?: string
    ) => {
      try {
        report?.({
          sessionId,
          ...(state === 'error' ? { error } : {}),
          message: `${operation} sessionId=${sessionId}${commandId === undefined ? '' : ` commandId=${commandId}`} phase=${phase} state=${state} elapsedMs=${Math.round(performance.now() - origin)} phaseMs=${Math.round(performance.now() - started)}${detail === undefined ? '' : ` ${detail}`}`
        })
      } catch {
        // Diagnostics are observers and cannot affect the operation.
      }
    }
    emit('start')
    return (state: 'end' | 'error' = 'end', error?: unknown, detail?: string) =>
      emit(state, error, detail)
  }
}

export type ChangeDiagnostic = ReturnType<typeof changeDiagnostic>

export const measureChange = <T>(
  diagnostic: ChangeDiagnostic | undefined,
  phase: string,
  work: () => T
): T => {
  const done = diagnostic?.(phase)
  try {
    const result = work()
    done?.()
    return result
  } catch (error) {
    done?.('error', error)
    throw error
  }
}

export const measureChangeAsync = async <T>(
  diagnostic: ChangeDiagnostic | undefined,
  phase: string,
  work: () => Promise<T>,
  detail?: () => string
): Promise<T> => {
  const done = diagnostic?.(phase)
  try {
    const result = await work()
    done?.('end', undefined, detail?.())
    return result
  } catch (error) {
    done?.('error', error, detail?.())
    throw error
  }
}
