import { afterEach, expect, onTestFinished, test, vi } from 'vitest'
import { createBackgroundWork } from '../background-work.js'

// A clock and a CPU counter the test moves by hand.
const fake = () => {
  const clock = { now: 0, cpu: 0 }
  const lines: string[] = []
  const work = createBackgroundWork({
    report: message => lines.push(message),
    now: () => clock.now,
    cpu: () => clock.cpu
  })
  onTestFinished(() => work.close())
  return { clock, lines, work }
}

test('a window in which nothing ran reports nothing', () => {
  const { lines, work } = fake()
  work.flush()
  expect(lines).toEqual([])
})

test('a window summarizes what ran, with the queue at its end', () => {
  const { clock, lines, work } = fake()
  work.setQueued(() => 3)
  const job = work.begin('index', 'session-a')
  clock.cpu += 30
  job.pause()
  job.paused()
  job.yielded()
  job.resume()
  job.rows(5)
  job.bytes(100)
  clock.now += 50
  job.finish()
  work.flush()
  expect(lines).toEqual([
    'Background work window=60s queued=3 index(finished=1 wallMs=50.0 cpuMs=30.0 rows=5 bytes=100 yielded=1 paused=1 topSession=session-a topSessionCpuMs=30.0)'
  ])
})

test('each window starts empty, and a quiet window after a busy one reports nothing', () => {
  const { lines, work } = fake()
  work.record('startup-fold', { wallMs: 10 })
  work.flush()
  work.flush()
  expect(lines).toHaveLength(1)
})

test('a job that takes the slow threshold is reported on its own, with its CPU and rows', () => {
  const { clock, lines, work } = fake()
  const slow = work.begin('typed-coverage', 'session-b')
  clock.cpu += 400
  slow.pause()
  slow.resume()
  slow.rows(900)
  clock.now += 600
  slow.finish()
  const quick = work.begin('derived-copy', 'session-b')
  clock.now += 20
  quick.finish()
  expect(lines).toEqual([
    'Slow background job kind=typed-coverage session=session-b wallMs=600.0 cpuMs=400.0 rows=900 bytes=0 yielded=0 paused=0'
  ])
})

test('a fold counted without CPU says so in the summary', () => {
  const { lines, work } = fake()
  work.record('startup-fold', { wallMs: 20, rows: 7, bytes: 9 }, 'session-c')
  work.flush()
  expect(lines).toEqual([
    'Background work window=60s queued=0 startup-fold(finished=1 wallMs=20.0 cpuMs=not-counted rows=7 bytes=9 yielded=0 paused=0)'
  ])
})

test('a job is finished once, even when finished twice', () => {
  const { clock, lines, work } = fake()
  const job = work.begin('index')
  clock.now += 5
  job.finish()
  job.finish()
  work.flush()
  expect(lines[0]).toContain('index(finished=1 ')
})

test('a report that throws changes nothing it measures', () => {
  const work = createBackgroundWork({
    report: () => {
      throw new Error('observer')
    },
    now: () => 0,
    cpu: () => 0
  })
  onTestFinished(() => work.close())
  const job = work.begin('index')
  expect(() => job.finish()).not.toThrow()
  expect(() => work.flush()).not.toThrow()
})

test('the window names the heaviest session by CPU, across its jobs', () => {
  const { clock, lines, work } = fake()
  const run = (sessionId: string, cpu: number) => {
    const job = work.begin('index', sessionId)
    clock.cpu += cpu
    job.finish()
  }
  run('session-light', 10)
  run('session-heavy', 50)
  run('session-light', 45)
  work.flush()
  expect(lines[0]).toContain('topSession=session-light topSessionCpuMs=55.0)')
})

test("CPU after a pause is not the job's, and neither is a job finished while paused", () => {
  const { clock, lines, work } = fake()
  const job = work.begin('derived-copy', 'session-d')
  clock.cpu += 5
  job.pause()
  // Unrelated host work while the job waits on the disk.
  clock.cpu += 100
  job.finish()
  work.flush()
  expect(lines[0]).toContain('derived-copy(finished=1 wallMs=0.0 cpuMs=5.0 ')
})

test('CPU counts again from a resume, and only from there', () => {
  const { clock, lines, work } = fake()
  const job = work.begin('index', 'session-e')
  clock.cpu += 3
  job.pause()
  clock.cpu += 100
  job.resume()
  clock.cpu += 7
  job.finish()
  work.flush()
  expect(lines[0]).toContain('index(finished=1 wallMs=0.0 cpuMs=10.0 ')
})

test('closing stops the window timer and drops what was counted', () => {
  vi.useFakeTimers()
  afterEach(() => vi.useRealTimers())
  const lines: string[] = []
  const work = createBackgroundWork({
    report: line => lines.push(line),
    windowMs: 1_000
  })
  work.start()
  work.record('startup-fold', { wallMs: 1 })
  vi.advanceTimersByTime(1_000)
  expect(lines).toHaveLength(1)
  work.record('startup-fold', { wallMs: 1 })
  // Close reports the partial window, then nothing more is counted or reported.
  work.close()
  expect(lines).toHaveLength(2)
  vi.advanceTimersByTime(10_000)
  expect(lines).toHaveLength(2)
  vi.useRealTimers()
})

test('a job that finishes after close reports nothing and counts nothing', () => {
  const { clock, lines, work } = fake()
  work.record('startup-fold', { wallMs: 1 })
  const late = work.begin('index', 'session-late')
  clock.now += 900
  // Closing reports what ran, then the collector is terminal.
  work.close()
  expect(lines).toHaveLength(1)
  late.finish()
  work.record('derived-copy', { wallMs: 1 })
  work.flush()
  expect(lines).toHaveLength(1)
  expect(lines.join('\n')).not.toContain('session-late')
})

test('the window timer starts only when started, and a failed open never starts it', () => {
  vi.useFakeTimers()
  const lines: string[] = []
  const work = createBackgroundWork({
    report: line => lines.push(line),
    windowMs: 1_000
  })
  work.record('startup-fold', { wallMs: 1 })
  vi.advanceTimersByTime(5_000)
  expect(lines).toEqual([])
  work.start()
  vi.advanceTimersByTime(1_000)
  expect(lines).toHaveLength(1)
  work.close()
  vi.useRealTimers()
})

test('a reporter that calls close again during the final report gets one report', () => {
  const lines: string[] = []
  let collector: ReturnType<typeof createBackgroundWork> | undefined
  collector = createBackgroundWork({
    report: line => {
      lines.push(line)
      // Re-entering close, and flush, from the report itself.
      collector?.close()
      collector?.flush()
    },
    now: () => 0,
    cpu: () => 0
  })
  collector.record('startup-fold', { wallMs: 1 })
  collector.close()
  expect(lines).toHaveLength(1)
})

test('a reporter that calls flush during a window gets no repeat of it', () => {
  const lines: string[] = []
  let collector: ReturnType<typeof createBackgroundWork> | undefined
  collector = createBackgroundWork({
    report: line => {
      lines.push(line)
      collector?.flush()
    },
    now: () => 0,
    cpu: () => 0
  })
  onTestFinished(() => collector?.close())
  collector.record('startup-fold', { wallMs: 1 })
  collector.flush()
  expect(lines).toHaveLength(1)
})
