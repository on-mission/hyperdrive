// The old fold takes over after the list changed, before the turn settled.
// It keeps the previous tool and refuses the new name.
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const [oldRoot, newRoot] = process.argv.slice(2)
assert.ok(oldRoot && newRoot, 'Usage: node grok-tool-rollback.mjs OLD NEW')
const load = root =>
  import(
    pathToFileURL(join(root, 'packages/hyper/dist/providers/grok-cli/index.js'))
      .href
  )
const [old, current] = await Promise.all([load(oldRoot), load(newRoot)])
const incarnation = 'rollback-test'
const tool = name => ({
  name,
  description: name,
  schemaVersion: 1,
  inputSchema: { type: 'object' }
})
const previousTools = { name: 'app', hash: 'old', tools: [tool('old')] }
const nextTools = { name: 'app', hash: 'new', tools: [tool('new')] }
const base = {
  nodeBinary: process.execPath,
  folder: '/tmp',
  socketRoot: '/tmp',
  sessionId: 'test',
  incarnation,
  settings: {},
  tools: previousTools
}
const agent = current.grok({ clientName: 'rollback' }).agent
const state = agent.fold.initial({ ...base, mode: 'new' }).state
state.sessionId = 'vendor'
const before = structuredClone(state.socket)
const context = {
  incarnation,
  startByte: 0,
  anchorAt: byteOffset => ({
    incarnation,
    connection: 'hyper-tools#1',
    dir: 'in',
    seq: 1,
    byteOffset
  })
}
const encoded = agent.driver.encode(
  state,
  { type: 'set-host-tools', tools: nextTools },
  'change'
)
assert.ok(Array.isArray(encoded) && 'note' in encoded[0])
const note = {
  kind: 'note',
  stamp: { seq: 2, wallMs: 2, monoMs: 2, formatVersion: 1 },
  opId: 'change',
  bytes: Buffer.from(
    JSON.stringify({
      type: 'command-note',
      commandId: 'change',
      note: encoded[0].note
    })
  )
}
const changed = agent.fold.apply(state, note, context)
assert.ok(changed.out.some(item => item.type === 'send'))
assert.equal(state.tools.hash, 'new')
const previous = old.grok({ clientName: 'rollback' }).agent
const replay = previous.fold.initial({
  ...base,
  mode: 'continue',
  tools: previousTools,
  body: { sessionId: 'vendor', endedTurnId: null, socket: before }
}).state
previous.fold.apply(replay, note, context)
assert.equal(replay.tools.hash, 'old')
const event = (name, seq) => ({
  kind: 'bytes',
  dir: 'in',
  connection: 'hyper-tools#1',
  opId: null,
  bytes: Buffer.from(
    `${JSON.stringify({
      jsonrpc: '2.0',
      id: seq,
      method: 'tools/call',
      params: { name, arguments: {} }
    })}\n`
  ),
  stamp: { seq, wallMs: seq, monoMs: seq, formatVersion: 1 }
})
const denied = previous.fold.apply(replay, event('new', 3), context).out
assert.ok(!denied.some(item => item.type === 'request-opened'))
const reply = denied.find(item => item.type === 'send')
assert.equal(
  JSON.parse(Buffer.from(reply.bytes).toString()).error.message,
  'Unknown tool: new'
)
assert.ok(
  previous.fold
    .apply(replay, event('old', 4), context)
    .out.some(item => item.type === 'request-opened')
)
console.log(
  'Grok changed-list rollback: old fold keeps the previous tool and refuses the new name'
)
