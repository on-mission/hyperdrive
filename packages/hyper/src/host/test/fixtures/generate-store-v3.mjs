// Writes the store-v3 fixture: one session saved by Hyper 92ad28d5 (the
// release before store version 5) with a stand-in agent, under Node 24.
//
// Build 92ad28d5's Hyper (`tsc -p packages/hyper/tsconfig.json`, which also
// emits its test helpers) and Keeper, then run:
//   node generate-store-v3.mjs <92ad28d5 packages/hyper/dist> <keeper> <data> <socket root>
// and copy <data>/sessions into store-v3/, leaving out Keeper files.
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const [dist, keeperBinary, dataDirectory, socketRoot] = process.argv.slice(2)
const load = path => import(pathToFileURL(join(dist, path)).href)

// The stand-in agent: each prompt starts a turn and ends it at once, except
// "hold-turn", which keeps its turn running until it is interrupted.
const script = `
  const { createInterface } = require('node:readline');
  const say = frame => process.stdout.write(JSON.stringify(frame) + '\\n');
  say({ type: 'vendor-session', handle: 'conversation-' + process.pid });
  createInterface({ input: process.stdin }).on('line', line => {
    const { id, text } = JSON.parse(line);
    if (text === 'native-resume') return say({ type: 'resume-status', status: 'confirmed' });
    if (text === 'interrupt') { if (globalThis.open) say({ type: 'end', turn: globalThis.open, settled: true }); globalThis.open = undefined; return; }
    say({ type: 'start', turn: id, commandId: id });
    say({ type: 'event', item: id + '-reply', text: 'ok' });
    if (text !== 'hold-turn') say({ type: 'end', turn: id, settled: true });
    else globalThis.open = id;
  });
`

const standIn = async () => {
  const { fakeProvider } = await load('test/fake-provider.js')
  const { stdio, stdioChannel } = await load('test/fake-keeper.js')
  const { publicReplayDisplay } = await load(
    'host/test/public-replay.fixture-provider.js'
  )
  const bundle = fakeProvider()
  bundle.id = 'claude'
  bundle.displayName = 'Stand-in (claude id)'
  bundle.agent.launchSpec = ({ folder }) => ({
    command: process.execPath,
    args: ['-e', script],
    cwd: folder,
    channels: [{ id: stdioChannel, type: 'stdio' }],
    env: {}
  })
  bundle.agent.driver.encode = (_state, command, id) =>
    command.type === 'prompt' || command.type === 'interrupt'
      ? [
          {
            connection: stdio,
            bytes: Buffer.from(
              `${JSON.stringify({ id, text: command.type === 'prompt' ? command.text : 'interrupt' })}\n`
            )
          }
        ]
      : []
  const initial = bundle.agent.fold.initial
  bundle.agent.fold.initial = input => {
    const first = initial(input)
    if (input.mode !== 'resume') return first
    const bytes = Buffer.from(`${JSON.stringify({ text: 'native-resume' })}\n`)
    return {
      ...first,
      out: [
        ...first.out,
        { type: 'send', actionId: 'native-resume', connection: stdio, bytes }
      ]
    }
  }
  const provider = publicReplayDisplay(bundle, false)
  // A host-tools change relaunches the agent, which starts an incarnation store.
  provider.support = { ...provider.support, hostTools: 'changeable' }
  return provider
}

const entries = async (manager, sessionId) => {
  const list = []
  await manager.read({ sessionId, raw: true }, entry => {
    list.push(entry)
  })
  return list
}
const waitFor = async (manager, sessionId, done, what) => {
  const end = Date.now() + 20_000
  for (;;) {
    if (done(await entries(manager, sessionId))) return
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`)
    await new Promise(resolve => setTimeout(resolve, 30))
  }
}
const count = type => list => list.filter(entry => entry.type === type).length
const resolved = id => list =>
  list.some(
    entry => entry.type === 'message.resolved' && entry.messageId === id
  )

const { createSessionManagerForKeeper } = await load('manager/index.js')
const { z } = createRequire(join(dist, 'index.js'))('zod')
const hostTools = {
  name: 'acme_tools',
  helpers: 'allow',
  tools: ['alpha', 'bravo'].map(name => ({
    name,
    description: `the ${name} tool`,
    input: z.object({})
  })),
  call: async request => ({ text: request.tool })
}
const manager = await createSessionManagerForKeeper({
  nodeBinary: process.execPath,
  dataDirectory,
  socketRoot,
  keeperBinary,
  providers: [await standIn()],
  hostTools,
  report: message => console.log('report:', message)
})
const sessionId = 'fixture-session'
const session = { sessionId }
const notice = (commandId, text, preface) =>
  manager.send({
    ...session,
    commandId,
    text,
    from: { kind: 'system' },
    ...(preface ? { preface } : {})
  })
try {
  await manager.startSession({
    sessionId,
    provider: 'claude',
    model: 'stand-in',
    folder: dataDirectory,
    commandId: 'start',
    hostTools: ['alpha'],
    text: 'hello'
  })
  await waitFor(
    manager,
    sessionId,
    l => count('turn.completed')(l) >= 1,
    'start'
  )
  await notice('news-plain', '<event kind="agent-idle">idle</event>')
  await waitFor(manager, sessionId, resolved('news-plain'), 'news-plain')
  await notice(
    'news-preface',
    'Reply only with OK.',
    'Context from the consumer.'
  )
  await waitFor(manager, sessionId, resolved('news-preface'), 'news-preface')
  await manager.send({
    ...session,
    commandId: 'agent-msg',
    text: 'from an agent',
    from: { kind: 'agent', id: 'agent-1', name: 'Helper' }
  })
  await waitFor(manager, sessionId, resolved('agent-msg'), 'agent-msg')
  await manager.send({ ...session, commandId: 'act-now', text: 'act now' })
  await waitFor(
    manager,
    sessionId,
    l => count('turn.completed')(l) >= 5,
    'act-now'
  )
  await manager.setHostTools({
    ...session,
    commandId: 'tools-1',
    hostTools: ['bravo']
  })
  await manager.send({
    ...session,
    commandId: 'after-relaunch',
    text: 'after relaunch'
  })
  await waitFor(
    manager,
    sessionId,
    l => count('turn.completed')(l) >= 6,
    'relaunch'
  )
  // A notice waiting behind a Stop.
  await manager.send({ ...session, commandId: 'hold', text: 'hold-turn' })
  await waitFor(manager, sessionId, l => count('turn.started')(l) >= 7, 'hold')
  await notice('news-held', '<event kind="agent-idle">held</event>')
  console.log('stop', await manager.stop({ ...session, commandId: 'stop-1' }))
  await new Promise(resolve => setTimeout(resolve, 1500))
  const log = await entries(manager, sessionId)
  const types = {}
  for (const entry of log) types[entry.type] = (types[entry.type] ?? 0) + 1
  console.log('types', JSON.stringify(types))
} finally {
  await manager.stopEverything().catch(error => console.log(error.message))
  await manager.close()
}
