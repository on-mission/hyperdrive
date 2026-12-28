import { HyperFailure } from '../failure.js'

/** Throws unless `pid` is a positive whole number. */
export const requirePid = (pid: number): void => {
  if (!Number.isInteger(pid) || pid <= 0) {
    throw new HyperFailure('invalid-request', 'The process id is not valid.')
  }
}
