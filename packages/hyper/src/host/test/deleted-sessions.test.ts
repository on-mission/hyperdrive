import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { dataFolder } from '../../platform/data-folder.js'
import {
  appendDeletedBindings,
  type DeletedBinding,
  readDeletedBindings
} from '../deleted-sessions.js'

const first: DeletedBinding = {
  provider: 'claude',
  vendorIds: ['vendor-a', 'vendor-b'],
  settings: { effort: 'high' }
}
const second: DeletedBinding = {
  provider: 'codex',
  vendorIds: ['vendor-c'],
  settings: { fast: true }
}

let dataDirectory: string

beforeEach(async () => {
  dataDirectory = await mkdtemp(join(tmpdir(), 'hyper-deleted-sessions-'))
})

afterEach(async () => {
  await rm(dataDirectory, { recursive: true, force: true })
})

test('reads no bindings when nothing was deleted', async () => {
  expect(await readDeletedBindings(dataDirectory)).toEqual([])
})

test('reads back appended bindings, oldest first', async () => {
  await appendDeletedBindings(dataDirectory, [first])
  await appendDeletedBindings(dataDirectory, [second])
  expect(await readDeletedBindings(dataDirectory)).toEqual([first, second])
})

test('passes over a malformed line and an off-schema line, keeping the bindings around them', async () => {
  const file = dataFolder.deletedSessions(dataDirectory)
  await mkdir(dirname(file), { recursive: true })
  await writeFile(
    file,
    [
      JSON.stringify(first),
      '{"provider":"claude","vendorIds":["vendor-x"',
      JSON.stringify({ provider: 'claude', vendorIds: [''], settings: {} }),
      JSON.stringify(second),
      ''
    ].join('\n'),
    'utf8'
  )
  const diagnosed: number[] = []
  expect(
    await readDeletedBindings(dataDirectory, line => diagnosed.push(line))
  ).toEqual([first, second])
  expect(diagnosed).toEqual([2, 3])
})

test('a partial append cannot swallow the next durable usage record', async () => {
  const file = dataFolder.deletedSessions(dataDirectory)
  await mkdir(dirname(file), { recursive: true })
  await writeFile(file, '{"provider":"codex"', 'utf8')
  await Promise.all([
    appendDeletedBindings(dataDirectory, [first]),
    appendDeletedBindings(dataDirectory, [second])
  ])
  const diagnosed: number[] = []
  expect(
    await readDeletedBindings(dataDirectory, line => diagnosed.push(line))
  ).toEqual([first, second])
  expect(diagnosed).toEqual([1])
})
