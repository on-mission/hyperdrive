import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, realpath, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, onTestFinished, test, vi } from 'vitest'
import { loginShellEnvironment } from '../../../platform/login-shell-environment.js'
import { nodeStandIn } from '../../../test/node-stand-in.js'
import { readAntigravityHistory } from '../history.js'
import { createAntigravityServices } from '../services.js'

/** agy's own folder in every way a person can reach it. */

const id = '11111111-1111-4111-8111-111111111111'
const tables =
  'CREATE TABLE gen_metadata (idx INTEGER, data BLOB); CREATE TABLE steps (idx INTEGER, metadata BLOB, message_content TEXT); CREATE TABLE trajectory_metadata_blob (data BLOB)'

// A junction needs no privilege on Windows; elsewhere the type is ignored.
const link = (target: string, path: string) => symlink(target, path, 'junction')
const cli = join('.gemini', 'antigravity-cli')
const saveConversation = (folder: string, name: string) => {
  const db = new DatabaseSync(join(folder, `${name}.db`))
  db.exec(tables)
  db.close()
}

const setups = {
  'a plain home folder': async (root: string) => {
    await mkdir(join(root, 'home', cli), { recursive: true })
    return join(root, 'home')
  },
  'a home folder reached through a link': async (root: string) => {
    await mkdir(join(root, 'home', cli), { recursive: true })
    await link(join(root, 'home'), join(root, 'linked'))
    return join(root, 'linked')
  },
  'a linked .gemini': async (root: string) => {
    await mkdir(join(root, 'home'))
    await mkdir(join(root, 'dotfiles', 'antigravity-cli'), { recursive: true })
    await link(join(root, 'dotfiles'), join(root, 'home', '.gemini'))
    return join(root, 'home')
  },
  'a linked antigravity-cli': async (root: string) => {
    await mkdir(join(root, 'home', '.gemini'), { recursive: true })
    await mkdir(join(root, 'elsewhere'))
    await link(join(root, 'elsewhere'), join(root, 'home', cli))
    return join(root, 'home')
  },
  'two names for one folder': async (root: string) => {
    await mkdir(join(root, 'home', cli), { recursive: true })
    await link(
      join(root, 'home', cli),
      join(root, 'home', '.gemini', 'antigravity')
    )
    return join(root, 'home')
  },
  'one root inside another': async (root: string) => {
    await mkdir(join(root, 'home', cli), { recursive: true })
    await link(
      join(root, 'home', '.gemini'),
      join(root, 'home', '.gemini', 'antigravity')
    )
    return join(root, 'home')
  }
}
const names = Object.keys(setups) as (keyof typeof setups)[]

const homeOf = async (setup: keyof typeof setups) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'hyper-agy-roots-')))
  onTestFinished(() =>
    rm(root, { recursive: true, force: true, maxRetries: 5 })
  )
  return { root, home: await setups[setup](root) }
}

test.each(
  names
)('the history of %s is read, each conversation once', async setup => {
  const { root, home } = await homeOf(setup)
  const conversations = join(home, cli, 'conversations')
  await mkdir(conversations)
  saveConversation(conversations, id)
  // A link inside the history folder is still not followed.
  await mkdir(join(root, 'other'))
  saveConversation(join(root, 'other'), 'not-in-the-history')
  await link(join(root, 'other'), join(conversations, 'other'))
  const { sources } = await readAntigravityHistory({ home, env: {} })
  expect(sources).toMatchObject([
    { found: true, files: 1, unreadableFiles: 0, failedFiles: 0 }
  ])
})

/** An agy that saves the conversation session/new opens, as agy does. */
const agy = `const fs = require('node:fs')
const { join } = require('node:path')
const folder = join(process.env.HOME, '.gemini', 'antigravity-cli', 'conversations')
const file = join(folder, '${id}.db')
const args = process.argv.slice(2)
if (args.includes('--version')) {
  console.log('1.6.4')
  process.exit(0)
}
if (args[0] === 'conversations') {
  if (args.includes('--help')) console.log('Usage: conversations clean [id...]')
  else if (args.includes('--dry-run'))
    console.log([
      'Matched 1 conversation(s) to delete (416.0 KB on disk):',
      '  ID                                    SIZE      MODIFIED    ROLE  TITLE',
      '  ${id}  416.0 KB  2026-12-29  main  (untitled)',
      '',
      'Dry run only; no changes made.'
    ].join('\\n'))
  else fs.rmSync(file)
  process.exit(0)
}
const send = (id, result) => console.log(JSON.stringify({ jsonrpc: '2.0', id, result }))
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const { id, method } = JSON.parse(line)
  if (method === 'initialize') send(id, { authMethods: [] })
  if (method !== 'session/new') return
  fs.mkdirSync(folder, { recursive: true })
  const db = new (require('node:sqlite').DatabaseSync)(file)
  db.exec('${tables}')
  db.close()
  send(id, {
    sessionId: '${id}',
    models: { availableModels: [{ modelId: 'gemini-4-carbon', name: 'Carbon' }], currentModelId: 'gemini-4-carbon' },
    modes: { availableModes: [{ id: 'default' }], currentModeId: 'default' }
  })
})
`

test.each(
  names
)('status and the catalogue find and delete their scratch conversation in %s', async setup => {
  const { root, home } = await homeOf(setup)
  const before = process.env['HOME']
  const shell = vi.spyOn(loginShellEnvironment, 'isOn').mockReturnValue(false)
  process.env['HOME'] = home
  const service = createAntigravityServices({
    clientName: 'test',
    executable: nodeStandIn(join(root, 'agy'), { source: agy })
  })
  onTestFinished(async () => {
    await service.close()
    shell.mockRestore()
    if (before === undefined) delete process.env['HOME']
    else process.env['HOME'] = before
  })
  const signal = new AbortController().signal
  const file = join(home, cli, 'conversations', `${id}.db`)
  await expect(service.account.read(signal)).resolves.toMatchObject({
    kind: 'installed',
    signIn: { kind: 'signed-in' }
  })
  expect(existsSync(file)).toBe(false)
  await expect(service.models.catalogue({ signal })).resolves.toMatchObject({
    models: [{ id: 'gemini-4-carbon' }]
  })
  expect(existsSync(file)).toBe(false)
})
