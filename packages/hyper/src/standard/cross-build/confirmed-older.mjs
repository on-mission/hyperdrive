import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const [newBuild, oldBuild] = process.argv.slice(2)
assert.ok(newBuild && oldBuild, 'Usage: node confirmed-older.mjs NEW OLD')
const root = await mkdtemp('/tmp/hyper-confirmed-older-')
const newer = await import(join(newBuild, 'packages/hyper/dist/index.js'))
const older = await import(join(oldBuild, 'packages/hyper/dist/index.js'))
const agent = `
const rl=require('node:readline').createInterface({input:process.stdin});const say=x=>process.stdout.write(JSON.stringify(x)+'\\n');
rl.on('line',line=>{const x=JSON.parse(line);const rpc=result=>say({id:x.id,result});if(x.method==='initialize')return rpc({});if(x.method==='account/rateLimits/read')return rpc({rateLimits:null});if(x.method==='thread/start'||x.method==='thread/resume')return rpc({thread:{id:'thread'}});if(x.method==='turn/start'){rpc({turn:{id:'turn',status:'inProgress'}});say({method:'turn/started',params:{threadId:'thread',turn:{id:'turn'}}});say({method:'turn/completed',params:{threadId:'thread',turn:{id:'turn',status:'completed'}}})}});`
const options = lib => {
  const provider = lib.codex({ clientName: 'fixture', dataDirectory: root })
  return {
    dataDirectory: root,
    keeperBinary:
      process.env.HYPER_KEEPER_TEST_BINARY ??
      fileURLToPath(
        new URL(
          '../../../../../keeper/target/debug/hyper-keeper',
          import.meta.url
        )
      ),
    providers: [
      {
        ...provider,
        models: {
          ...provider.models,
          catalogue: async () => ({
            provider: 'codex',
            plan: null,
            fetchedAt: 1,
            models: [
              {
                id: 'fixture',
                maker: 'Fixture',
                family: null,
                version: null,
                displayName: 'Fixture',
                recommended: true,
                contextWindow: null,
                options: []
              }
            ]
          })
        },
        agent: {
          ...provider.agent,
          launchSpec: () => ({
            command: process.execPath,
            args: ['-e', agent],
            cwd: root,
            env: {},
            channels: [{ type: 'stdio', id: 'stdio' }]
          })
        }
      }
    ]
  }
}
const session = { sessionId: 'compat' }
let manager = await newer.createSessionManager(options(newer))
let failed = true
try {
  await manager.startSession({
    ...session,
    provider: 'codex',
    model: 'fixture',
    folder: root,
    text: '',
    prompt: ''
  })
  const done = Promise.withResolvers()
  const stop = await manager.subscribe({ ...session, after: null }, entry => {
    if (entry.type === 'turn.completed') done.resolve()
  })
  await manager.send({
    queue: false,
    ...session,
    commandId: 'prompt',
    text: 'fixture',
    prompt: 'fixture'
  })
  await done.promise
  stop()
  const before = []
  await manager.read(session, entry => before.push(entry))
  assert.equal(
    before.filter(entry => entry.type === 'turn.confirmed').length,
    1
  )
  const keep = before
    .filter(entry =>
      ['message.user', 'turn.started', 'turn.completed'].includes(entry.type)
    )
    .map(entry => entry.id)
  assert.ok(keep.length >= 3)
  await manager.detach()
  manager = await older.createSessionManager(options(older))
  const after = []
  await manager.read({ ...session, raw: true }, entry => after.push(entry))
  for (const id of keep)
    assert.ok(
      after.some(entry => entry.id === id),
      `older reader lost ${id}`
    )
  assert.ok(
    after.some(
      entry => entry.type === 'raw' && entry.frame?.type === 'turn.confirmed'
    ),
    'older reader did not preserve the new entry as raw'
  )
  console.log(
    'older reader preserved turn.confirmed as raw and kept the conversation'
  )
  failed = false
} finally {
  await manager.close()
  if (!failed) await rm(root, { recursive: true, force: true })
  else console.error(`Evidence kept in ${root}`)
}
