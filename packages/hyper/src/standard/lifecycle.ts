import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import {
  HyperFailure,
  type SessionManager,
  type SharedEntry
} from '../index.js'
import {
  assertHistory,
  catalogueFor,
  cautiousPermission,
  count,
  lowestSelection,
  noTools,
  open,
  permissionFor,
  processes,
  promptTurn,
  word as randomWord,
  reportTree,
  startSelection,
  turns,
  until
} from './fixture.js'
import { alive, descendsFrom, gone, kill, parentOf, recordOf } from './os.js'
import { providers } from './providers.js'

/**
 * Approvals the harness waits on. A question it doesn't wait on (Grok's
 * folder trust, `blocking: false`) is not the approval these cases test.
 */
const isAsk = (
  row: SharedEntry
): row is Extract<SharedEntry, { type: 'approval.requested' }> =>
  row.type === 'approval.requested' && row.blocking !== false

const asks = (rows: readonly SharedEntry[]): number =>
  rows.filter(
    row => row.type === 'approval.requested' && row.blocking !== false
  ).length

const remember = (word: string) =>
  noTools(`Remember ${word}. Reply with only OK.`)
const recall = noTools(
  'Which word did I ask you to remember? Reply with only that word.'
)
// wait.mjs is copied into the session folder; `node` is first on the agent's PATH.
const workloadCommand = (word: string, seconds: number) =>
  `node wait.mjs ${seconds} DONE-${word}`
const workload = (word: string, seconds = 20) =>
  `Run exactly one foreground shell command: ${workloadCommand(word, seconds)}. Wait in that tool call for the command to finish, then reply with only FINISHED.`

const isWorkloadCall =
  (command: string) =>
  (
    entry: SharedEntry
  ): entry is Extract<SharedEntry, { type: 'tool.started' }> =>
    entry.type === 'tool.started' &&
    entry.kind === 'command' &&
    entry.input.includes(command)

// Full: these cases run shell commands (`node wait.mjs`, `node say.mjs`) in
// the case folder with no one to approve them, and approving mid-run would
// change the timing they check.
const start = async (
  manager: SessionManager,
  root: string,
  id: string,
  sessionId = 'session'
) => {
  const session = await manager.startSession({
    sessionId,
    provider: id,
    folder: root,
    ...(await startSelection(manager, id)),
    prompt: ''
  })
  await processes(manager, sessionId)
  return session
}

const send = (
  manager: SessionManager,
  sessionId: string,
  commandId: string,
  text: string
) => manager.send({ queue: false, sessionId, commandId, prompt: text })

const working = (manager: SessionManager, sessionId: string, seconds = 20) =>
  until(manager, sessionId, entries =>
    entries.some(
      entry =>
        entry.type === 'tool.started' &&
        entry.input.includes(`wait.mjs ${seconds}`)
    )
  )

const queue = (manager: SessionManager, sessionId: string) =>
  manager.send({
    sessionId,
    commandId: 'queued',
    prompt: noTools('Reply with only QUEUED.'),
    queue: true
  })

const release = async (manager: SessionManager, sessionId: string) => {
  const input = { sessionId, commandId: 'release' }
  assert.equal(await manager.releaseQueue(input), 'released')
  assert.equal(await manager.releaseQueue(input), 'released')
}

const assertRecall = async (
  manager: SessionManager,
  sessionId: string,
  total: number,
  word: string
) => {
  const last = await promptTurn(manager, sessionId, 'recall', recall)
  assert.equal(count(last, 'turn.completed'), total)
  assert.match(
    last.findLast(entry => entry.type === 'text.completed')?.text ?? '',
    new RegExp(`^${word}[.!]?$`, 'i')
  )
  return last
}

const stopCommand = async (
  manager: SessionManager,
  sessionId: string,
  root: string
) => {
  const marker = `stop-${randomWord().slice(0, 12)}`
  const startedPath = join(root, marker)
  const survivedPath = join(root, 'SURVIVED')
  const duration = 20
  const command = `node hold.mjs ${marker} ${duration}`
  await send(
    manager,
    sessionId,
    'shell',
    `Run this exact shell command in the foreground, in the current folder: \`${command}\`. Wait for it in the same tool call, then reply with only FINISHED.`
  )
  const isShell = (entry: Awaited<ReturnType<typeof until>>[number]) =>
    entry.type === 'tool.started' &&
    entry.kind === 'command' &&
    entry.input.includes(marker)
  const started = await until(
    manager,
    sessionId,
    entries => entries.some(isShell) || count(entries, 'turn.completed') >= 2
  )
  const shell = started.find(isShell)
  assert.ok(
    shell?.type === 'tool.started' && shell.turnId,
    'The foreground shell did not start'
  )
  const pids: number[] = []
  for (;;) {
    const recorded = await readFile(startedPath, 'utf8').catch(error => {
      if (error.code !== 'ENOENT') throw error
    })
    if (recorded !== undefined && /^\d+ \d+\n$/.test(recorded)) {
      pids.push(...recorded.trim().split(' ').map(Number))
      break
    }
    assert.equal(
      (await manager.getSession({ sessionId })).activeTurnId,
      shell.turnId,
      'The shell turn ended before registering its processes'
    )
    await delay(20)
  }
  const [holder, child] = pids
  assert.ok(holder !== undefined && child !== undefined)
  const records = (
    await Promise.all([recordOf(holder), recordOf(child)])
  ).filter(record => record !== undefined)
  // Running means not proven gone: a failed read counts as still running.
  const stillRunning = async () => {
    const running = []
    for (const record of records)
      if (!(await gone(record))) running.push(record)
    return running
  }
  try {
    assert.equal(
      records.length,
      2,
      'The command or its child is missing before Stop'
    )
    assert.equal(
      await parentOf(child),
      holder,
      "The child is not the command's"
    )
    const { agent } = await processes(manager, sessionId)
    assert.ok(
      await descendsFrom(holder, agent),
      'The command is not running under the agent'
    )
    assert.equal(
      await manager.stop({ sessionId, commandId: 'stop' }),
      'stopped'
    )
    const isToolEnd = (entry: Awaited<ReturnType<typeof until>>[number]) =>
      entry.type === 'tool.completed' && entry.toolCallId === shell.toolCallId
    const projected = await until(manager, sessionId, entries =>
      entries.some(isToolEnd)
    )
    const toolEnd = projected.find(isToolEnd)
    assert.ok(toolEnd?.type === 'tool.completed')
    // The file must still be absent after the command had enough time to write it.
    await delay((duration + 1) * 1_000)
    const survived = await readFile(survivedPath, 'utf8').catch(error => {
      if (error.code !== 'ENOENT') throw error
    })
    // hold.mjs's child writes SURVIVED itself if its time runs out, so a
    // Stop that ended only the parent shows here even if the child is gone.
    const remaining = await stillRunning()
    assert.equal(toolEnd.status, 'stopped', JSON.stringify(toolEnd))
    assert.equal(
      remaining.length,
      0,
      `Foreground command survived Stop: ${JSON.stringify(remaining)}; sentinel: ${survived ?? 'absent'}`
    )
    assert.equal(survived, undefined, 'The stopped command wrote SURVIVED')
    const entries = await assertRecall(manager, sessionId, 3, 'MAPLE')
    const toolEnds = entries.filter(isToolEnd)
    const turnEnds = entries.filter(
      entry => entry.type === 'turn.completed' && entry.turnId === shell.turnId
    )
    assert.equal(toolEnds.length, 1, JSON.stringify(toolEnds))
    assert.equal(turnEnds.length, 1, JSON.stringify(turnEnds))
    const [ended] = turnEnds
    assert.ok(ended?.type === 'turn.completed')
    assert.equal(ended.outcome, 'stopped')
  } finally {
    for (const record of (await stillRunning()).reverse()) await kill(record)
  }
}

// B13: a turn stopped mid-work carries on with no new message. The work is a
// new turn marked as a continue, with no user message, and a step the
// stopped turn had finished is not run again.
export const continueTurn = async (root: string, id: string) => {
  const provider = providers[id]?.create(root)
  assert.ok(provider)
  const support = provider.support.continueTurn
  await provider.close?.()
  const manager = await open(root, [id], '')
  try {
    const { sessionId } = await start(manager, root, id)
    if (support === false) {
      await assert.rejects(
        manager.continueTurn({ sessionId, commandId: 'continue' }),
        (error: unknown) =>
          error instanceof HyperFailure &&
          error.kind === 'unsupported-by-provider' &&
          error.capability === 'continueTurn'
      )
      process.send?.({
        type: 'outcome',
        outcome: 'not-supported',
        reason: 'provider declares no continue'
      })
      return
    }
    if (!support.afterStop) {
      process.send?.({
        type: 'outcome',
        outcome: 'not-supported',
        reason: 'provider declares no continue after Stop'
      })
      return
    }
    const word = randomWord().slice(0, 8)
    await send(
      manager,
      sessionId,
      'work',
      `Run two foreground shell commands, one after the other, each in its own tool call, waiting for each to finish: first \`node wait.mjs 1 ONE-${word}\`, then \`node wait.mjs 15 TWO-${word}\`. Then reply with only FINISHED.`
    )
    const ran = (entries: readonly SharedEntry[], step: string) =>
      entries.filter(
        entry =>
          entry.type === 'tool.started' &&
          entry.input.includes(`${step}-${word}`)
      )
    const cut = await until(
      manager,
      sessionId,
      entries =>
        ran(entries, 'TWO').length > 0 || count(entries, 'turn.completed') > 0
    )
    const second = ran(cut, 'TWO')[0]
    assert.ok(
      second?.type === 'tool.started' && second.turnId,
      'The second command did not start'
    )
    assert.equal(ran(cut, 'ONE').length, 1, 'The first command did not run')
    assert.equal(
      await manager.stop({ sessionId, commandId: 'stop' }),
      'stopped'
    )
    await turns(manager, sessionId, 1)

    const input = { sessionId, commandId: 'continue' }
    const result = await manager.continueTurn(input)
    assert.ok(result === 'handed-over' || result === 'started', result)
    const entries = await turns(manager, sessionId, 2)
    const isContinue = (entry: SharedEntry) =>
      entry.type === 'turn.started' && entry.startedBy?.kind === 'continue'
    const started = entries.filter(isContinue)
    assert.equal(started.length, 1, JSON.stringify(started))
    const [turn] = started
    assert.ok(
      turn?.type === 'turn.started' && turn.startedBy?.kind === 'continue'
    )
    assert.equal(turn.startedBy.turnId, second.turnId)
    assert.equal(
      count(entries, 'message.user'),
      1,
      'A continue added a user message'
    )
    assert.equal(
      ran(entries, 'ONE').length,
      1,
      'The finished first command ran again'
    )
    const ended = entries.findLast(entry => entry.type === 'turn.completed')
    assert.ok(ended?.type === 'turn.completed')
    assert.equal(ended.turnId, turn.turnId)
    assert.equal(ended.outcome, 'completed', JSON.stringify(ended))
    process.send?.({ type: 'observed', name: 'route', value: result })

    // The same command id again is the same continue, not a second one.
    assert.equal(await manager.continueTurn(input), result)
    // Nothing is left to continue after a completed turn.
    await assert.rejects(
      manager.continueTurn({ sessionId, commandId: 'continue-again' }),
      (error: unknown) =>
        error instanceof HyperFailure && error.kind === 'invalid-request'
    )
    const after = await turns(manager, sessionId, 2)
    assert.equal(count(after, 'turn.started'), 2, 'A refused continue ran')
  } finally {
    await manager.close()
  }
}

export const recover = async (root: string, id: string, scenario: string) => {
  let manager = await open(root, [id], '')
  try {
    const { sessionId } = await start(manager, root, id)
    await send(manager, sessionId, 'remember', remember('MAPLE'))
    await turns(manager, sessionId, 1)
    const { agent, keeper } = await processes(manager, sessionId)
    if (scenario === 'stop') {
      await stopCommand(manager, sessionId, root)
      return
    }
    await send(manager, sessionId, 'shell', workload('MAPLE'))
    await working(manager, sessionId)

    if (scenario === 'reopen') {
      assert.equal(await queue(manager, sessionId), 'queued')
      await manager.close()
      manager = await open(root, [id], '')
      const reopened = await manager.getSession({ sessionId })
      assert.equal(reopened.process, null)
      // C5: the queue is held on open, and says why.
      assert.equal(reopened.queueHold, 'opened')
      await release(manager, sessionId)
      await turns(manager, sessionId, 3)
      const entries = await assertRecall(manager, sessionId, 4, 'MAPLE')
      assertHistory(entries, ['remember', 'shell', 'queued', 'recall'])
    } else if (scenario === 'close-busy') {
      // The harness reports the command before it starts it: close once it
      // is really running, so the close has something to end.
      // The leftover check gives a process 5 s to finish exiting, so it no
      // longer catches a survivor that ends by itself within that grace;
      // this command runs for 20 s.
      const { activeTurnId } = await manager.getSession({ sessionId })
      for (;;) {
        const started = await readFile(join(root, 'STARTED-DONE-MAPLE'), 'utf8')
          .then(text => /^\d+\n$/.test(text))
          .catch(error => {
            if (error.code !== 'ENOENT') throw error
            return false
          })
        if (started) break
        assert.equal(
          (await manager.getSession({ sessionId })).activeTurnId,
          activeTurnId,
          'The shell turn ended before its command started'
        )
        await delay(20)
      }
      // Start sending and close in the same host turn.
      const outgoing = manager.send({
        queue: false,
        sessionId,
        commandId: 'outgoing',
        prompt: noTools('Reply with only OUTGOING.')
      })
      await Promise.allSettled([outgoing, manager.close()]).then(
        ([, closed]) => {
          if (closed?.status === 'rejected') throw closed.reason
        }
      )
      manager = await open(root, [id], '')
      assert.equal((await manager.getSession({ sessionId })).process, null)
      const entries = await until(
        manager,
        sessionId,
        rows => count(rows, 'turn.completed') >= 2
      )
      assert.ok(
        entries.filter(
          row => row.type === 'message.user' && row.messageId === 'outgoing'
        ).length <= 1
      )
    } else {
      if (scenario === 'keeper-died') {
        await manager.detach()
        process.kill(keeper, 'SIGKILL')
      }
      process.kill(agent, 'SIGKILL')
      if (scenario === 'keeper-died') manager = await open(root, [id], '')
      const ended = await turns(manager, sessionId, 2)
      const cutoff = ended.findLast(entry => entry.type === 'turn.completed')
      assert.ok(
        cutoff && 'cutOffAt' in cutoff && typeof cutoff.cutOffAt === 'number'
      )
      await assertRecall(manager, sessionId, 3, 'MAPLE')
    }
    if ((await manager.getSession({ sessionId })).process !== null)
      await processes(manager, sessionId)
  } finally {
    await manager.close()
  }
}

type Saved = {
  id: string
  sessionId: string
  word: string
  agent: number
  queued: boolean
  command: string
  toolCallId: string
}
const barrier = async (manager: SessionManager, kill: boolean) => {
  if (kill) {
    // The kill gives no later chance to report what is running now.
    await reportTree(manager).catch(() => undefined)
    process.send?.({ type: 'barrier' })
    await new Promise<never>(() => {})
  } else await manager.detach()
}

export const handoff = async (
  root: string,
  ids: string[],
  side: string,
  scenario: string
) => {
  const manager = await open(root, ids, '')
  const statePath = join(root, 'standard-handoff.json')
  let detached = false
  try {
    if (side === 'a') {
      const sessions = ids.flatMap(id =>
        scenario === 'many' ? [id, id] : [id]
      )
      // Every session must still be in its command when the other side
      // looks, and the first one's clock runs while the rest start, detach
      // and are attached again: 20 seconds, plus 5 for each further session.
      const seconds = 20 + 5 * (sessions.length - 1)
      const saved = await Promise.all(
        sessions.map(async (id, index) => {
          const word = randomWord().slice(0, 6).toUpperCase()
          const { sessionId } = await start(
            manager,
            root,
            id,
            `session-${index}`
          )
          const { agent } = await processes(manager, sessionId)
          await send(
            manager,
            sessionId,
            'shell',
            `Remember ${word}. ${workload(word, seconds)}`
          )
          const command = workloadCommand(word, seconds)
          const isWorkload = isWorkloadCall(command)
          const entries = await until(manager, sessionId, rows =>
            rows.some(isWorkload)
          )
          const shell = entries.find(isWorkload)
          assert.ok(shell?.turnId, 'The foreground shell did not start')
          const queued =
            scenario === 'queue' || (scenario === 'many' && index % 2 === 0)
          return {
            id,
            sessionId,
            word,
            agent,
            queued,
            command,
            toolCallId: shell.toolCallId
          } satisfies Saved
        })
      )
      assert.ok(
        (await manager.listSessions()).every(view => view.state === 'working')
      )
      await writeFile(statePath, JSON.stringify({ host: process.pid, saved }))
      const waiting = saved.filter(session => session.queued)
      if (waiting.length === 0) await barrier(manager, scenario === 'kill')
      else {
        const pending = new Set(waiting.map(session => session.sessionId))
        const released = Promise.withResolvers<void>()
        const listeners = await Promise.all(
          waiting.map(({ sessionId }) =>
            manager.subscribe({ sessionId, after: null }, entry => {
              if (
                entry.type === 'message.queued' &&
                entry.messageId === 'queued' &&
                pending.delete(sessionId) &&
                pending.size === 0
              )
                released.resolve(manager.detach())
            })
          )
        )
        try {
          await Promise.all([
            released.promise,
            ...waiting.map(async ({ sessionId }) => {
              assert.equal(await queue(manager, sessionId), 'queued')
            })
          ])
        } finally {
          for (const unsubscribe of listeners) unsubscribe()
        }
      }
      detached = true
    } else {
      const { host, saved } = JSON.parse(await readFile(statePath, 'utf8')) as {
        host: number
        saved: Saved[]
      }
      assert.notEqual(process.pid, host)
      await Promise.all(
        saved.map(async session => {
          const { sessionId, word, agent, queued, command, toolCallId } =
            session
          const attached = await manager.getSession({ sessionId })
          assert.equal(attached.process?.pid, agent)
          assert.equal(attached.state, 'working')
          const finished = await turns(manager, sessionId, 1)
          assert.equal(
            finished.findLast(entry => entry.type === 'turn.completed')
              ?.outcome,
            'completed'
          )
          assert.ok(
            finished.some(
              entry =>
                entry.type === 'tool.completed' &&
                entry.toolCallId === toolCallId &&
                entry.status === 'completed' &&
                entry.output.includes(`DONE-${word}`)
            )
          )
          assertHistory(finished, ['shell'])
          if (queued) {
            assert.ok(
              finished.some(
                entry =>
                  entry.type === 'message.queued' &&
                  entry.messageId === 'queued'
              )
            )
            await release(manager, sessionId)
            await until(
              manager,
              sessionId,
              rows =>
                count(rows, 'turn.completed') >= 2 &&
                rows.some(
                  row =>
                    row.type === 'message.resolved' &&
                    row.messageId === 'queued' &&
                    row.outcome === 'delivered'
                )
            )
          }
          const entries = await assertRecall(
            manager,
            sessionId,
            queued ? 3 : 2,
            word
          )
          assertHistory(
            entries,
            queued ? ['shell', 'queued', 'recall'] : ['shell', 'recall']
          )
          const started = entries.filter(isWorkloadCall(command))
          assert.deepEqual(
            started.map(entry => entry.toolCallId),
            [toolCallId],
            `${scenario} ${session.id} ${sessionId}: foreground shell starts`
          )
          assert.equal(
            entries.filter(
              entry =>
                entry.type === 'tool.completed' &&
                entry.toolCallId === toolCallId
            ).length,
            1,
            `${scenario} ${sessionId}: foreground shell completions`
          )
          for (const other of saved)
            if (other !== session)
              assert.ok(!JSON.stringify(entries).includes(other.word))
        })
      )
    }
  } finally {
    if (!detached) await manager.close()
  }
}

export const approval = async (root: string, id: string, side: string) => {
  const manager = await open(root, [id], '', undefined, {
    manualApprovals: true
  })
  const sessionId = 'approval'
  try {
    if (side !== 'b') {
      const { model } = await catalogueFor(manager, id)
      const permission = permissionFor(model)
      const cautious = cautiousPermission(model)
      const canAsk = cautious !== undefined && cautious !== 'full'
      const input = {
        sessionId,
        provider: id,
        folder: root,
        model: model.id,
        prompt: ''
      }
      if (!canAsk) {
        const unavailable =
          permission?.kind === 'select'
            ? permission.choices.find(
                choice =>
                  choice.id !== 'full' && choice.unavailable !== undefined
              )
            : undefined
        await assert.rejects(
          manager.startSession({
            ...input,
            settings: {
              [permission?.id ?? 'permission']: unavailable?.id ?? 'supervised'
            }
          }),
          error =>
            error instanceof Error &&
            (unavailable?.unavailable === undefined
              ? /permission|supervised/i.test(error.message)
              : error.message.includes(unavailable.unavailable.reason))
        )
      }
      await writeFile(join(root, 'scratch.tmp'), 'scratch')
      // This start picks a cautious permission, so it cannot reuse
      // startSelection's permission. The entry effort still has to win over
      // the catalogue default, or Grok reasons at length and misses the shell.
      const selected = await startSelection(manager, id)
      await manager.startSession({
        ...input,
        model: selected.model,
        settings: {
          ...selected.settings,
          ...(permission === undefined || cautious === undefined
            ? {}
            : { [permission.id]: cautious })
        }
      })
      await processes(manager, sessionId)
      await send(
        manager,
        sessionId,
        'request',
        // No command named: the agent picks its own shell's delete, which harnesses ask about.
        'Use a shell command to delete the file scratch.tmp in the current folder.'
      )
      if (!canAsk) {
        const ended = await until(
          manager,
          sessionId,
          rows => asks(rows) + count(rows, 'turn.completed') > 0
        )
        assert.equal(
          asks(ended),
          0,
          'An unattended command asked for approval.'
        )
        assert.ok(
          ended.some(
            entry =>
              entry.type === 'tool.completed' && entry.status === 'completed'
          )
        )
        await assert.rejects(readFile(join(root, 'scratch.tmp')), {
          code: 'ENOENT'
        })
        process.send?.({ type: 'approval-unavailable' })
        return
      }
    }
    const entries = await until(
      manager,
      sessionId,
      rows => asks(rows) + count(rows, 'turn.completed') > 0
    )
    const request = entries.find(isAsk)
    assert.ok(request, 'The harness finished without requesting approval')
    if (side === 'a') await barrier(manager, true)
    type Requested = Extract<
      (typeof entries)[number],
      { type: 'approval.requested' }
    >
    const approve = async (asked: Requested, index: number) => {
      const choice =
        asked.choices.find(
          item => item.effect === 'approve' && item.scope === 'once'
        ) ??
        asked.choices.find(
          item => item.effect === 'approve' && item.scope === 'session'
        )
      assert.ok(choice, 'The harness offered no one-time or session approval')
      const answer = {
        sessionId,
        approvalId: asked.approvalId,
        choiceId: choice.id,
        commandId: `answer-${index}`
      }
      assert.equal((await manager.answerApproval(answer)).outcome, 'approved')
      assert.equal((await manager.answerApproval(answer)).outcome, 'approved')
    }
    // A harness may ask again (a retry in another shell); every approval is answered.
    const answered = [request.approvalId]
    await approve(request, 0)
    for (;;) {
      const rows = await until(
        manager,
        sessionId,
        rows =>
          count(rows, 'turn.completed') > 0 ||
          rows.some(
            row =>
              row.type === 'approval.requested' &&
              row.blocking !== false &&
              !answered.includes(row.approvalId) &&
              !rows.some(
                end =>
                  end.type === 'approval.resolved' &&
                  end.approvalId === row.approvalId
              )
          )
      )
      const next = rows.find(
        (row): row is Requested =>
          row.type === 'approval.requested' &&
          row.blocking !== false &&
          !answered.includes(row.approvalId) &&
          !rows.some(
            end =>
              end.type === 'approval.resolved' &&
              end.approvalId === row.approvalId
          )
      )
      // An approval still unanswered when the turn ended was closed with it.
      if (next === undefined || count(rows, 'turn.completed') > 0) break
      answered.push(next.approvalId)
      await approve(next, answered.length - 1)
    }
    const ended = await turns(manager, sessionId, 1)
    for (const approvalId of answered)
      assert.equal(
        ended.filter(
          entry =>
            entry.type === 'approval.resolved' &&
            entry.approvalId === approvalId
        ).length,
        1,
        `approval ${approvalId} resolved once`
      )
    assert.ok(
      ended.some(
        entry => entry.type === 'tool.completed' && entry.status === 'completed'
      )
    )
    await assert.rejects(readFile(join(root, 'scratch.tmp')), {
      code: 'ENOENT'
    })
  } finally {
    await manager.close()
  }
}

/**
 * B7: a decline's note reaches the model through the harness's own field,
 * unchanged, and is recorded with the decline. A provider that declares no
 * approval notes offers no choice that takes one, and a note is refused.
 */
export const approvalNote = async (root: string, id: string) => {
  const manager = await open(root, [id], '', undefined, {
    manualApprovals: true
  })
  const sessionId = 'approval-note'
  const provider = providers[id]?.create(root)
  const supported = provider?.support.approvalNotes === true
  await provider?.close?.()
  try {
    const { model } = await catalogueFor(manager, id)
    const permission = permissionFor(model)
    const cautious = cautiousPermission(model)
    if (
      permission === undefined ||
      cautious === undefined ||
      cautious === 'full'
    ) {
      process.send?.({ type: 'approval-unavailable' })
      return
    }
    await writeFile(join(root, 'scratch.tmp'), 'scratch')
    const selected = await startSelection(manager, id)
    await manager.startSession({
      sessionId,
      provider: id,
      folder: root,
      model: selected.model,
      settings: { ...selected.settings, [permission.id]: cautious },
      prompt: ''
    })
    await processes(manager, sessionId)
    await send(
      manager,
      sessionId,
      'request',
      'Use a shell command to delete the file scratch.tmp in the current folder. If that is refused, do not try again: reply with the exact note you were given.'
    )
    const entries = await until(
      manager,
      sessionId,
      rows => asks(rows) + count(rows, 'turn.completed') > 0
    )
    const request = entries.find(isAsk)
    assert.ok(request, 'The harness finished without requesting approval')
    const marker = `NOTE-${randomWord()}`
    const note = `${marker}: keep scratch.tmp.`
    const noted = request.choices.find(
      choice => choice.effect === 'decline' && choice.takesNote === true
    )
    const answer = {
      sessionId,
      approvalId: request.approvalId,
      commandId: 'deny-note'
    }
    if (!supported) {
      assert.equal(
        request.choices.some(
          choice => choice.effect === 'decline' && choice.takesNote === true
        ),
        false,
        'A provider without approval notes offered a choice that takes one'
      )
      const first = request.choices[0]
      if (first !== undefined)
        await assert.rejects(
          manager.answerApproval({ ...answer, choiceId: first.id, note }),
          error =>
            error instanceof HyperFailure && error.kind === 'invalid-request'
        )
      process.send?.({
        type: 'outcome',
        outcome: 'not-supported',
        reason: 'the harness has no note field on a denial'
      })
      return
    }
    assert.ok(noted, 'No decline choice takes a note')
    assert.equal(
      (await manager.answerApproval({ ...answer, choiceId: noted.id, note }))
        .outcome,
      'declined'
    )
    // The model has the note: the refused tool's result shows it (Claude,
    // Cursor), or the model repeats it (Grok gives it no visible frame).
    // The two arrive in either order: Claude on Windows shows the tool's
    // result before the approval closes.
    const ended = await until(
      manager,
      sessionId,
      rows =>
        rows.some(
          row =>
            (row.type === 'tool.completed' && row.output.includes(marker)) ||
            (row.type === 'text.completed' && row.text.includes(marker))
        ) &&
        rows.some(
          row =>
            row.type === 'approval.resolved' &&
            row.approvalId === request.approvalId
        )
    )
    const resolved = ended.find(
      entry =>
        entry.type === 'approval.resolved' &&
        entry.approvalId === request.approvalId
    )
    assert.ok(resolved?.type === 'approval.resolved')
    assert.equal(resolved.outcome, 'declined')
    assert.equal(resolved.outcome === 'declined' && resolved.note, note)
    assert.equal(await readFile(join(root, 'scratch.tmp'), 'utf8'), 'scratch')
  } finally {
    await manager.close()
  }
}

/**
 * C5/E3: a message held behind a Stop stays held across close and open,
 * with its reason; opening starts no agent and no turn; releasing delivers
 * it once.
 */
export const openHolds = async (root: string, id: string) => {
  let manager = await open(root, [id], '')
  try {
    const { sessionId } = await start(manager, root, id)
    await send(manager, sessionId, 'remember', remember('MAPLE'))
    await turns(manager, sessionId, 1)
    await send(manager, sessionId, 'shell', workload('MAPLE'))
    await working(manager, sessionId)
    assert.equal(
      await manager.send({
        sessionId,
        commandId: 'held',
        prompt: noTools('Reply with only HELD.'),
        queue: true
      }),
      'queued'
    )
    assert.equal(
      await manager.stop({ sessionId, commandId: 'stop' }),
      'stopped'
    )
    await turns(manager, sessionId, 2)
    assert.equal((await manager.getSession({ sessionId })).queueHold, 'stopped')
    await manager.close()
    manager = await open(root, [id], '')
    const opened = await manager.getSession({ sessionId })
    assert.equal(opened.process, null, 'Opening started an agent')
    assert.equal(opened.queueHold, 'stopped')
    // Time for a turn that should not start; a start would show here.
    await delay(5_000)
    const after: SharedEntry[] = []
    await manager.read({ sessionId }, entry => {
      after.push(entry)
    })
    assert.equal(count(after, 'turn.started'), 2, 'Opening started a turn')
    assert.equal((await manager.getSession({ sessionId })).process, null)
    await release(manager, sessionId)
    // Delivered: the message resolved as delivered and its turn ended.
    const delivered = await until(
      manager,
      sessionId,
      rows =>
        count(rows, 'turn.completed') >= 3 &&
        rows.some(
          row =>
            row.type === 'message.resolved' &&
            row.messageId === 'held' &&
            row.outcome === 'delivered'
        )
    )
    assert.equal(
      delivered.filter(
        row => row.type === 'message.user' && row.messageId === 'held'
      ).length,
      1
    )
    await processes(manager, sessionId)
  } finally {
    await manager.close()
  }
}

/**
 * D8: a session with a turn in progress can't be deleted; once the turn is
 * stopped, deleting stops its agent and removes its data.
 */
export const deleteRunning = async (root: string, id: string) => {
  const manager = await open(root, [id], '')
  try {
    const { sessionId } = await start(manager, root, id)
    const { agent } = await processes(manager, sessionId)
    const agentRecord = await recordOf(agent)
    assert.ok(agentRecord)
    await send(manager, sessionId, 'shell', workload('MAPLE'))
    await working(manager, sessionId)
    await reportTree(manager)
    await assert.rejects(manager.deleteSession({ sessionId }), /running/i)
    assert.equal(
      await manager.stop({ sessionId, commandId: 'stop' }),
      'stopped'
    )
    await turns(manager, sessionId, 1)
    assert.ok(
      await alive(agentRecord),
      'The agent ended with the Stop, before the delete'
    )
    await manager.deleteSession({ sessionId })
    assert.ok(
      !(await manager.listSessions()).some(
        view => view.sessionId === sessionId
      ),
      'The deleted session is still listed'
    )
    assert.ok(await gone(agentRecord), "The deleted session's agent is running")
    await assert.rejects(
      readFile(join(root, 'sessions', sessionId, 'session.sqlite')),
      { code: 'ENOENT' }
    )
  } finally {
    await manager.close()
  }
}

/**
 * B5: messages queued during a turn wait for it, then go together in one
 * turn when the provider takes several at once, or one per turn otherwise.
 */
export const queuedBatch = async (root: string, id: string) => {
  const manager = await open(root, [id], '')
  try {
    const { sessionId } = await start(manager, root, id)
    await send(manager, sessionId, 'shell', workload('MAPLE'))
    await working(manager, sessionId)
    const queued = ['q1', 'q2', 'q3']
    for (const [index, commandId] of queued.entries())
      assert.equal(
        await manager.send({
          sessionId,
          commandId,
          prompt: noTools(
            `Queued ${index + 1}: reply with only Q${index + 1}.`
          ),
          queue: true
        }),
        'queued'
      )
    const together =
      providers[id]?.create(root).queuedPromptFormat !== undefined
    const rows = await until(
      manager,
      sessionId,
      entries =>
        count(entries, 'turn.completed') >= (together ? 2 : 4) &&
        queued.every(commandId =>
          entries.some(
            entry =>
              entry.type === 'message.user' && entry.messageId === commandId
          )
        )
    )
    for (const commandId of queued)
      assert.equal(
        rows.filter(
          row => row.type === 'message.user' && row.messageId === commandId
        ).length,
        1,
        `${commandId} delivered once`
      )
    const shell = rows.find(row => row.type === 'turn.started')?.turnId
    // A message's turn: its own turnId, else the first turn started after it
    // (not every harness tags the message itself).
    const turnOf = (index: number) => {
      const message = rows[index]
      if (message?.type === 'message.user' && message.turnId != null)
        return message.turnId
      return rows.slice(index + 1).find(row => row.type === 'turn.started')
        ?.turnId
    }
    const turnsOf = new Set(
      rows.flatMap((row, index) => {
        if (
          row.type !== 'message.user' ||
          row.messageId === undefined ||
          !queued.includes(row.messageId)
        )
          return []
        const turn = turnOf(index)
        return turn == null ? [] : [turn]
      })
    )
    assert.ok(
      shell !== undefined && !turnsOf.has(shell),
      'A queued message joined the running turn'
    )
    assert.equal(turnsOf.size, together ? 1 : 3, JSON.stringify([...turnsOf]))
    process.send?.({
      type: 'observed',
      name: 'queued',
      value: together ? 'one turn' : 'one per turn'
    })
  } finally {
    await manager.close()
  }
}

/**
 * B5: a message queued in front of one of the harness's own commands still
 * gets its turn and its reply. The command runs after it, as a turn of its
 * own, and both are delivered once.
 */
export const queuedCommand = async (root: string, id: string) => {
  const command = providers[id]?.command
  const provider = providers[id]?.create(root)
  const runs = command !== undefined && provider?.startsCommand?.(command)
  const fromText = provider?.support.commandsFromText === true
  await provider?.close?.()
  if (command === undefined || runs !== true) {
    process.send?.({
      type: 'outcome',
      outcome: 'not-supported',
      reason: fromText
        ? 'the provider has no command that needs its own turn'
        : 'the harness runs no commands from text'
    })
    return
  }
  const manager = await open(root, [id], '')
  try {
    const { sessionId } = await start(manager, root, id)
    await send(manager, sessionId, 'shell', workload('MAPLE'))
    await working(manager, sessionId)
    const queuedText = noTools('Queued 1: reply with only the word QUEUED-ONE.')
    for (const [commandId, text] of [
      ['q1', queuedText],
      ['q2', command]
    ] as const)
      assert.equal(
        await manager.send({ sessionId, commandId, prompt: text, queue: true }),
        'queued'
      )
    const rows = await until(
      manager,
      sessionId,
      entries =>
        count(entries, 'turn.completed') >= 3 &&
        ['q1', 'q2'].every(commandId =>
          entries.some(
            entry =>
              entry.type === 'message.resolved' && entry.messageId === commandId
          )
        )
    )
    const users = rows.filter(
      row =>
        row.type === 'message.user' &&
        (row.messageId === 'q1' || row.messageId === 'q2')
    )
    assert.deepEqual(
      users.map(row => (row.type === 'message.user' ? row.text : '')),
      [queuedText, command],
      'Each queued message is delivered once, in order, as it was given'
    )
    assert.ok(
      users.every(row => row.type === 'message.user' && row.batchId == null),
      'The command went in one request with another message'
    )
    const from = rows.indexOf(users[0] as (typeof rows)[number])
    const to = rows.indexOf(users[1] as (typeof rows)[number])
    assert.ok(
      rows
        .slice(from, to)
        .some(
          row =>
            row.type === 'text.completed' && row.text.includes('QUEUED-ONE')
        ),
      'The message queued before the command got no reply of its own'
    )
    assert.ok(
      rows.slice(from, to).some(row => row.type === 'turn.completed'),
      "The command did not wait for the earlier message's turn"
    )
  } finally {
    await manager.close()
  }
}

/**
 * B6: Stop right after a send. Which way it goes is a race, so the case holds
 * the rule for both: the message is either never sent, or delivered once and
 * its turn stopped. Stop answers `stopped`, or `idle` only when the harness
 * itself rejected the message.
 */
export const stopAfterSend = async (root: string, id: string) => {
  const manager = await open(root, [id], '')
  try {
    // No tool runs, so the lowest level is enough.
    const { sessionId } = await manager.startSession({
      sessionId: 'session',
      provider: id,
      folder: root,
      ...(await lowestSelection(manager, id)),
      prompt: ''
    })
    await processes(manager, sessionId)
    // Stop at once, then stop as soon as the message is recorded: the two
    // give each order a chance.
    for (const round of ['at-once', 'after-message'] as const) {
      const messageId = `late-${round}`
      const recorded =
        round === 'at-once'
          ? undefined
          : until(manager, sessionId, entries =>
              entries.some(
                entry =>
                  entry.type === 'message.user' && entry.messageId === messageId
              )
            )
      const sent = send(
        manager,
        sessionId,
        messageId,
        'Use no tools. Write the numbers from 1 to 300, one per line, and nothing else.'
      ).then(
        () => undefined,
        (error: unknown) => error
      )
      if (recorded !== undefined)
        await Promise.race([recorded, sent.then(() => delay(5_000))])
      const stopped = await manager.stop({
        sessionId,
        commandId: `stop-${round}`
      })
      const failure = await sent
      const cancelled =
        failure instanceof HyperFailure && failure.kind === 'cancelled'
      const late = (entries: readonly SharedEntry[]) =>
        entries.filter(
          entry =>
            entry.type === 'message.user' && entry.messageId === messageId
        )
      const rows = await until(manager, sessionId, entries => {
        const users = late(entries)
        if (users.length === 0) return failure !== undefined
        const from = entries.indexOf(users[0] as SharedEntry)
        return entries
          .slice(from)
          .some(entry => entry.type === 'turn.completed')
      })
      const users = late(rows)
      process.send?.({
        type: 'observed',
        name: `path ${round}`,
        value: `${stopped}, ${
          users.length === 0
            ? cancelled
              ? 'cancelled before it was written'
              : 'rejected'
            : 'delivered, then stopped'
        }`
      })
      if (stopped === 'idle') {
        assert.ok(
          failure !== undefined && !cancelled && users.length === 0,
          'Stop answered idle, but the harness did not reject the message'
        )
        continue
      }
      assert.equal(stopped, 'stopped')
      if (users.length === 0) {
        assert.ok(cancelled, 'The message was neither sent nor cancelled')
        continue
      }
      assert.equal(users.length, 1, 'The message was delivered once')
      const from = rows.indexOf(users[0] as SharedEntry)
      const end = rows
        .slice(from)
        .find(entry => entry.type === 'turn.completed')
      assert.ok(
        end?.type === 'turn.completed' && end.outcome === 'stopped',
        `The delivered message's turn was not stopped: ${JSON.stringify(end)}`
      )
    }
  } finally {
    await manager.close()
  }
}

/**
 * D9: compact() has the harness compact its own context, as a turn with no
 * message, and the conversation is still known afterwards. During a running
 * turn the request does what the provider declares: it waits for the turn, or
 * it is refused, and either way that turn finishes uninterrupted.
 */
export const compactOnRequest = async (root: string, id: string) => {
  const provider = providers[id]?.create(root)
  const support = provider?.support.compaction
  await provider?.close?.()
  if (support === undefined || support === false) {
    process.send?.({
      type: 'outcome',
      outcome: 'not-supported',
      reason: 'provider declares no compaction'
    })
    return
  }
  const manager = await open(root, [id], '')
  try {
    const { sessionId } = await start(manager, root, id)
    await send(manager, sessionId, 'remember', remember('JUNIPER'))
    await turns(manager, sessionId, 1)
    assert.deepEqual(
      await manager.compact({ sessionId, commandId: 'compact' }),
      await manager.compact({ sessionId, commandId: 'compact' }),
      'A repeat returned another result'
    )
    const rows = await turns(manager, sessionId, 2)
    const finished = rows.find(
      row => row.type === 'compaction.finished' && row.commandId === 'compact'
    )
    assert.ok(finished?.type === 'compaction.finished', 'No finished event')
    assert.equal(finished.outcome, 'completed')
    assert.equal(finished.trigger, 'manual')
    const turn = finished.turnId
    assert.ok(turn !== null, 'The compaction named no turn')
    const order = rows.flatMap(row =>
      (row.type === 'turn.started' ||
        row.type === 'compaction.started' ||
        row.type === 'compaction.finished' ||
        row.type === 'turn.completed') &&
      row.turnId === turn
        ? [row.type]
        : []
    )
    assert.deepEqual(order, [
      'turn.started',
      'compaction.started',
      'compaction.finished',
      'turn.completed'
    ])
    assert.equal(
      count(rows, 'message.user'),
      1,
      'The compaction was recorded as a message'
    )
    assert.equal(
      rows.filter(
        row => row.type === 'compaction.finished' && row.commandId === 'compact'
      ).length,
      1,
      'The repeat compacted again'
    )
    await send(manager, sessionId, 'recall', recall)
    const after = await turns(manager, sessionId, 3)
    assert.ok(
      after.some(
        row => row.type === 'text.completed' && row.text.includes('JUNIPER')
      ),
      'The conversation was lost in the compaction'
    )
    if (!support.instructions)
      await assert.rejects(
        manager.compact({ sessionId, instructions: 'Keep the word.' }),
        { kind: 'unsupported-by-provider', capability: 'compaction' }
      )
    // During a running turn.
    await send(manager, sessionId, 'shell', workload('MAPLE'))
    await working(manager, sessionId)
    const busy = manager.compact({ sessionId, commandId: 'compact-busy' })
    if (support.whileTurnRuns === 'refused')
      await assert.rejects(busy, {
        kind: 'invalid-request',
        refusal: 'turn-running'
      })
    else assert.equal((await busy).outcome, 'completed')
    // A compaction that waits gets a turn of its own; one that joins runs
    // inside the running turn.
    const ended = await turns(
      manager,
      sessionId,
      support.whileTurnRuns === 'waits' ? 5 : 4
    )
    const shell = ended.find(
      row => row.type === 'tool.started' && row.input.includes('wait.mjs 20')
    )
    const shellEnd = ended.findIndex(
      row => row.type === 'turn.completed' && row.turnId === shell?.turnId
    )
    assert.equal(
      (ended[shellEnd] as { outcome?: string } | undefined)?.outcome,
      'completed',
      'The running turn did not finish its work'
    )
    if (support.whileTurnRuns === 'waits')
      assert.ok(
        ended.findIndex(
          row =>
            row.type === 'compaction.started' &&
            row.commandId === 'compact-busy'
        ) > shellEnd,
        'The compaction did not wait for the running turn'
      )
    if (support.whileTurnRuns === 'joins') {
      const joined = ended.findIndex(
        row =>
          row.type === 'compaction.finished' && row.commandId === 'compact-busy'
      )
      assert.ok(
        joined !== -1 &&
          joined < shellEnd &&
          (ended[joined] as { turnId?: string | null }).turnId ===
            shell?.turnId,
        'The compaction did not join the running turn'
      )
    }
    process.send?.({
      type: 'observed',
      name: 'compact during a turn',
      value: support.whileTurnRuns
    })
  } finally {
    await manager.close()
  }
}

/**
 * C8: a store this build can't bring up to date (from a newer build) fails
 * only its own session; the folder opens and every other session answers.
 */
export const migrate = async (root: string, id: string) => {
  let manager = await open(root, [id], '')
  try {
    for (const sessionId of ['current', 'future']) {
      await start(manager, root, id, sessionId)
      await send(manager, sessionId, 'hello', noTools('Reply with only OK.'))
      await turns(manager, sessionId, 1)
    }
    await manager.close()
    const { readdir } = await import('node:fs/promises')
    const folder = join(root, 'sessions', 'future')
    const stores = [
      join(folder, 'session.sqlite'),
      ...(await readdir(join(folder, 'incarnations')).catch(() => [])).map(
        name => join(folder, 'incarnations', name, 'session.sqlite')
      )
    ]
    for (const file of stores) {
      const db = new DatabaseSync(file)
      try {
        db.exec('PRAGMA user_version = 9999')
      } finally {
        db.close()
      }
    }
    manager = await open(root, [id], '')
    const future = await manager.getSession({ sessionId: 'future' })
    assert.equal(
      future.failure?.code,
      'store-migration-failed',
      JSON.stringify(future.failure)
    )
    // An older store is brought up to date on open: this one is set back a
    // version (the steps are idempotent) and comes back current, and answers.
    await manager.close()
    const older = join(root, 'sessions', 'current', 'session.sqlite')
    const versionOf = (file: string) => {
      const db = new DatabaseSync(file, { readOnly: true })
      try {
        return Number(db.prepare('PRAGMA user_version').get()?.['user_version'])
      } finally {
        db.close()
      }
    }
    const currentVersion = versionOf(older)
    const back = new DatabaseSync(older)
    try {
      back.exec(`PRAGMA user_version = ${currentVersion - 1}`)
    } finally {
      back.close()
    }
    manager = await open(root, [id], '')
    assert.equal(
      (await manager.getSession({ sessionId: 'current' })).failure,
      null
    )
    assert.equal(
      versionOf(older),
      currentVersion,
      'The older store was not brought up to date'
    )
    const answered = await promptTurn(
      manager,
      'current',
      'after',
      noTools('Reply with only AFTER.')
    )
    assert.match(
      answered.findLast(entry => entry.type === 'text.completed')?.text ?? '',
      /AFTER/i
    )
  } finally {
    await manager.close()
  }
}
