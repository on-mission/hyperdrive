import assert from 'node:assert/strict'
import type { SessionManager, SharedEntry } from '../index.js'
import {
  noTools,
  open,
  processes,
  startSelection,
  until,
  word
} from './fixture.js'
import { providers } from './providers.js'

const background: Readonly<Record<string, string>> = {
  antigravity:
    'Run `node wait.mjs 6 READY` as a daemon background command (IsDaemon true, WaitMsBeforeAsync 0). Say WAIT and end your turn at once. When that command finishes, run `node wait.mjs 5 DONE` in the foreground before replying.',
  claude:
    'Start Bash with run_in_background true and run `node wait.mjs 6 READY`. Say WAIT immediately. When the background task finishes, run `node wait.mjs 20 DONE` in the foreground before replying.',
  'grok-cli':
    'Start one background sub-agent with run_in_background true. Ask it to run `node wait.mjs 6 READY`. Say WAIT immediately. When the helper finishes, run `node wait.mjs 20 DONE` in the foreground before replying.'
}

// The case's own outcome when it can't run here: not supported when the
// provider declares no autonomous turns, otherwise not run, with why.
const noteUnavailable = (
  outcome: 'not-supported' | 'not-run',
  reason: string
) => process.send?.({ type: 'outcome', outcome, reason })

const steerTurn = async (
  manager: SessionManager,
  sessionId: string,
  turnId: string,
  turnCount: number
) => {
  const answer = `STEER${word().slice(0, 8).toUpperCase()}`
  const input = {
    sessionId,
    commandId: 'steer',
    prompt: noTools(`Reply with only ${answer}.`),
    queue: false
  }
  const outcome = await manager.send(input)
  await until(manager, sessionId, rows =>
    rows.some(row => row.type === 'turn.completed' && row.turnId === turnId)
  )
  // A steer that reaches the harness after its last model request runs as
  // a turn of its own once this one ends. Wait for its message, and for that
  // turn too, so a miss fails as a miss and not as a missing message.
  const { entries, settled } = await untilWithin(
    manager,
    sessionId,
    rows => {
      const message = rows.find(
        row => row.type === 'message.user' && row.messageId === input.commandId
      )
      const ended = (id: string | null | undefined) =>
        rows.some(row => row.type === 'turn.completed' && row.turnId === id)
      return message !== undefined && ended(turnId) && ended(message.turnId)
    },
    60_000
  )
  const messages = entries.filter(
    row => row.type === 'message.user' && row.messageId === input.commandId
  )
  const starts = entries.filter(row => row.type === 'turn.started')
  const ends = entries.filter(row => row.type === 'turn.completed')
  const reply = entries.flatMap(row =>
    row.type === 'text.completed' && row.turnId === turnId ? [row.text] : []
  )
  const texts = entries.flatMap(row =>
    row.type === 'text.completed'
      ? [{ turnId: row.turnId, text: row.text }]
      : []
  )
  const evidence = JSON.stringify(
    { outcome, starts, ends, messages, reply, texts },
    null,
    2
  )
  assert.equal(outcome, 'steered', evidence)
  assert.ok(
    settled,
    `No message.user for the steer within 60 s after the turn ended: ${evidence}`
  )
  const missed = messages[0]?.turnId
  if (missed !== turnId)
    assert.fail(
      `The steer missed the running turn and ran as its own turn ${String(missed)}: ${evidence}`
    )
  assert.equal(messages.length, 1, evidence)
  assert.equal(
    messages[0]?.type === 'message.user' && messages[0].steer,
    true,
    evidence
  )
  assert.equal(messages[0]?.turnId, turnId, evidence)
  assert.equal(starts.length, turnCount, evidence)
  assert.equal(
    ends.find(row => row.turnId === turnId)?.outcome,
    'completed',
    evidence
  )
  assert.ok(
    reply.some(text => text.includes(answer)),
    evidence
  )
}

// Like until(), but gives up after `ms` and says whether the predicate held.
const untilWithin = async (
  manager: SessionManager,
  sessionId: string,
  predicate: (entries: readonly SharedEntry[]) => boolean,
  ms: number
) => {
  const entries: SharedEntry[] = []
  const done = Promise.withResolvers<boolean>()
  const unsubscribe = await manager.subscribe(
    { sessionId, after: null },
    entry => {
      entries.push(entry)
      if (predicate(entries)) done.resolve(true)
    }
  )
  const timer = setTimeout(() => done.resolve(false), ms)
  try {
    const settled = await done.promise
    return { entries: entries.slice(), settled }
  } finally {
    clearTimeout(timer)
    unsubscribe()
  }
}

const vendorTurn = (entries: readonly SharedEntry[]) =>
  entries.find(
    row => row.type === 'turn.started' && row.startedBy?.kind === 'vendor'
  )

// Claude's background Bash task is not a helper. Keep watching its raw
// completion and any wake generation instead of treating the main turn end as
// evidence that the background work did not happen.
const waitClaudeWake = async (manager: SessionManager, sessionId: string) => {
  const rows: SharedEntry[] = []
  const done = Promise.withResolvers<SharedEntry[]>()
  let notified = false
  const unsubscribe = await manager.subscribe(
    { sessionId, raw: true, after: null },
    entry => {
      rows.push(entry)
      if (vendorTurn(rows) !== undefined) return done.resolve(rows.slice())
      if (
        entry.type !== 'raw' ||
        !entry.frame ||
        typeof entry.frame !== 'object' ||
        Array.isArray(entry.frame)
      )
        return
      const frame = entry.frame
      const message = frame['message']
      if (
        frame['kind'] !== 'message' ||
        !message ||
        typeof message !== 'object' ||
        Array.isArray(message)
      )
        return
      if (
        message['type'] === 'system' &&
        message['subtype'] === 'task_notification'
      )
        notified = true
      if (notified && message['type'] === 'result') done.resolve(rows.slice())
    }
  )
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      done.promise,
      new Promise<SharedEntry[]>((_, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new Error(
                `Timed out awaiting Claude background wake: ${JSON.stringify(rows)}`
              )
            ),
          30000
        )
      })
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    unsubscribe()
  }
}

const claudeWakeEvidence = (rows: readonly SharedEntry[]) =>
  rows.flatMap(entry => {
    if (
      entry.type !== 'raw' ||
      !entry.frame ||
      typeof entry.frame !== 'object' ||
      Array.isArray(entry.frame)
    )
      return []
    const message = entry.frame['message']
    if (
      entry.frame['kind'] !== 'message' ||
      !message ||
      typeof message !== 'object' ||
      Array.isArray(message)
    )
      return []
    const event = message['event']
    return [
      {
        type: message['type'],
        subtype: message['subtype'],
        state: message['state'],
        stamps: message['user_message_uuids'],
        event:
          event && typeof event === 'object' && !Array.isArray(event)
            ? event['type']
            : undefined
      }
    ]
  })

export const steering = async (root: string, id: string, vendor: boolean) => {
  const backgroundPrompt = background[id]
  if (vendor && backgroundPrompt === undefined) {
    const provider = providers[id]?.create(root)
    try {
      if (provider?.support.vendorTurns)
        noteUnavailable('not-run', 'no autonomous-turn trigger in the fixture')
      else
        noteUnavailable(
          'not-supported',
          'provider declares no autonomous turns'
        )
    } finally {
      await provider?.close?.()
    }
    return
  }
  const manager = await open(root, [id], '')
  try {
    const { sessionId } = await manager.startSession({
      provider: id,
      folder: root,
      // Full: the steer lands while a shell command runs, unapproved.
      ...(await startSelection(manager, id)),
      commandId: 'main',
      prompt:
        backgroundPrompt !== undefined && vendor
          ? backgroundPrompt
          : 'Run exactly one foreground shell command `node wait.mjs 20 READY`. Then reply with only OLD unless a newer user message gives you a different word.'
    })
    await processes(manager, sessionId)
    if (vendor) {
      const rows =
        id === 'claude'
          ? await waitClaudeWake(manager, sessionId)
          : await until(
              manager,
              sessionId,
              entries =>
                vendorTurn(entries) !== undefined ||
                // With no helpers, the wake is the only sign: wait for it.
                (providers[id]?.noHelpers !== true &&
                  entries.some(row => row.type === 'turn.completed') &&
                  (entries.some(row => row.type === 'helper.completed') ||
                    !entries.some(row => row.type === 'helper.started')))
            )
      const began = vendorTurn(rows)
      if (began?.turnId == null) {
        noteUnavailable(
          'not-run',
          id === 'claude'
            ? `Claude background wake produced no projected autonomous turn: ${JSON.stringify(claudeWakeEvidence(rows))}`
            : rows.some(row => row.type === 'helper.completed')
              ? 'background work completed without a projected autonomous turn'
              : 'the initiating turn completed without a background helper'
        )
        return
      }
      assert.equal(
        (await manager.getSession({ sessionId })).activeTurnId,
        began.turnId,
        'The autonomous turn must still be running'
      )
      await steerTurn(manager, sessionId, began.turnId, 2)
    } else {
      const rows = await until(
        manager,
        sessionId,
        entries =>
          entries.some(
            row =>
              row.type === 'tool.started' && row.input.includes('wait.mjs 20')
          ) || entries.some(row => row.type === 'turn.completed')
      )
      const tool = rows.find(
        row => row.type === 'tool.started' && row.input.includes('wait.mjs 20')
      )
      assert.ok(
        tool?.turnId,
        `The shell tool never opened: ${JSON.stringify(rows)}`
      )
      const view = await manager.getSession({ sessionId })
      assert.equal(
        view.activeTurnId,
        tool.turnId,
        'The shell turn must still be running'
      )
      await steerTurn(manager, sessionId, tool.turnId, 1)
    }
  } finally {
    await manager.close()
  }
}
