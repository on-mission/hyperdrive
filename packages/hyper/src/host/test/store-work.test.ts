import { expect, test, vi } from 'vitest'
import { storeWork } from '../store-work.js'

test('store work counts synchronous phases and excludes time between slices', async () => {
  const report = vi.fn()
  let now = 0
  let cpu = 0
  const work = storeWork(
    report,
    'typed-backfill',
    'session',
    'incarnation',
    () => now,
    () => cpu
  )!
  const first = work.start()
  now += 180
  first.phase('decode')
  now += 160
  first.end('index')
  await Promise.resolve().then(() => {
    now += 10_000
  })
  work.finish()
  expect(report).not.toHaveBeenCalled()
  const second = work.start()
  now += 140
  cpu += 30
  second.phase('decode')
  now += 20
  second.end('index')
  work.finish()
  expect(report).toHaveBeenCalledExactlyOnceWith({
    sessionId: 'session',
    message: expect.stringMatching(
      /^Slow store work typed-backfill session=session incarnation=incarnation startedAt=\S+ endedAt=\S+ syncMs=500\.0 cpuMs=30\.0 maxSliceMs=340\.0 maxSliceCpuMs=0\.0 decodeMs=320\.0 indexMs=180\.0 openStores=\d+ external=\d+ arrayBuffers=\d+$/
    )
  })
})
