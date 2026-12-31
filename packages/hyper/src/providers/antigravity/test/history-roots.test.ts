import { mkdir, mkdtemp, realpath, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, onTestFinished, test } from 'vitest'
import { antigravityHistoryRoots } from '../history.js'

const folder = async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'hyper-agy-roots-')))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  return root
}
// A junction needs no privilege on Windows; elsewhere the type is ignored.
const link = (target: string, path: string) => symlink(target, path, 'junction')
const cli = join('.gemini', 'antigravity-cli')

test('a home folder reached through a link still has its history read', async () => {
  const root = await folder()
  const home = join(root, 'home')
  await mkdir(join(home, cli, 'conversations'), { recursive: true })
  await link(home, join(root, 'linked'))
  const real = join(home, cli, 'conversations')
  expect(await antigravityHistoryRoots({ home, env: {} })).toContain(real)
  expect(
    await antigravityHistoryRoots({ home: join(root, 'linked'), env: {} })
  ).toContain(real)
})

test('a default folder that is itself a link is not followed, whichever way the home is reached', async () => {
  const root = await folder()
  const home = join(root, 'home')
  const elsewhere = join(root, 'elsewhere')
  await mkdir(join(home, '.gemini'), { recursive: true })
  await mkdir(join(elsewhere, 'conversations'), { recursive: true })
  await link(elsewhere, join(home, cli))
  await link(home, join(root, 'linked'))
  for (const path of [home, join(root, 'linked')])
    expect(
      (await antigravityHistoryRoots({ home: path, env: {} })).filter(found =>
        found.startsWith(elsewhere)
      )
    ).toEqual([])
})
