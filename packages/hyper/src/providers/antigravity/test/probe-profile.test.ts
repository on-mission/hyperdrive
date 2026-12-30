import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, onTestFinished, test, vi } from 'vitest'
import { loginShellEnvironment } from '../../../platform/login-shell-environment.js'
import { createAntigravityServices } from '../services.js'

const id = '11111111-1111-4111-8111-111111111111'
const harness = vi.hoisted(() => ({
  path: '',
  commands: [] as { argv: readonly string[]; env: Record<string, string> }[],
  flipHomeTo: ''
}))

vi.mock('../../../platform/index.js', async original => {
  const actual = await original<typeof import('../../../platform/index.js')>()
  return {
    ...actual,
    findExecutable: () => harness.path,
    runCommand: (input: {
      argv: readonly string[]
      env: Record<string, string>
    }) => {
      if (harness.flipHomeTo.length > 0)
        process.env['HOME'] = harness.flipHomeTo
      harness.commands.push({ argv: input.argv, env: input.env })
      const preview = [
        'Matched 1 conversation(s) to delete (416.0 KB on disk):',
        '  ID                                    SIZE      MODIFIED    ROLE  TITLE',
        `  ${id}  416.0 KB  2026-12-29  main  (untitled)`,
        '',
        'Dry run only; no changes made.'
      ].join('\n')
      const stdout = input.argv.includes('--help')
        ? 'Usage: conversations clean [id...]'
        : input.argv.includes('--dry-run')
          ? preview
          : ''
      return Promise.resolve({ status: 0, stdout, stderr: '', timedOut: false })
    }
  }
})

const conversation = async (home: string, sql: string) => {
  const directory = join(home, '.gemini', 'antigravity-cli', 'conversations')
  await mkdir(directory, { recursive: true })
  const db = new DatabaseSync(join(directory, `${id}.db`))
  db.exec(sql)
  db.close()
}

test('a HOME change cannot move the scratch read off the captured profile', async () => {
  // A profile under the real home keeps realpath equal to the path. A temp
  // directory under /var is skipped: its realpath crosses the /var link.
  const root = await mkdtemp(join(homedir(), '.hyper-agy-probe-'))
  const captured = join(root, 'captured')
  const other = join(root, 'other')
  const executable = join(root, 'agy')
  const original = process.env['HOME']
  const shell = vi.spyOn(loginShellEnvironment, 'isOn').mockReturnValue(false)
  onTestFinished(async () => {
    shell.mockRestore()
    if (original === undefined) delete process.env['HOME']
    else process.env['HOME'] = original
    await rm(root, { recursive: true, force: true })
  })
  await writeFile(executable, '')
  await conversation(
    captured,
    'CREATE TABLE gen_metadata (idx INTEGER, data BLOB); CREATE TABLE steps (idx INTEGER, metadata BLOB, message_content TEXT); CREATE TABLE trajectory_metadata_blob (data BLOB)'
  )
  await conversation(other, 'CREATE TABLE renamed (data BLOB)')
  harness.path = executable
  harness.commands = []
  harness.flipHomeTo = ''
  process.env['HOME'] = captured
  const service = createAntigravityServices({
    clientName: 'test',
    executable
  })
  onTestFinished(() => service.close())
  harness.flipHomeTo = other
  await expect(
    service.deleteScratch({
      vendorSessionId: id,
      nodeBinary: process.execPath,
      settings: { folder: root },
      preserveUsage: async () => {}
    })
  ).resolves.toBe('deleted')
  expect(process.env['HOME']).toBe(other)
  const deleted = harness.commands.filter(command =>
    command.argv.includes('--yes')
  )
  expect(deleted).toHaveLength(1)
  expect(deleted[0]?.env['HOME']).toBe(captured)
  expect(harness.commands.some(command => command.env['HOME'] === other)).toBe(
    false
  )
})
