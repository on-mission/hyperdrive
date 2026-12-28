import { execFileSync } from 'node:child_process'
import { isAbsolute } from 'node:path'

/** Live tests may supply a vendor binary; otherwise resolve it from PATH. */
export function codexTestExecutable(): string {
  const executable =
    process.env['HYPER_CODEX_EXECUTABLE'] ??
    execFileSync('which', ['codex'], { encoding: 'utf8' }).trim()
  if (!isAbsolute(executable))
    throw new Error('Codex test executable must be an absolute path.')
  return executable
}
