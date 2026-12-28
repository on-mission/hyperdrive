import type { ProcessStart } from '../platform/index.js'

// Process starts for tests that write a persisted record by hand. A record
// carries its owner's start flat: `{ startedAt }` on macOS, `{ bootId,
// startTicks }` on Linux. A record of the other host's shape is never read
// as dead, so a test that needs a reclaimable owner writes this host's
// shape, and a test about the other shape asks for it by name.

/** No process has this pid: `kill(pid, 0)` answers ESRCH. */
export const absentPid = 2_147_483_647

/** A well-formed boot id that is not this boot's. */
export const otherBootId = '00000000-0000-4000-8000-000000000000'

export const macosStart = (startedAt = 0): { startedAt: number } => ({
  startedAt
})

export const linuxStart = (
  startTicks = 0,
  bootId = otherBootId
): Extract<ProcessStart, { bootId: string }> => ({ bootId, startTicks })

/** A start of this host's shape. */
export const hostShapedStart = (): ProcessStart =>
  process.platform === 'linux' ? linuxStart() : macosStart()

/** A start of the other host's shape. */
export const foreignShapedStart = (): ProcessStart =>
  process.platform === 'linux' ? macosStart() : linuxStart()

/** Both shapes in one body: no record schema may accept it. */
export const mixedStart = (): {
  startedAt: number
  bootId: string
  startTicks: number
} => {
  const { bootId, startTicks } = linuxStart()
  return { startedAt: macosStart().startedAt, bootId, startTicks }
}
