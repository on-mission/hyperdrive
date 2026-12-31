/**
 * Splits index saves into waiting for the write lock, writing, and COMMIT.
 * Counts the raw slots saved with them: those rows live in the main store, so
 * that part would still sync if the index moved to a file of its own.
 * Written out only when the work they belong to was slow.
 */
export const createSaveTimes = (now = () => performance.now()) => {
  let saves = 0
  const total = { lock: 0, write: 0, commit: 0 }
  let longest = { ...total }
  let rawSlots = 0
  let longestRawSlots = 0
  const sum = (times: typeof total) => times.lock + times.write + times.commit
  const format = (times: typeof total) =>
    `lock:${times.lock.toFixed(1)},write:${times.write.toFixed(1)},commit:${times.commit.toFixed(1)}`
  return {
    start() {
      const times = { lock: 0, write: 0, commit: 0 }
      let last = now()
      return {
        /** Counts the time since the previous step, also of one that failed. */
        phase(name: keyof typeof times) {
          const at = now()
          times[name] = at - last
          last = at
        },
        /** `slots` is what the save committed: none if it failed. */
        end(slots = 0) {
          saves++
          total.lock += times.lock
          total.write += times.write
          total.commit += times.commit
          rawSlots += slots
          if (sum(times) < sum(longest)) return
          longest = times
          longestRawSlots = slots
        }
      }
    },
    writeDiagnostics: (): string =>
      `indexSaves=${saves} indexSaveMs=${format(total)} longestIndexSaveMs=${format(longest)} indexSaveRawSlots=${rawSlots} longestIndexSaveRawSlots=${longestRawSlots}`
  }
}

export type SaveTimes = ReturnType<typeof createSaveTimes>
