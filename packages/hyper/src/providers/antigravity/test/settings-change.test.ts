import { expect, test } from 'vitest'
import type { SessionId } from '../../../events/values.js'
import type {
  ConnectionId,
  Incarnation,
  RecordEntry
} from '../../../keeper/record.js'
import type { FoldContext, FoldOutput, Provider } from '../../contract.js'
import { antigravity, type Body } from '../index.js'

/**
 * A settings change while a turn runs. The change is not settled until agy
 * answers it, so a host replaced in between replays it and sees the answer;
 * and when agy takes the model and refuses the mode, the change reports what
 * was really applied.
 */

const incarnation = 'settings-change' as Incarnation
const connection = 'stdio#0' as ConnectionId
const settings = {
  model: 'gemini-4-carbon',
  settings: {
    effort: 'medium',
    permission: 'accept-edits',
    interaction: 'default'
  }
}

type Step =
  | { kind: 'in' | 'out'; frame: unknown }
  | { kind: 'note'; record: unknown }

/** Folds steps, one record each, from `start`. */
const fold = (
  provider: Provider<unknown, Body>,
  start: unknown,
  steps: readonly Step[],
  first = 0
) => {
  let state = start
  const out: FoldOutput<Body>[] = []
  steps.forEach((step, index) => {
    const seq = first + index
    const entry: RecordEntry =
      step.kind === 'note'
        ? ({
            kind: 'note',
            opId: `note/${seq}`,
            bytes: Buffer.from(JSON.stringify(step.record)),
            stamp: { seq, wallMs: seq * 1000, monoMs: seq, formatVersion: 1 }
          } as RecordEntry)
        : {
            kind: 'bytes',
            dir: step.kind,
            connection,
            opId: null,
            bytes: Buffer.from(`${JSON.stringify(step.frame)}\n`),
            stamp: { seq, wallMs: seq * 1000, monoMs: seq, formatVersion: 1 }
          }
    const ctx: FoldContext = {
      incarnation,
      startByte: 0,
      anchorAt: byteOffset => ({
        incarnation,
        connection: entry.kind === 'note' ? 'note' : connection,
        dir:
          entry.kind === 'note'
            ? 'note'
            : step.kind === 'note'
              ? 'in'
              : step.kind,
        seq,
        byteOffset
      })
    }
    const next = provider.agent.fold.apply(state as never, entry, ctx)
    state = next.state
    out.push(...(next.out as FoldOutput<Body>[]))
  })
  return { state, out }
}

/** A host replaced after the body was saved: it continues from that body. */
const continueFrom = (provider: Provider<unknown, Body>, body: Body) =>
  provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'continue',
    folder: '/tmp/antigravity-test',
    sessionId: 'live' as SessionId,
    incarnation,
    settings,
    tools: { tools: [], hash: '' },
    body
  }).state

const sent = (out: readonly FoldOutput<Body>[], actionId: string) => {
  const item = out.find(
    entry => entry.type === 'send' && entry.actionId === actionId
  )
  return item?.type === 'send'
    ? JSON.parse(Buffer.from(item.bytes).toString())
    : undefined
}

/** Ready on v1 with one turn p0 settled, so the body holds the earlier settings. */
const settledBefore = () => {
  const provider = antigravity({
    clientName: 'Hyper test'
  }) as unknown as Provider<unknown, Body>
  const start = provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'new',
    folder: '/tmp/antigravity-test',
    sessionId: 'live' as SessionId,
    incarnation,
    settings,
    tools: { tools: [], hash: '' }
  }).state
  const ready = fold(provider, start, [
    {
      kind: 'in',
      frame: {
        jsonrpc: '2.0',
        id: 'initialize',
        result: { agentInfo: { version: '1.6.0' } }
      }
    },
    {
      kind: 'in',
      frame: { jsonrpc: '2.0', id: 'session/new', result: { sessionId: 'v1' } }
    },
    {
      kind: 'in',
      frame: { jsonrpc: '2.0', id: 'session/set_model', result: {} }
    },
    {
      kind: 'in',
      frame: { jsonrpc: '2.0', id: 'session/set_mode', result: {} }
    },
    {
      kind: 'out',
      frame: {
        jsonrpc: '2.0',
        id: 'command/p0/0',
        method: 'session/prompt',
        params: {}
      }
    },
    {
      kind: 'in',
      frame: {
        jsonrpc: '2.0',
        id: 'command/p0/0',
        result: { stopReason: 'end_turn' }
      }
    }
  ])
  const settledEnd = ready.out.find(
    item => item.type === 'turn-ended' && (item as { settled: boolean }).settled
  ) as unknown as {
    body: Body
    replayFrom: { seq: number; byteOffset: number }
  }
  return {
    provider,
    ready,
    body: settledEnd.body,
    replayFrom: settledEnd.replayFrom
  }
}

const change = (commandId: string, next: Record<string, unknown>): Step => ({
  kind: 'note',
  record: {
    type: 'command-note',
    commandId,
    note: { type: 'antigravity-settings', settings: { ...settings, ...next } }
  }
})

test('a change unanswered when its turn ends does not settle that turn; the next turn settles with the new model in effect, even after a host is replaced mid-turn', () => {
  const { provider, body } = settledBefore()
  const turnOne: Step[] = [
    {
      kind: 'out',
      frame: {
        jsonrpc: '2.0',
        id: 'command/p1/0',
        method: 'session/prompt',
        params: {}
      }
    },
    change('c1', {
      model: 'gemini-4-carbon',
      settings: {
        effort: 'low',
        permission: 'accept-edits',
        interaction: 'default'
      }
    }),
    {
      kind: 'in',
      frame: {
        jsonrpc: '2.0',
        id: 'command/p1/0',
        result: { stopReason: 'end_turn' }
      }
    }
  ]
  const turnTwo: Step[] = [
    {
      kind: 'out',
      frame: {
        jsonrpc: '2.0',
        id: 'command/p2/0',
        method: 'session/prompt',
        params: {}
      }
    },
    {
      kind: 'in',
      frame: { jsonrpc: '2.0', id: 'settings/c1/model', result: {} }
    },
    {
      kind: 'in',
      frame: {
        jsonrpc: '2.0',
        id: 'command/p2/0',
        result: { stopReason: 'end_turn' }
      }
    }
  ]
  const record = [...turnOne, ...turnTwo]
  // Turn one ends unsettled: agy has not answered the change yet.
  const ended = fold(provider, continueFrom(provider, body), turnOne)
  expect(ended.out.filter(item => item.type === 'turn-ended')).toEqual([
    { type: 'turn-ended', turnId: 'p1', settled: false }
  ])
  // Host replaced mid-turn-two: a fold from the last settled body replays all of it, and turn two finishes once.
  const replayed = fold(provider, continueFrom(provider, body), record)
  const answers = replayed.out.filter(item => item.type === 'settings-result')
  expect(answers).toHaveLength(1)
  expect(answers[0]).toMatchObject({
    commandId: 'c1',
    result: { kind: 'applied', reported: { settings: { effort: 'low' } } }
  })
  const settled = replayed.out.filter(
    item => item.type === 'turn-ended' && (item as { settled: boolean }).settled
  )
  expect(settled).toHaveLength(1)
  expect(settled[0]).toMatchObject({ turnId: 'p2', settled: true })
  expect(
    (
      (settled[0] as unknown as { body: Body }).body.settings as Record<
        string,
        unknown
      >
    )['settings']
  ).toMatchObject({ effort: 'low' })
  // The replay re-declares the model send; the keeper writes it once, by its id.
  expect(sent(replayed.out, 'settings/c1/model')).toMatchObject({
    method: 'session/set_model'
  })
})

test('when agy takes the model and refuses the mode, the change reports the model it applied and keeps the rest', () => {
  const { provider, ready } = settledBefore()
  const steps: Step[] = [
    change('c2', {
      model: 'gemini-4-carbon',
      settings: { effort: 'low', permission: 'supervised', interaction: 'plan' }
    }),
    {
      kind: 'in',
      frame: { jsonrpc: '2.0', id: 'settings/c2/model', result: {} }
    },
    {
      kind: 'in',
      frame: {
        jsonrpc: '2.0',
        id: 'settings/c2/mode',
        error: { code: -32602, message: 'Mode plan is not available.' }
      }
    }
  ]
  const run = fold(provider, ready.state, steps, 100)
  const answers = run.out.filter(item => item.type === 'settings-result')
  expect(answers).toEqual([
    {
      type: 'settings-result',
      result: {
        kind: 'applied',
        reported: {
          model: 'gemini-4-carbon',
          settings: {
            effort: 'low',
            permission: 'accept-edits',
            interaction: 'default'
          }
        }
      }
    },
    {
      type: 'settings-result',
      commandId: 'c2',
      result: {
        kind: 'refused',
        error: { code: -32602, message: 'Mode plan is not available.' },
        failure: {
          code: 'antigravity-settings-refused',
          detail: { vendorCode: -32602 },
          kind: 'other',
          provider: 'antigravity',
          sessionId: 'live',
          vendorCode: -32602,
          message: 'Mode plan is not available.',
          raw: { code: -32602, message: 'Mode plan is not available.' }
        }
      }
    }
  ])
  expect(sent(run.out, 'settings/c2/mode')).toMatchObject({
    params: { modeId: 'plan' }
  })
})

test('a model refusal applies nothing and reports the refusal', () => {
  const { provider, ready } = settledBefore()
  const run = fold(
    provider,
    ready.state,
    [
      change('c3', {
        model: 'gemini-4-carbon',
        settings: {
          effort: 'high',
          permission: 'accept-edits',
          interaction: 'default'
        }
      }),
      {
        kind: 'in',
        frame: {
          jsonrpc: '2.0',
          id: 'settings/c3/model',
          error: { code: -32602, message: 'No such model.' }
        }
      }
    ],
    100
  )
  expect(run.out.filter(item => item.type === 'settings-result')).toEqual([
    {
      type: 'settings-result',
      commandId: 'c3',
      result: {
        kind: 'refused',
        error: { code: -32602, message: 'No such model.' },
        failure: {
          code: 'antigravity-settings-refused',
          detail: { vendorCode: -32602 },
          kind: 'other',
          provider: 'antigravity',
          sessionId: 'live',
          vendorCode: -32602,
          message: 'No such model.',
          raw: { code: -32602, message: 'No such model.' }
        }
      }
    }
  ])
})
