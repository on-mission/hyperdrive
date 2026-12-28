import { HyperFailure } from '../failure.js'

/**
 * A data-folder record whose owner's start is not in this host's shape: one
 * an earlier Hyper version or another operating system wrote. Its owner can
 * never be checked from here, so the record is left in place; the message
 * names the file, so whoever meets it knows what to remove. `record` is what
 * the file is, as the message's subject ("This data folder's lock").
 */
export const recordOfAnotherShape = (
  record: string,
  file: string
): HyperFailure =>
  new HyperFailure(
    'already-running',
    `${record} was written by a Hyper this one can't check ` +
      `(another version, or another operating system), so it is left in place: ${file}. ` +
      'If no Hyper is running for this data folder, delete that file and try again.'
  )

export const alreadyRunning = (reason?: string): HyperFailure =>
  new HyperFailure(
    'already-running',
    reason === undefined
      ? 'A session manager is already running for this data folder.'
      : 'A session manager is already running for this data folder: ' +
          `${reason}.`
  )
