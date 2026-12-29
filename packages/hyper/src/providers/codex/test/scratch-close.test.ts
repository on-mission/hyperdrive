import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test, vi } from 'vitest'
import { nodeStandIn } from '../../../test/node-stand-in.js'
import { testTempRoot } from '../../../test/temp-root.js'
import { createCodexServices } from '../services.js'

vi.mock('../../../usage/history.js', async original => ({
  ...(await original<typeof import('../../../usage/history.js')>()),
  readScratchHistory: async () => []
}))

const threadId = '19a0aa53-8c97-4c47-80ed-19d4b2e04a83'

test.each([
  'thread/delete'
])('close stops a scratch app-server waiting for %s', async blocked => {
  const root = await mkdtemp(join(testTempRoot(), 'hyper-codex-scratch-close-'))
  const pidPath = join(root, 'pid')
  const stagePath = join(root, 'stage')
  const transcript = join(root, 'transcript.jsonl')
  const program = String.raw`
const fs = require('node:fs');
const readline = require('node:readline');
fs.writeFileSync(PID, String(process.pid));
process.stdin.on('end', () => process.exit(0));
readline.createInterface({ input: process.stdin }).on('line', line => {
  const frame = JSON.parse(line);
  if (typeof frame.id !== 'number') return;
  fs.writeFileSync(STAGE, frame.method);
  if (frame.method === BLOCKED) return;
  const result = frame.method === 'thread/read' ? { thread: { id: THREAD, path: TRANSCRIPT } } : {};
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: frame.id, result }) + '\n');
});
setInterval(() => {}, 1000);
`
    .replaceAll('PID', JSON.stringify(pidPath))
    .replaceAll('STAGE', JSON.stringify(stagePath))
    .replaceAll('BLOCKED', JSON.stringify(blocked))
    .replaceAll('THREAD', JSON.stringify(threadId))
    .replaceAll('TRANSCRIPT', JSON.stringify(transcript))
  const executable = nodeStandIn(join(root, 'codex'), { source: program })
  const services = createCodexServices({
    clientName: 'test',
    executable,
    home: root
  })
  try {
    const deletion = services.deleteScratch({
      vendorSessionId: threadId,
      nodeBinary: process.execPath,
      settings: { folder: root },
      preserveUsage: async () => {}
    })
    let earlyExit: Error | undefined
    const settled = deletion.then(
      () => {
        earlyExit = new Error(
          'Scratch deletion returned before the blocked request'
        )
        return 'returned'
      },
      cause => {
        earlyExit = new Error(
          'Scratch deletion failed before the blocked request',
          { cause }
        )
        return 'rejected'
      }
    )
    await vi.waitFor(
      async () => {
        if (earlyExit !== undefined) throw earlyExit
        expect(await readFile(stagePath, 'utf8')).toBe(blocked)
      },
      { timeout: 10_000 }
    )
    const pid = Number(await readFile(pidPath, 'utf8'))
    expect(() => process.kill(pid, 0)).not.toThrow()
    if (process.platform !== 'win32') {
      const identity =
        process.platform === 'linux'
          ? await readFile(`/proc/${pid}/cmdline`, 'utf8')
          : execFileSync(
              '/bin/ps',
              ['-p', String(pid), '-o', 'lstart=', '-o', 'command='],
              { encoding: 'utf8' }
            )
      expect(identity).toContain(executable)
    }
    await services.close()
    expect(await settled).toBe('rejected')
    await vi.waitFor(() =>
      expect(() => process.kill(pid, 0)).toThrow(
        expect.objectContaining({ code: 'ESRCH' })
      )
    )
  } finally {
    await services.close()
    await rm(root, { recursive: true, force: true })
  }
}, 15_000)
