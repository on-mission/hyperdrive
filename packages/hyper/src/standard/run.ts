import assert from 'node:assert/strict'
import { cp } from 'node:fs/promises'
import { delimiter, dirname } from 'node:path'
import { cases } from './cases.js'
import {
  beginConversationStage,
  conversations,
  selection,
  toolEvents,
  turnDiff
} from './conversation.js'
import { open, processes } from './fixture.js'
import { goals } from './goals.js'
import {
  approval,
  approvalNote,
  compactOnRequest,
  continueTurn,
  deleteRunning,
  handoff,
  migrate,
  openHolds,
  queuedBatch,
  queuedCommand,
  recover,
  stopAfterSend
} from './lifecycle.js'
import { providers } from './providers.js'
import { runWithRequestHandling } from './requests.js'
import { steering } from './steering.js'

// This runner can outlive a killed worker only long enough to see its IPC
// pipe close. The worker's Keeper lease handles detached test Keepers.
process.once('disconnect', () => process.exit(1))

const [name, root, idsArg, mcp, side] = process.argv.slice(2)
assert.ok(name && root && idsArg && mcp)
const ids = idsArg.split(',')
const id = ids[0]
assert.ok(id)
// The conversation case switches to the next provider this run selected, or
// to the same provider when the run has only one (its switch part is then
// not run: Hyper refuses a switch to the provider a session is on).
const selected = [
  ...new Set(
    (process.env['HYPER_STANDARD_LIVE'] ?? '')
      .split(',')
      .map(item => item.trim())
      .filter(Boolean)
  )
]
const other = selected[(selected.indexOf(id) + 1) % selected.length] ?? id
if (name === 'conversation' && other !== id) ids.push(other)
// The agent commands (commands/*.mjs) run by relative name in the session
// folder, under this Node: one command line for every OS's shell.
process.env['PATH'] =
  `${dirname(process.execPath)}${delimiter}${process.env['PATH'] ?? ''}`
const commands = process.env['HYPER_STANDARD_COMMANDS']
assert.ok(commands, 'HYPER_STANDARD_COMMANDS names the agent commands folder')
const prepared =
  name === 'conversation'
    ? beginConversationStage('prepare providers')
    : undefined
if (side !== 'cleanup') await cp(commands, root, { recursive: true })
if (side !== 'b' && side !== 'cleanup')
  await Promise.all(
    [...new Set(ids)].map(async id => {
      assert.ok(providers[id], `Unknown standard provider: ${id}`)
      await providers[id].prepare?.(root)
    })
  )
prepared?.()

if (side === 'cleanup') {
  const manager = await open(root, Object.keys(providers), '')
  try {
    for (const session of await manager.listSessions())
      if (session.process !== null) await processes(manager, session.sessionId)
  } finally {
    await manager.close()
  }
} else {
  await runWithRequestHandling(async () => {
    if (name === 'approval' || name === 'approval-kill')
      await approval(root, id, side ?? '')
    else if (name === 'approval-note') await approvalNote(root, id)
    else if (name === 'steer' || name === 'vendor-steer')
      await steering(root, id, name === 'vendor-steer')
    else if (name === 'tools') await toolEvents(root, id)
    else if (name === 'turn-diff') await turnDiff(root, id)
    else if (name === 'open-holds') await openHolds(root, id)
    else if (name === 'delete') await deleteRunning(root, id)
    else if (name === 'queued-batch') await queuedBatch(root, id)
    else if (name === 'queued-command') await queuedCommand(root, id)
    else if (name === 'stop-after-send') await stopAfterSend(root, id)
    else if (name === 'compact') await compactOnRequest(root, id)
    else if (name === 'migrate') await migrate(root, id)
    else if (name === 'continue-turn') await continueTurn(root, id)
    else if (name === 'goal') await goals(root, id)
    else if (name === 'selection') await selection(root, id)
    else if (name === 'conversation') {
      assert.ok(other)
      await conversations(root, id, other)
    } else if (side !== undefined) await handoff(root, ids, side, name)
    else if (Object.hasOwn(cases, name)) await cases[name]?.({ root, id, mcp })
    else await recover(root, id, name)
  })
}

process.channel?.unref()
