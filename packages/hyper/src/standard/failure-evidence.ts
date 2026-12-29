import {
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  writeFile
} from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'

const children = async (path: string) => {
  try {
    if (!(await lstat(path)).isDirectory()) return []
    return await readdir(path, { withFileTypes: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
}

/** Keep the test transcript and Keeper tape without copying the test profile. */
export const retainFailure = async (
  results: string,
  root: string,
  consoleOutput: string
): Promise<string> => {
  const evidence = resolve(dirname(results), `${basename(results)}-evidence`)
  await mkdir(evidence, { recursive: true, mode: 0o700 })
  const destination = await mkdtemp(join(evidence, `${basename(root)}-`))
  await writeFile(join(destination, 'console.log'), consoleOutput, {
    mode: 0o600
  })
  const copyRecord = async (relative: string) => {
    const record = join(relative, 'record')
    for (const incarnation of await children(join(root, record))) {
      if (!incarnation.isDirectory()) continue
      const tape = join(record, incarnation.name)
      const target = join(destination, tape)
      for (const file of await children(join(root, tape))) {
        if (
          !file.isFile() ||
          (file.name !== 'checkpoint.bin' && !/^\d{16,}\.log$/.test(file.name))
        )
          continue
        await mkdir(target, { recursive: true, mode: 0o700 })
        await copyFile(join(root, tape, file.name), join(target, file.name))
      }
    }
  }
  for (const session of await children(join(root, 'sessions'))) {
    if (!session.isDirectory()) continue
    const relative = join('sessions', session.name)
    await copyRecord(relative)
    const incarnations = join(relative, 'incarnations')
    for (const incarnation of await children(join(root, incarnations))) {
      if (incarnation.isDirectory())
        await copyRecord(join(incarnations, incarnation.name))
    }
  }
  return destination
}
