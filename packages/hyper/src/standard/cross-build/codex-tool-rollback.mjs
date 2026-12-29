// The old fold takes over before the changed turn has settled. It must refuse
// the newly added name rather than run a different tool or leave a call open.
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const [oldRoot, newRoot] = process.argv.slice(2)
assert.ok(oldRoot && newRoot, 'Usage: node codex-tool-rollback.mjs OLD NEW')
const load = root =>
  import(
    pathToFileURL(join(root, 'packages/hyper/dist/providers/codex/index.js'))
      .href
  )
const [old, current] = await Promise.all([load(oldRoot), load(newRoot)])
const incarnation = 'rollback-test'
const tools = {
  name: 'app',
  hash: 'old',
  tools: [
    {
      name: 'old',
      description: 'old',
      schemaVersion: 1,
      inputSchema: { type: 'object' }
    }
  ]
}
const base = {
  nodeBinary: process.execPath,
  folder: '/tmp',
  socketRoot: '/tmp',
  sessionId: 'test',
  incarnation,
  settings: {},
  tools
}
const agent = current.codex({ clientName: 'Hyper' }).agent
const state = agent.fold.initial({ ...base, mode: 'new' }).state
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
const event = (value, seq = 1) => ({
  kind: 'bytes',
  dir: 'in',
  connection: 'hyper-tools#1',
  opId: null,
  bytes: Buffer.from(`${JSON.stringify(value)}\n`),
  stamp: { seq, wallMs: seq, monoMs: seq, formatVersion: 1 }
})
agent.fold.apply(
  state,
  event({ id: 1, method: 'initialize', params: {} }),
  context
)
const oldBody = {
  thread: 'thread',
  settings: {},
  socket: structuredClone(state.socket)
}
const next = {
  name: 'app',
  hash: 'new',
  tools: [
    {
      name: 'new',
      description: 'new',
      schemaVersion: 1,
      inputSchema: { type: 'object' }
    }
  ]
}
const encoded = agent.driver.encode(
  state,
  { type: 'set-host-tools', tools: next },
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
assert.ok(
  agent.fold.apply(state, note, context).out.some(item => item.type === 'send')
)
const previous = old.codex({ clientName: 'Hyper' }).agent
const replay = previous.fold.initial({
  ...base,
  mode: 'continue',
  body: oldBody
}).state
previous.fold.apply(replay, note, context)
const outputs = previous.fold.apply(
  replay,
  event(
    { id: 2, method: 'tools/call', params: { name: 'new', arguments: {} } },
    3
  ),
  context
).out
assert.ok(!outputs.some(item => item.type === 'request-opened'))
const reply = outputs.find(item => item.type === 'send')
assert.equal(
  JSON.parse(Buffer.from(reply.bytes).toString()).error.message,
  'Unknown tool: new'
)
assert.equal(Object.keys(replay.socket.calls).length, 0)
console.log(
  'Codex changed-list rollback: old fold returns unknown tool, without dispatch or an open call'
)
