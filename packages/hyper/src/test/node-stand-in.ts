import { copyFileSync, writeFileSync } from 'node:fs'
import { inject } from 'vitest'

const quote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`

/** Install a vendor stand-in which runs a fixture script with the real Node. */
export const nodeStandIn = (
  path: string,
  program: { entry: string } | { source: string }
): string => {
  const entry = 'entry' in program ? program.entry : `${path}.cjs`
  if ('source' in program) writeFileSync(entry, program.source)
  const windowsBinary = inject('hyperNodeStandIn')
  if (windowsBinary !== null) {
    const executable = `${path}.exe`
    copyFileSync(windowsBinary, executable)
    writeFileSync(`${path}.launch`, `${process.execPath}\n${entry}\n`)
    return executable
  }
  writeFileSync(
    path,
    `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(entry)} "$@"\n`,
    { mode: 0o755 }
  )
  return path
}
