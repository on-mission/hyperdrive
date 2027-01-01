import { unreadModelName } from '../../events/model-name.js'
import type { LogEntry } from '../../events/schema.js'
import { TurnId } from '../../events/turn-id.js'
import { entry } from './history-fixture.js'

/**
 * A seeded log mixing everything the builder attributes across turns. A late
 * entry names one of the newest `reach` turns or messages.
 */
export const generated = (
  seed: number,
  steps = 140,
  reach = Infinity
): LogEntry[] => {
  let state = seed
  const random = () => {
    state = (state + 0x6d2b79f5) | 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  const pick = <T>(items: readonly T[]): T =>
    items[Math.floor(random() * items.length)]!
  const log: LogEntry[] = []
  let n = 0
  const add = (body: Record<string, unknown>) =>
    log.push(entry(`e${++n}`, body))
  let vendor = 0
  let active: string | null = null
  let activeTagged = true
  const vendorIds: string[] = []
  const messageIds: string[] = []
  const openTools: string[] = []
  const approvals: string[] = []
  let binding = 0
  let turnsStarted = 0
  const turnTag = () =>
    active !== null && activeTagged && random() < 0.7 ? { turnId: active } : {}
  for (let step = 0; step < steps; step++) {
    const roll = random()
    if (active === null) {
      if (roll < 0.35) {
        const messageId = `m${messageIds.length + 1}`
        messageIds.push(messageId)
        add({
          type: 'message.user',
          messageId,
          text: `ask ${messageId}`,
          steer: false,
          ...(random() < 0.15
            ? {
                batchId: `b${n}`,
                // A batch message written with its turn binds at once.
                ...(vendorIds.length > 0 && random() < 0.5
                  ? { turnId: pick(vendorIds.slice(-reach)) }
                  : {})
              }
            : {})
        })
      } else if (roll < 0.7) {
        vendor++
        turnsStarted++
        active = `vendor-${vendor}`
        vendorIds.push(active)
        activeTagged = random() < 0.8
        add({
          type: 'turn.started',
          ...(activeTagged ? { turnId: active } : {})
        })
      } else if (roll < 0.8 && messageIds.length > 0)
        add({
          type: 'message.resolved',
          messageId: pick(messageIds.slice(-reach)),
          outcome: 'delivered',
          ...(vendorIds.length > 0 && random() < 0.5
            ? { turnId: pick(vendorIds.slice(-reach)) }
            : {})
        })
      else if (roll < 0.88 && vendorIds.length > 0)
        add({
          type: 'text.completed',
          turnId: pick(vendorIds.slice(-reach)),
          text: 'late'
        })
      else if (roll < 0.94)
        add({
          type: 'notice',
          ...(random() < 0.5 ? { kind: 'turn-summary' } : {}),
          message: `between ${n}`
        })
      else {
        const from = `binding-${binding}`
        binding++
        const to = `binding-${binding}`
        const kind = random()
        // Earlier turns and entries, from anywhere before: a cut on both
        // sides of any checkpoint.
        const first = 1 + Math.floor(random() * Math.max(1, turnsStarted))
        const last = Math.min(
          Math.max(first, turnsStarted),
          first + Math.floor(random() * 3)
        )
        const turnIds = Array.from({ length: last - first + 1 }, (_, i) =>
          TurnId.nth(first + i)
        )
        const eventIds = log.filter(() => random() < 0.15).map(item => item.id)
        if (kind < 0.2)
          add({
            type: 'session.rebound',
            fromBindingId: from,
            toBindingId: to,
            hostTools: [],
            handoff: null
          })
        else if (kind < 0.35)
          add({
            type: 'session.forked',
            from: {
              sessionId: 'session-0',
              bindingId: from,
              throughTurn: null,
              ephemeral: false
            }
          })
        else if (kind < 0.5)
          add({
            type: 'session.switched',
            from: {
              bindingId: from,
              provider: 'one',
              model: 'model-one',
              seenThrough: null
            },
            to: {
              bindingId: to,
              provider: 'two',
              model: 'model-two',
              settings: {},
              resumed: false
            },
            mode: 'full',
            turns: { first: null, last: null },
            attachments: [],
            forkSummary: 'unsupported',
            handoff: ''
          })
        else if (kind < 0.8 && turnsStarted > 0)
          add({
            type: 'session.compacted',
            compactionId: `compaction-${n}`,
            direction: 'up',
            pivotTurn: TurnId.nth(last + 1),
            collapsedTurns: { from: turnIds[0], to: turnIds.at(-1) },
            collapsedTurnIds: turnIds,
            collapsedEventIds: eventIds,
            summary: `summary ${n}`,
            composedText: `composed ${n}`,
            handoff: '',
            userMessages: [],
            filesChanged: [],
            transcriptPath: null,
            fromBindingId: from,
            toBindingId: to,
            nativePrefix: false
          })
        else if (turnsStarted > 0)
          add({
            type: 'session.restored',
            restorationId: `restore-${n}`,
            pivotTurn: TurnId.nth(first),
            keptTurnIds: [],
            discardedTurns: { from: turnIds[0], to: turnIds.at(-1) },
            discardedTurnIds: turnIds,
            discardedEventIds: eventIds,
            restoredMessageText: '',
            handoff: null,
            fromBindingId: from,
            toBindingId: to,
            nativePrefix: false
          })
      }
      continue
    }
    if (!activeTagged && random() < 0.2) {
      activeTagged = true
      add({ type: 'notice', turnId: active, message: `tagged ${n}` })
    } else if (roll < 0.18)
      add({
        type: 'text.completed',
        ...turnTag(),
        text: `answer ${n}`,
        ...(random() < 0.15 ? { helperId: 'helper-1' } : {})
      })
    else if (roll < 0.3) {
      const toolCallId = `call-${n}`
      openTools.push(toolCallId)
      add({
        type: 'tool.started',
        ...turnTag(),
        toolCallId,
        name: 'shell',
        input: '{}',
        kind: 'command'
      })
    } else if (roll < 0.4 && openTools.length > 0)
      add({
        type: 'tool.completed',
        ...turnTag(),
        toolCallId: openTools.splice(
          Math.floor(random() * openTools.length),
          1
        )[0],
        output: '',
        status: 'completed'
      })
    else if (roll < 0.47) {
      const messageId = `m${messageIds.length + 1}`
      messageIds.push(messageId)
      add({
        type: 'message.user',
        messageId,
        text: `steer ${messageId}`,
        steer: random() < 0.6,
        ...turnTag()
      })
    } else if (roll < 0.53 && messageIds.length > 0)
      add({
        type: 'message.resolved',
        messageId: pick(messageIds.slice(-reach)),
        outcome: 'delivered',
        ...turnTag()
      })
    else if (roll < 0.58)
      add({
        type: 'question',
        ...turnTag(),
        questionId: `q${n}`,
        questions: [
          {
            id: '1',
            text: 'Which?',
            options: [],
            multiSelect: false,
            allowsText: true
          }
        ],
        request: null
      })
    else if (roll < 0.63) {
      const approvalId = `a${n}`
      approvals.push(approvalId)
      add({
        type: 'approval.requested',
        ...turnTag(),
        approvalId,
        subject: { kind: 'other', title: 'Allow?' },
        choices: []
      })
    } else if (roll < 0.67 && approvals.length > 0)
      add({
        type: 'command',
        commandId: `c${n}`,
        state: 'intent',
        command: 'approve',
        approvalId: pick(approvals),
        choiceId: 'yes'
      })
    else if (roll < 0.71 && approvals.length > 0)
      add({
        type: 'approval.resolved',
        ...turnTag(),
        approvalId: pick(approvals),
        outcome: 'approved',
        choiceId: 'yes'
      })
    else if (roll < 0.76 && vendorIds.length > 1)
      add({
        type: 'text.completed',
        turnId: pick(vendorIds.slice(-reach)),
        text: 'late'
      })
    else if (roll < 0.9) {
      add({ type: 'turn.completed', ...turnTag(), outcome: 'completed' })
      active = null
      openTools.length = 0
    } else if (roll < 0.94)
      add({ type: 'notice', ...turnTag(), message: `inside ${n}` })
    else if (roll < 0.97 && activeTagged)
      add({
        type: 'usage',
        turnId: active,
        model: `model-${n}`,
        modelName: unreadModelName(`model-${n}`),
        tokens: {
          input: 1,
          output: 1,
          total: 2,
          cachedRead: 0,
          cacheCreation: 0,
          reasoning: 0
        },
        cost: { source: 'vendor', usd: 0 },
        context: { used: null, limit: null }
      })
    else
      add({
        type: 'notice',
        kind: 'turn-summary',
        ...turnTag(),
        message: `summary ${n}`
      })
  }
  return log
}
