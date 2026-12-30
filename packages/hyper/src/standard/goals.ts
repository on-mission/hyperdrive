import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import {
  HyperFailure,
  type SessionManager,
  type SharedEntry
} from '../index.js'
import {
  catalogueFor,
  cautiousPermission,
  count,
  noTools,
  open,
  permissionFor,
  processes,
  until
} from './fixture.js'
import { providers } from './providers.js'

const refusedFor = (capability: string) => (error: unknown) =>
  error instanceof HyperFailure &&
  error.kind === 'unsupported-by-provider' &&
  error.capability === capability

const notSupported = (reason: string) =>
  process.send?.({ type: 'outcome', outcome: 'not-supported', reason })

const vendorTurns = (entries: readonly SharedEntry[]) =>
  entries.filter(
    entry => entry.type === 'turn.started' && entry.startedBy?.kind === 'vendor'
  )

const everything = async (manager: SessionManager, sessionId: string) => {
  const entries: SharedEntry[] = []
  await manager.read({ sessionId }, entry => {
    entries.push(entry)
  })
  return entries
}

/** Waits a moment, then says whether no turn started after `entries`. */
const quietAfter = async (
  manager: SessionManager,
  sessionId: string,
  entries: readonly SharedEntry[]
) => {
  await delay(5_000)
  const now = await everything(manager, sessionId)
  return count(now, 'turn.started') === count(entries, 'turn.started')
}

/** Waits until a turn is running. */
const running = async (manager: SessionManager, sessionId: string) => {
  while ((await manager.getSession({ sessionId })).activeTurnId == null)
    await delay(50)
}

// B15: a goal is set, reported and cleared the harness's own way. Setting
// one starts work; Stop ends the turn and leaves the goal; no message is
// recorded. Every goal here ends by itself, is bounded by a token budget,
// or is cleared by the case. Grok is checked by hand: its goal runs a
// planner and workers with no budget to bound them.
export const goals = async (root: string, id: string) => {
  const provider = providers[id]?.create(root)
  assert.ok(provider)
  const support = provider.support.goals
  await provider.close?.()
  if (id === 'grok-cli' && support !== false) {
    process.send?.({
      type: 'outcome',
      outcome: 'not-run',
      reason: 'Grok goals are checked by hand: no budget bounds one'
    })
    return
  }
  const manager = await open(root, [id], '')
  try {
    const { model } = await catalogueFor(manager, id)
    const permission = permissionFor(model)
    const level = cautiousPermission(model)
    const { sessionId } = await manager.startSession({
      sessionId: 'session',
      provider: id,
      folder: root,
      model: model.id,
      settings:
        permission === undefined || level === undefined
          ? {}
          : { [permission.id]: level },
      prompt: ''
    })
    await processes(manager, sessionId)
    if (support === false) {
      await assert.rejects(
        manager.setGoal({ sessionId, objective: 'Reply with only OK.' }),
        refusedFor('goals')
      )
      notSupported('provider declares no goals')
      return
    }
    if (!support.pause)
      await assert.rejects(
        manager.pauseGoal({ sessionId }),
        refusedFor('goalPause')
      )
    if (!support.tokenBudget)
      await assert.rejects(
        manager.setGoal({
          sessionId,
          objective: 'Reply with only OK.',
          tokenBudget: 20_000
        }),
        refusedFor('goalTokenBudget')
      )
    const budget = support.tokenBudget ? { tokenBudget: 20_000 } : {}

    // A goal met by one reply.
    const input = {
      sessionId,
      commandId: 'goal',
      objective:
        'You have replied with only the word DONE. Reply with only DONE.',
      ...budget
    }
    const set = await manager.setGoal(input)
    assert.deepEqual(
      await manager.setGoal(input),
      set,
      'A repeat returned another result'
    )
    if (support.setStartsTurn) {
      assert.ok(set.turnId !== null, 'A typed goal named no turn')
      const entries = await until(manager, sessionId, all =>
        all.some(
          entry =>
            entry.type === 'turn.completed' && entry.turnId === set.turnId
        )
      )
      assert.equal(count(entries, 'turn.started'), 1, 'Another turn ran')
    }
    if (support.state) {
      const entries = await until(manager, sessionId, all =>
        all.some(
          entry =>
            entry.type === 'goal.updated' && entry.goal.status !== 'active'
        )
      )
      // Met, or stopped by the budget: Codex's model does not always mark a
      // goal met. Either way the harness stopped pursuing it.
      const ended = entries.findLast(entry => entry.type === 'goal.updated')
      assert.ok(ended?.type === 'goal.updated')
      assert.ok(
        ended.goal.status === 'complete' || ended.goal.status === 'halted',
        JSON.stringify(ended.goal)
      )
    }
    if (support.acrossTurns) {
      // The harness's last report came inside its last goal turn.
      await until(manager, sessionId, all => {
        const last = all.findLast(entry => entry.type.startsWith('turn.'))
        return (
          vendorTurns(all).length > 0 &&
          all.some(
            entry =>
              entry.type === 'goal.updated' && entry.goal.status !== 'active'
          ) &&
          last?.type === 'turn.completed'
        )
      })
      assert.ok(
        await quietAfter(
          manager,
          sessionId,
          await everything(manager, sessionId)
        ),
        'A turn started after the goal was no longer pursued'
      )
    }
    const done = await until(manager, sessionId, all =>
      all.some(entry => entry.type === 'turn.completed')
    )
    assert.equal(
      count(done, 'message.user'),
      0,
      'A goal was recorded as a message'
    )
    const cleared = await manager.clearGoal({ sessionId, commandId: 'clear' })
    assert.equal(cleared.goal, null)

    if (support.acrossTurns && support.pause) {
      // A goal never met: Stop ends its turn and leaves it; pause keeps the
      // next message's turn alone; clear ends it.
      await manager.setGoal({
        sessionId,
        commandId: 'endless',
        objective:
          'You have replied with the number 1000. Each turn, reply with only the next number, starting at 1.',
        ...budget
      })
      // Goal turns follow each other within milliseconds: a Stop that
      // finds none running tries again on the next.
      let stopped = false
      for (let attempt = 0; attempt < 3 && !stopped; attempt++) {
        await running(manager, sessionId)
        stopped =
          (await manager.stop({ sessionId, commandId: `stop-${attempt}` })) ===
          'stopped'
      }
      assert.ok(stopped, 'Stop found no goal turn to stop')
      assert.ok(
        await quietAfter(
          manager,
          sessionId,
          await everything(manager, sessionId)
        ),
        'A turn started after Stop'
      )
      const view = await manager.getSession({ sessionId })
      assert.equal(view.goal?.status, 'active', JSON.stringify(view.goal))
      assert.equal(view.activeTurnId, null)
      const paused = await manager.pauseGoal({ sessionId, commandId: 'pause' })
      assert.equal(paused.goal?.status, 'paused')
      const ended = count(
        await everything(manager, sessionId),
        'turn.completed'
      )
      await manager.send({
        sessionId,
        commandId: 'after',
        prompt: noTools('Reply with only OK.'),
        queue: false
      })
      await until(
        manager,
        sessionId,
        all => count(all, 'turn.completed') > ended
      )
      assert.ok(
        await quietAfter(
          manager,
          sessionId,
          await everything(manager, sessionId)
        ),
        'A turn started after a message while the goal was paused'
      )
      await manager.clearGoal({ sessionId, commandId: 'clear-endless' })
      await until(manager, sessionId, all =>
        all.some(entry => entry.type === 'goal.cleared')
      )
      assert.equal((await manager.getSession({ sessionId })).goal, null)
    }
    process.send?.({
      type: 'observed',
      name: 'goal',
      value: JSON.stringify(set.goal?.vendorStatus ?? null)
    })
  } finally {
    await manager.close()
  }
}
