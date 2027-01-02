import { strict as assert } from 'node:assert'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

// Install the published package in a disposable folder and pass its directory.
const oldPackage = process.argv[2]
assert(oldPackage, 'Pass the scratch node_modules/@on-mission/hyperdrive path.')
const metadata = JSON.parse(
  readFileSync(join(oldPackage, 'package.json'), 'utf8')
)
assert.equal(metadata.name, '@on-mission/hyperdrive')
assert.equal(metadata.version, '0.2.3')
const loadOld = path => import(pathToFileURL(join(oldPackage, 'dist', path)))
const { createSessionFiles } = await loadOld('host/files/session-files.js')
const { DurableSessionStore } = await loadOld('host/session-store.js')
const { createKeeperHost } = await loadOld('host/host.js')
const { sweepDeletedSessions } = await loadOld('host/deleted-sessions.js')
const { migrateStores, storesToMigrate } = await loadOld(
  'host/store-migrations/stores.js'
)
const { DurableSessionStore: current } = await import(
  '../dist/host/session-store.js'
)
const root = mkdtempSync(join(tmpdir(), 'fork-downgrade-'))
const paths = {
  parent: join(root, 'sessions', 'parent'),
  child: join(root, 'sessions', 'child'),
  backing: join(root, 'sessions', 'parent', 'incarnations', 'retired'),
  retained: join(root, 'retained-history', 'physical'),
  swept: join(root, 'sessions', '.deleted.control.test'),
  ordinary: join(root, 'sessions', 'ordinary')
}
const host = createKeeperHost({
  directory: root,
  socketRoot: join(root, 's'),
  keeperBinary: join(root, 'no-launch'),
  nodeBinary: process.execPath,
  providers: []
})
try {
  for (const [sessionId, directory] of Object.entries(paths)) {
    mkdirSync(directory, { recursive: true })
    const store = current.create(directory, {
      sessionId,
      providerId: 'fake',
      bodyVersion: 1,
      incarnation: sessionId,
      settings: {},
      declaredTools: { tools: [], hash: 'empty' }
    })
    const fenced = sessionId !== 'ordinary' && sessionId !== 'swept'
    if (fenced) store.fenceRetainedHistory()
    if (sessionId === 'child') {
      store.stageCreation(
        { sessionId, operationId: 'fork' },
        [],
        undefined,
        undefined,
        { operation: 'fork', child: sessionId, ranges: [], manifest: [] }
      )
    }
    store.close()
    if (!fenced) continue
    assert.throws(() => DurableSessionStore.open(directory), /store version 16/)
    assert.throws(
      () => DurableSessionStore.open(directory, { migrate: true }),
      /store version 16/
    )
  }
  const regular = DurableSessionStore.open(paths.ordinary)
  regular.close()
  assert.equal(storesToMigrate(root).length, 0)
  assert.deepEqual(
    await migrateStores(root, undefined, new AbortController().signal),
    {
      failed: [],
      pendingRepairs: []
    }
  )
  const before = readFileSync(join(paths.parent, 'session.sqlite'))
  await assert.rejects(
    createSessionFiles({ sessionsRoot: join(root, 'sessions') }).prepareHistory(
      'parent'
    ),
    /store version 16/
  )
  const repairRefused = true
  await host.attach({ lockTimeoutMs: 1000 })
  const deletion = await host.deleteSession({ sessionId: 'parent' })
  assert.match(JSON.stringify(deletion), /store version 16/)
  assert.deepEqual(readFileSync(join(paths.parent, 'session.sqlite')), before)
  await sweepDeletedSessions(root, (_, error) => {
    throw error
  })
  assert(!existsSync(paths.swept))
  for (const directory of [
    paths.parent,
    paths.child,
    paths.backing,
    paths.retained
  ])
    assert(existsSync(join(directory, 'session.sqlite')))
  console.log(
    JSON.stringify({
      directOpenRefused: 4,
      migrateOpenRefused: 4,
      migrationSweepSkipped: true,
      repairRefused,
      deleteRefused: true,
      sourceBytesUnchanged: true,
      oldSweepControlRemoved: true,
      retainedOutsideSweepPresent: true,
      ordinaryOpen: true
    })
  )
} finally {
  await host.release().catch(() => {})
  rmSync(root, { recursive: true, force: true })
}
