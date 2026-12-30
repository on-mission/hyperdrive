import { readFileSync } from 'node:fs'
import { expect, test } from 'vitest'
import type { SessionId } from '../../../events/values.js'
import type { MessageAnchor } from '../../../keeper/record.js'
import { FakeKeeper, incarnation, stdio } from '../../../test/fake-keeper.js'
import { claude } from '../index.js'

test('an unstamped wake before the next prompt starts cannot consume its turn', () => {
  const fixture = JSON.parse(
    readFileSync(new URL('./fixtures/late-wake.json', import.meta.url), 'utf8')
  ) as { frames: { dir: 'in' | 'out'; frame: unknown }[] }
  const wakeAnswer = fixture.frames.findIndex(({ frame }) => {
    const value = frame as {
      message?: { type?: string; message?: { id?: string } }
    }
    return (
      value.message?.type === 'assistant' &&
      value.message.message?.id === 'wake'
    )
  })
  fixture.frames.splice(
    wakeAnswer,
    0,
    {
      dir: 'in',
      frame: {
        kind: 'message',
        message: {
          type: 'stream_event',
          api_message_id: 'wake',
          event: {
            type: 'content_block_start',
            index: 0,
            content_block: { type: 'text', text: '' }
          }
        }
      }
    },
    {
      dir: 'in',
      frame: {
        kind: 'message',
        message: {
          type: 'stream_event',
          api_message_id: 'wake',
          event: {
            type: 'content_block_delta',
            index: 0,
            delta: {
              type: 'text_delta',
              text: 'The background command finished with exit code 0.'
            }
          }
        }
      }
    }
  )
  const bundle = claude({ clientName: 'Hyper' }),
    keeper = new FakeKeeper()
  const state = bundle.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'new',
    folder: '/',
    sessionId: 'session' as SessionId,
    incarnation,
    settings: {},
    tools: { hash: '', tools: [] }
  }).state
  const outputs = fixture.frames.flatMap(({ dir, frame }) => {
    keeper.inbound(`${JSON.stringify(frame)}\n`)
    const last = keeper.record.at(-1)
    if (last?.kind !== 'bytes') throw Error('missing entry')
    const entry = { ...last, dir }
    return bundle.agent.fold.apply(state, entry, {
      incarnation,
      startByte: 0,
      anchorAt: byteOffset =>
        ({
          incarnation,
          connection: stdio,
          dir,
          seq: entry.stamp.seq,
          byteOffset
        }) satisfies MessageAnchor
    }).out
  })
  const events = outputs.flatMap(o =>
    o.type === 'event' || o.type === 'final' ? [o.event] : []
  )
  expect(events).toContainEqual(
    expect.objectContaining({
      type: 'text.completed',
      turnId: 'second',
      text: expect.stringContaining('background command finished')
    })
  )
  expect(events).toContainEqual(
    expect.objectContaining({
      type: 'text.delta',
      turnId: 'second',
      text: 'The background command finished with exit code 0.'
    })
  )
  expect(
    events.filter(
      e =>
        e.type === 'usage' &&
        e['turnId'] === 'second' &&
        JSON.stringify(e['tokens']).includes('"output":201')
    )
  ).toHaveLength(1)
  expect(events).toContainEqual(
    expect.objectContaining({
      type: 'text.completed',
      turnId: 'second',
      text: 'SECOND'
    })
  )
  expect(
    events.filter(e => e.type === 'turn.completed' && e['turnId'] === 'second')
  ).toHaveLength(1)
})

test('stamps start ordinary prompts without lifecycle and a prior stamped result stays with its turn on replay', () => {
  const fixture = JSON.parse(
    readFileSync(new URL('./fixtures/late-wake.json', import.meta.url), 'utf8')
  ) as { frames: { dir: 'in' | 'out'; frame: Record<string, unknown> }[] }
  const frames = fixture.frames.filter(({ frame }) => {
    const m = frame['message'] as Record<string, unknown> | undefined
    return !(m?.['type'] === 'command_lifecycle' && m['state'] === 'started')
  })
  const answer = frames.findIndex(
    ({ frame }) =>
      (frame['message'] as Record<string, unknown> | undefined)?.[
        'api_message_id'
      ] === 'answer'
  )
  frames.splice(
    answer + 1,
    0,
    {
      dir: 'in',
      frame: {
        kind: 'message',
        message: {
          type: 'assistant',
          user_message_uuids: ['first'],
          message: { id: 'late', content: [{ type: 'text', text: 'OLD' }] }
        }
      }
    },
    {
      dir: 'in',
      frame: {
        kind: 'message',
        message: {
          type: 'result',
          subtype: 'success',
          is_error: false,
          user_message_uuids: ['first'],
          result: 'OLD'
        }
      }
    }
  )
  const run = () => {
    const bundle = claude({ clientName: 'Hyper' }),
      keeper = new FakeKeeper()
    const state = bundle.agent.fold.initial({
      nodeBinary: process.execPath,
      mode: 'new',
      folder: '/',
      sessionId: 'session' as SessionId,
      incarnation,
      settings: {},
      tools: { hash: '', tools: [] }
    }).state
    return frames.flatMap(({ dir, frame }) => {
      keeper.inbound(`${JSON.stringify(frame)}\n`)
      const last = keeper.record.at(-1)
      if (last?.kind !== 'bytes') throw Error('missing entry')
      const entry = { ...last, dir }
      return bundle.agent.fold.apply(state, entry, {
        incarnation,
        startByte: 0,
        anchorAt: byteOffset =>
          ({
            incarnation,
            connection: stdio,
            dir,
            seq: entry.stamp.seq,
            byteOffset
          }) satisfies MessageAnchor
      }).out
    })
  }
  const first = run()
  expect(run()).toEqual(first)
  const events = first.flatMap(o =>
    o.type === 'event' || o.type === 'final' ? [o.event] : []
  )
  expect(
    events.filter(e => e.type === 'turn.completed').map(e => e['turnId'])
  ).toEqual(['first', 'second'])
  expect(events).toContainEqual(
    expect.objectContaining({
      type: 'usage',
      turnId: 'second',
      tokens: expect.objectContaining({ output: 201 })
    })
  )
  expect(events).toContainEqual(
    expect.objectContaining({ type: 'notice', turnId: 'first', message: 'OLD' })
  )
  expect(events).toContainEqual(
    expect.objectContaining({
      type: 'text.completed',
      turnId: 'second',
      text: 'SECOND'
    })
  )
})
