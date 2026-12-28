import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import { HyperFailure } from '../../failure.js'
import { dataFolder } from '../../platform/data-folder.js'
import { absentPid, macosStart } from '../../test/process-start-fixtures.js'
import { serveSessionManager } from '../server.js'

const hostPlatform = Object.getOwnPropertyDescriptor(process, 'platform')
const made: string[] = []

afterEach(async () => {
  if (hostPlatform !== undefined) {
    Object.defineProperty(process, 'platform', hostPlatform)
  }
  for (const path of made.splice(0)) {
    await rm(path, { recursive: true, force: true })
  }
})

const pretendLinux = (): void => {
  Object.defineProperty(process, 'platform', {
    configurable: true,
    value: 'linux'
  })
}

// A pre-release Linux Hyper wrote `{ port, pid, startedAt, tokenFile }`
// endpoint files. Linux now records `{ bootId, startTicks }`, so such a file
// is the other shape: its owner can never be checked here, so serving is
// refused. As with the data-folder lock, the refusal names the file, so
// whoever meets it knows what to delete. Every read is real: the foreign
// shape is decided before anything is read from `/proc`, and before the
// server reads its own start.
test.each([
  ['gone', absentPid],
  ['still running', process.pid]
])('on Linux a pre-release { port, pid, startedAt, tokenFile } endpoint file whose owner is %s is refused (already-running), naming the file', async (_case, pid) => {
  const root = await mkdtemp(join(tmpdir(), 'hyper-prerelease-endpoint-'))
  made.push(root)
  const folder = join(root, 'data')
  const endpointFile = dataFolder.endpoint(folder)
  await mkdir(folder, { recursive: true, mode: 0o700 })
  const body = `${JSON.stringify({
    port: 45_678,
    pid,
    ...macosStart(1_765_000_000_000),
    tokenFile: dataFolder.token(folder)
  })}\n`
  await writeFile(endpointFile, body, { mode: 0o600 })
  pretendLinux()

  // Serving reads only the data folder before it decides on the existing
  // endpoint file; the refusal comes before any other manager call.
  const manager = { dataDirectory: folder } as Parameters<
    typeof serveSessionManager
  >[0]
  const refused = await serveSessionManager(manager).then(
    served => served.close().then(() => null),
    (error: unknown) => error
  )

  if (!(refused instanceof HyperFailure)) {
    throw new Error(`Expected a refusal, got ${String(refused)}.`)
  }
  expect(refused.kind).toBe('already-running')
  expect(refused.message).toContain(endpointFile)
  // Refused, not replaced.
  expect(await readFile(endpointFile, 'utf8')).toBe(body)
})
