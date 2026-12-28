/** The `errno` codes Hyper reacts to. Anything else is an unexpected failure. */
export type ErrnoCode =
  | 'ENOENT'
  | 'ENOTDIR'
  | 'EEXIST'
  | 'ESRCH'
  | 'EPERM'
  | 'EINVAL'
  | 'ECONNREFUSED'
  | 'ECONNRESET'
  | 'EPIPE'

/** A Node system error carrying this exact `code`. */
export const isErrno = (
  error: unknown,
  code: ErrnoCode
): error is NodeJS.ErrnoException =>
  error instanceof Error && 'code' in error && error.code === code

/**
 * A failed call's `errno` code, any code (`EACCES`, `ENOENT`, …), or null
 * when it carries none. For a failure's text only; branch with `isErrno`.
 */
export const errnoCodeOf = (error: unknown): string | null =>
  error instanceof Error &&
  'code' in error &&
  typeof error.code === 'string' &&
  error.code.length > 0
    ? error.code
    : null
