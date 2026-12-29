import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const args = process.argv.slice(2)
if (args[0] !== '--case') {
  const [oldBuild, newBuild] = args
  assert.ok(oldBuild && newBuild, 'Usage: node compare-order.mjs OLD NEW')
  const exec = promisify(execFile)
  for (const mode of ['order', 'two', 'stop', 'detach', 'delete', 'tools']) {
    const read = async build => {
      const { stdout } = await exec(
        process.execPath,
        [new URL(import.meta.url).pathname, '--case', build, mode],
        { maxBuffer: 1024 * 1024 }
      )
      return JSON.parse(stdout.trim().split('\n').at(-1))
    }
    const old = await read(oldBuild),
      current = await read(newBuild)
    assert.deepEqual(
      current.before,
      old.before,
      `${mode}: writes before release`
    )
    assert.deepEqual(current.after, old.after, `${mode}: complete write order`)
    if (mode === 'two') assert.equal(current.second.value, old.second.value)
    if (mode === 'stop') assert.equal(current.stop.value, old.stop.value)
    if (mode === 'delete' || mode === 'tools')
      assert.deepEqual(current.action, old.action)
    console.log(`${mode}: identical write order`)
  }
  process.exit(0)
}
const [, build, mode] = args,
  root = await mkdtemp('/tmp/hyper-order-')
const { createSessionManager } = await import(
  join(build, 'packages/hyper/dist/index.js')
)
const { codex } = await import(
  join(build, 'packages/hyper/dist/providers/codex/index.js')
)
const { catalogueSchema } = await import(
  join(build, 'packages/hyper/dist/providers/catalogue.js')
)
const agent = `const fs=require('node:fs'),rl=require('node:readline').createInterface({input:process.stdin});const say=x=>process.stdout.write(JSON.stringify(x)+'\\n');const until=(file,act)=>{const t=setInterval(()=>{if(fs.existsSync(file)){clearInterval(t);act()}},5)};rl.on('line',l=>{const x=JSON.parse(l);if(['turn/start','turn/steer','turn/interrupt'].includes(x.method))fs.appendFileSync('writes',JSON.stringify({method:x.method,id:x.id})+'\\n');const reply=r=>say({id:x.id,result:r});if(x.method==='initialize')return reply({});if(x.method==='account/rateLimits/read')return reply({rateLimits:null});if(x.method==='config/read')return reply({config:{}});if(x.method==='experimentalFeature/list')return reply({data:[],nextCursor:null});if(x.method==='thread/start'||x.method==='thread/resume')return reply({thread:{id:'thread'}});if(x.method==='turn/start'){const id=String(x.id),turn='turn-'+id;const start=()=>{reply({turn:{id:turn,status:'inProgress'}});say({method:'turn/started',params:{threadId:'thread',turn:{id:turn,status:'inProgress'}}});if(id.includes('warm')||id.includes('agent'))say({method:'turn/completed',params:{threadId:'thread',turn:{id:turn,status:'completed'}}});else if(id.includes('act-now'))until('finish-act-now',()=>say({method:'turn/completed',params:{threadId:'thread',turn:{id:turn,status:'completed'}}}))};if(id.includes('act-now')){fs.writeFileSync('act-now-written','');until('start-act-now',start)}else start();return}if(x.method==='turn/steer')return reply({});if(x.method==='turn/interrupt'){reply({});const turn=x.params.turnId;say({method:'turn/completed',params:{threadId:'thread',turn:{id:turn,status:'interrupted'}}});return}});`
const base = codex({ clientName: 'fixture', dataDirectory: root })
const provider = {
  ...base,
  agent: {
    ...base.agent,
    launchSpec: () => ({
      command: process.execPath,
      args: ['-e', agent],
      cwd: root,
      env: {},
      channels: [{ id: 'stdio', type: 'stdio' }]
    })
  },
  models: {
    ...base.models,
    catalogue: async () =>
      catalogueSchema.parse({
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
  }
}
const { z } = await import('zod')
const options = {
  ...(mode === 'tools'
    ? {
        hostTools: {
          name: 'fixture',
          tools: [
            { name: 'example', description: 'example', input: z.object({}) }
          ],
          call: async () => ({ text: 'ok' })
        }
      }
    : {}),
  dataDirectory: join(root, 'data'),
  socketRoot: join(root, 'socket'),
  keeperBinary:
    process.env.HYPER_KEEPER_TEST_BINARY ??
    fileURLToPath(
      new URL(
        '../../../../../keeper/target/debug/hyper-keeper',
        import.meta.url
      )
    ),
  providers: [provider]
}
let m = await createSessionManager(options)
const session = { sessionId: 'session' },
  events = []
let unwatch
const awaitUntil = async fn => {
  const end = Date.now() + 15000
  while (Date.now() < end) {
    const v = await fn()
    if (v) return v
    await delay(10)
  }
  throw Error('gate deadline')
}
const file = async name =>
  stat(join(root, name)).then(
    () => true,
    () => false
  )
const safe = p =>
  p.then(
    value => ({ value }),
    e => ({ error: e.kind ?? e.message })
  )
const writes = async () => {
  const s = await readFile(join(root, 'writes'), 'utf8').catch(() => '')
  return s.trim().split('\n').filter(Boolean).map(JSON.parse)
}
try {
  await m.startSession({
    ...session,
    provider: 'codex',
    model: 'fixture',
    folder: root,
    text: '',
    prompt: ''
  })
  unwatch = await m.subscribe({ ...session, after: null }, e => events.push(e))
  await m.send({
    queue: false,
    ...session,
    commandId: 'warm',
    text: 'warm',
    prompt: 'warm'
  })
  await awaitUntil(() => events.some(e => e.type === 'turn.completed'))
  await m.send({
    queue: false,
    ...session,
    commandId: 'working',
    text: 'working',
    prompt: 'working'
  })
  await awaitUntil(() =>
    events.some(
      e => e.type === 'turn.started' && e.turnId === 'turn-command/working/0'
    )
  )
  await m.stop({ ...session, commandId: 'pre-stop' })
  await m.send({
    ...session,
    commandId: 'agent',
    text: 'agent',
    prompt: 'agent',
    queue: true
  })
  const first = safe(
    m.send({
      queue: false,
      ...session,
      commandId: 'act-now',
      text: 'act-now',
      prompt: 'act-now'
    })
  )
  await awaitUntil(() => file('act-now-written'))
  let second, stop
  if (mode === 'two')
    second = safe(
      m.send({
        queue: false,
        ...session,
        commandId: 'act-now-two',
        text: 'second',
        prompt: 'second'
      })
    )
  if (mode === 'stop')
    stop = safe(m.stop({ ...session, commandId: 'stop-act-now' }))
  if (mode === 'detach') {
    unwatch()
    await m.detach()
    m = await createSessionManager(options)
    unwatch = await m.subscribe({ ...session, after: null }, e =>
      events.push(e)
    )
  }
  const before = await writes()
  await writeFile(join(root, 'start-act-now'), '')
  if (mode === 'delete' || mode === 'tools') {
    await first
    const action = await safe(
      mode === 'delete'
        ? m.deleteSession(session)
        : m.setHostTools({ ...session, hostTools: ['example'] })
    )
    console.log(JSON.stringify({ mode, before, after: await writes(), action }))
  } else {
    if (mode === 'two')
      await awaitUntil(async () =>
        (await writes()).some(w => w.method === 'turn/steer')
      )
    if (mode === 'stop') await stop
    await writeFile(join(root, 'finish-act-now'), '')
    if (mode === 'detach')
      await awaitUntil(() =>
        events.some(
          e =>
            e.type === 'turn.completed' && e.turnId === 'turn-command/act-now/0'
        )
      )
    if (mode === 'detach' || mode === 'stop')
      await m.releaseQueue({ ...session, commandId: 'release' })
    await awaitUntil(() =>
      events.some(e => e.type === 'message.resolved' && e.messageId === 'agent')
    )
    await delay(50)
    console.log(
      JSON.stringify({
        mode,
        before,
        after: await writes(),
        first: await first,
        ...(second ? { second: await second } : {}),
        ...(stop ? { stop: await stop } : {})
      })
    )
  }
} catch (e) {
  console.error(JSON.stringify({ mode, error: e.message, root }))
  process.exitCode = 1
} finally {
  unwatch?.()
  await m.close()
  if (!process.exitCode) await rm(root, { recursive: true, force: true })
}
