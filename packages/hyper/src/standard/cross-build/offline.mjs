import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { mkdtemp, readdir, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { backup, DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { leaseKeeper } from '../../test/keeper-lease.mjs'

process.once('disconnect', () => process.exit(1))

const [a, b] = process.argv.slice(2)
assert.ok(a && b, 'Usage: node offline.mjs OLD_BUILD NEW_BUILD')
const [older, newer] = await Promise.all([realpath(a), realpath(b)])
assert.notEqual(older, newer, 'Supply two different build folders')

// The session store version each build writes. When the newer one is higher,
// the older build refuses the newer stores (as designed), and rolling back is
// from the pre-update backup: the check takes one before the newer host first
// opens the folder and restores it before the older host comes back.
const storeVersion = async build =>
  (
    await import(
      pathToFileURL(join(build, 'packages/hyper/dist/host/session-store.js'))
        .href
    )
  ).sessionStoreVersion
const [olderVersion, newerVersion] = await Promise.all([
  storeVersion(older),
  storeVersion(newer)
])
const bumped = newerVersion > olderVersion

// Every session store under the folder, as an update's backup holds them.
const stores = async root => {
  const found = []
  const walk = async dir => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) await walk(path)
      else if (entry.name === 'session.sqlite') found.push(path)
    }
  }
  await walk(join(root, 'sessions')).catch(() => {})
  return found
}
const takeBackup = async root => {
  const copies = []
  for (const store of await stores(root)) {
    const db = new DatabaseSync(store, { readOnly: true })
    try {
      await backup(db, `${store}.backup`)
    } finally {
      db.close()
    }
    copies.push(store)
  }
  return copies
}
const restoreBackup = async copies => {
  for (const store of copies) {
    const from = new DatabaseSync(`${store}.backup`, { readOnly: true })
    try {
      await backup(from, store)
    } finally {
      from.close()
    }
  }
}

async function run(id, mode, scenario, reverse = false) {
  if (reverse && bumped) {
    // The newer build starts these agents, so there is no pre-update state to
    // roll back to; the older build refuses newer stores by design.
    console.log(
      `${id} ${scenario} ${mode} reverse: not run (store version ${olderVersion} -> ${newerVersion}; rollback is from the pre-update backup)`
    )
    return
  }
  const root = await mkdtemp(
    join(
      process.platform === 'win32' ? tmpdir() : '/tmp',
      'hyper-cross-offline-'
    )
  )
  const leases = new Map()
  async function invoke(build, side) {
    let lease = leases.get(build)
    if (lease === undefined) {
      const source =
        process.env.HYPER_KEEPER_TEST_BINARY ??
        join(
          build,
          'keeper',
          'target',
          'debug',
          process.platform === 'win32' ? 'hyper-keeper.exe' : 'hyper-keeper'
        )
      lease = await leaseKeeper(source)
      leases.set(build, lease)
    }
    return new Promise((resolve, reject) => {
      const child = fork(
        new URL('./host.mjs', import.meta.url),
        [build, root, id, side, mode, scenario],
        {
          stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
          env: { ...process.env, HYPER_KEEPER_TEST_BINARY: lease.binary }
        }
      )
      let diagnostic = ''
      child.stdout.on('data', chunk => {
        diagnostic += chunk
      })
      child.stderr.on('data', chunk => {
        diagnostic += chunk
      })
      const timer = setTimeout(() => child.kill('SIGKILL'), 12_000)
      let barrier = false
      child.on('message', message => {
        if (message.type === 'barrier') barrier = child.kill('SIGKILL')
      })
      child.on('error', reject)
      child.on('close', (code, signal) => {
        clearTimeout(timer)
        const passed =
          side === 'a' && mode === 'kill'
            ? barrier && signal === 'SIGKILL'
            : code === 0
        if (passed) resolve()
        else
          reject(
            new Error(
              `${id} ${scenario} ${mode}: host ${side.toUpperCase()} exited with ${code ?? signal}\n${diagnostic}`
            )
          )
      })
    })
  }
  try {
    await invoke(reverse ? newer : older, 'a')
    const copies = !reverse && bumped ? await takeBackup(root) : []
    await invoke(reverse ? older : newer, 'b')
    if (scenario === 'requests') {
      // Back to the older build: from the pre-update backup when the store
      // version changed, as an update's rollback does.
      // Across a store bump, what the newer host wrote after the backup is not
      // in it, so the older build's continuity step can't hold; the rollback
      // is the older build opening the restored backup and ending the agents.
      if (copies.length > 0) {
        await restoreBackup(copies)
        await invoke(older, 'cleanup')
      } else await invoke(older, 'c')
    }
    const { pid } = JSON.parse(
      await readFile(join(root, 'prefix.json'), 'utf8')
    )
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
    console.log(
      `${id} ${scenario} ${mode}${reverse ? ' reverse' : ''}${scenario === 'requests' && bumped ? ' (rollback from the backup)' : ''} passed`
    )
  } catch (error) {
    try {
      await invoke(older, 'cleanup')
    } catch (cleanup) {
      console.error(
        `${id} ${scenario} ${mode}: could not close the test agents\n${cleanup}`
      )
    }
    throw error
  } finally {
    try {
      await Promise.all([...leases.values()].map(lease => lease.stop()))
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }
}

const time = performance.now()
const providers = ['antigravity', 'claude', 'codex', 'cursor', 'grok-cli']
const results = await Promise.allSettled(
  providers.map(async provider => {
    const cases = ['requests']
    if (provider !== 'antigravity') cases.push('disposition')
    if (provider === 'claude') cases.push('wake')
    if (provider === 'cursor') cases.push('pending-handoff')
    if (provider === 'grok-cli') cases.push('helper-wake')
    for (const scenario of cases)
      for (const mode of ['detach', 'kill']) await run(provider, mode, scenario)
  })
)
for (const mode of ['detach', 'kill']) {
  for (const provider of ['codex', 'grok-cli']) {
    await run(provider, mode, 'first-turn')
    await run(provider, mode, 'first-turn', true)
  }
}
for (const result of results)
  if (result.status === 'rejected') {
    console.error(result.reason.message)
    process.exitCode = 1
  }
console.log(
  `Cross-build offline checks finished in ${((performance.now() - time) / 1000).toFixed(2)} s.`
)

process.channel?.unref()
