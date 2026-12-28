import { captureErrorFields } from '../../failure.js'
import type { CursorSdkModule } from './sdk-install.js'

export function cursorWorkerError(
  sdk: Pick<CursorSdkModule, 'RateLimitError' | 'AuthenticationError'>,
  error: unknown
) {
  const raw = captureErrorFields(error)
  const fields =
    raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  return {
    ...fields,
    ...(error instanceof sdk.RateLimitError
      ? { name: 'RateLimitError' }
      : error instanceof sdk.AuthenticationError
        ? { name: 'AuthenticationError' }
        : {}),
    raw
  }
}
