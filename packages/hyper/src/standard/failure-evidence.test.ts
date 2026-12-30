import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile
} from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { expect, test } from 'vitest'
import { testTempRoot } from '../test/temp-root.js'
import { retainFailure } from './failure-evidence.js'

test('keeps the console and both Keeper record layouts alongside results', async () => {
  const scratch = await mkdtemp(join(testTempRoot(), 'standard-evidence-'))
  const root = join(scratch, 'case')
  const results = join(scratch, 'results', 'nightly.jsonl')
  const paths = [
    join('sessions', 'session', 'record', 'a'),
    join('sessions', 'session', 'incarnations', 'b', 'record', 'b')
  ]
  const segment = '0000000000000000.log'
  try {
    for (const path of paths) {
      await mkdir(join(root, path), { recursive: true })
      await writeFile(join(root, path, segment), path)
      await writeFile(join(root, path, 'checkpoint.bin'), 'checkpoint')
      await writeFile(join(root, path, 'writer.lock'), 'lock')
    }
    await writeFile(join(root, 'sessions', 'session', 'keeper.json'), '{}')
    await mkdir(join(root, 'providers', 'cursor'), { recursive: true })
    await writeFile(join(root, 'providers', 'cursor', 'credentials.json'), '{}')

    const saved = await retainFailure(
      results,
      root,
      'conversation: ask started'
    )
    await rm(root, { recursive: true, force: true })

    expect(dirname(saved)).toBe(
      join(dirname(results), 'nightly.jsonl-evidence')
    )
    expect((await readdir(saved)).sort()).toEqual(['console.log', 'sessions'])
    await expect(readFile(join(saved, 'console.log'), 'utf8')).resolves.toBe(
      'conversation: ask started'
    )
    expect((await readdir(join(saved, 'sessions', 'session'))).sort()).toEqual([
      'incarnations',
      'record'
    ])
    for (const path of paths) {
      expect((await readdir(join(saved, path))).sort()).toEqual([
        segment,
        'checkpoint.bin'
      ])
      await expect(readFile(join(saved, path, segment), 'utf8')).resolves.toBe(
        path
      )
    }
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
})
