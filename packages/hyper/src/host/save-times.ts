/**
 * Splits index saves into waiting for the write lock, writing, and COMMIT.
 * Written out only when the work they belong to was slow.
 */
export const createSaveTimes = (now = () => performance.now()) => {
  let saves = 0
  const total = { lock: 0, write: 0, commit: 0 }
  let longest = { ...total }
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
        end() {
          saves++
          total.lock += times.lock
          total.write += times.write
          total.commit += times.commit
          if (sum(times) >= sum(longest)) longest = times
        }
      }
    },
    writeDiagnostics: (): string =>
      `indexSaves=${saves} indexSaveMs=${format(total)} longestIndexSaveMs=${format(longest)}`
  }
}

export type SaveTimes = ReturnType<typeof createSaveTimes>
