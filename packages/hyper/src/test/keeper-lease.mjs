import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { chmod, copyFile, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Give a test an executable path no other test can use. The pipe is the
 * lifetime of its owner, even if that process is killed before its finally. */
export async function leaseKeeper(source) {
  const directory = await mkdtemp(join(tmpdir(), 'hyper-keeper-lease-'))
  const binary = join(directory, basename(source))
  try {
    await copyFile(source, binary)
    await chmod(binary, 0o700)
    const reaper = spawn(
      process.execPath,
      [fileURLToPath(new URL('./keeper-reaper.mjs', import.meta.url)), binary],
      {
        detached: true,
        stdio: ['pipe', 'ignore', 'inherit', 'ipc'],
        windowsHide: true
      }
    )
    reaper.stdin.on('error', () => {})
    const stopped = new Promise(resolve => {
      reaper.once('error', resolve)
      reaper.once('exit', (code, signal) =>
        resolve(
          code === 0
            ? undefined
            : Error(`Keeper reaper exited: ${code ?? signal}`)
        )
      )
    })
    // Do not expose the executable until the reaper can handle interruption.
    await Promise.race([
      once(reaper, 'message'),
      stopped.then(error => {
        throw error ?? Error('Keeper reaper exited before it was ready')
      })
    ])
    reaper.unref()
    reaper.stdin.unref()
    return {
      binary,
      async stop() {
        reaper.ref()
        reaper.stdin.end()
        const error = await stopped
        if (error !== undefined) throw error
      }
    }
  } catch (error) {
    await rm(directory, { recursive: true, force: true })
    throw error
  }
}
