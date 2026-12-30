import { expect, test } from 'vitest'
import type { SessionId } from '../../events/values.js'
import { incarnation } from '../../test/fake-keeper.js'
import { antigravity } from '../antigravity/index.js'
import { claude } from '../claude/index.js'
import { codex } from '../codex/index.js'
import { cursor } from '../cursor/index.js'
import { grok } from '../grok-cli/index.js'
import { imageMediaType } from '../image.js'

const start = {
  nodeBinary: process.execPath,
  mode: 'new' as const,
  folder: '/work',
  sessionId: 'session' as SessionId,
  incarnation,
  settings: { model: 'model' },
  tools: { hash: '', tools: [] }
}
const images = [{ data: 'aGVsbG8=', mediaType: 'image/png' }]
const frame = (writes: unknown) => {
  if (!Array.isArray(writes) || !writes[0] || !('bytes' in writes[0]))
    throw new Error('prompt not encoded')
  return JSON.parse(Buffer.from(writes[0].bytes).toString())
}

test('each provider encodes the image in its own prompt format', () => {
  const a = antigravity({ clientName: 'Hyper' })
  const agy = a.agent.fold.initial(start).state
  agy.ready = true
  agy.vendorSessionId = 'v'
  expect(
    frame(a.agent.driver.encode(agy, { type: 'prompt', text: '', images }, 'a'))
      .params.prompt
  ).toEqual([{ type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' }])
  agy.turn = 'turn'
  expect(
    frame(
      a.agent.driver.encode(agy, { type: 'steer', text: 'next', images }, 'as')
    ).params.prompt[1]
  ).toEqual({ type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' })

  const g = grok({ clientName: 'test' })
  const gs = g.agent.fold.initial(start).state
  gs.sessionId = 'v'
  expect(
    frame(g.agent.driver.encode(gs, { type: 'prompt', text: '', images }, 'g'))
      .params.prompt
  ).toEqual([{ type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' }])

  const c = codex({ clientName: 'Hyper' })
  const cs = c.agent.fold.initial(start).state
  cs.thread = 'v'
  const input = frame(
    c.agent.driver.encode(
      cs,
      {
        type: 'prompt',
        text: '',
        images: [{ path: '/work/image.png' }, ...images]
      },
      'c'
    )
  ).params.input
  expect(input).toEqual([
    { type: 'localImage', path: '/work/image.png' },
    { type: 'image', url: 'data:image/png;base64,aGVsbG8=' }
  ])
  cs.turn = 'turn'
  expect(
    frame(c.agent.driver.encode(cs, { type: 'steer', text: '', images }, 'cs'))
      .params.input
  ).toEqual([{ type: 'image', url: 'data:image/png;base64,aGVsbG8=' }])

  const cl = claude({ clientName: 'Hyper' })
  const cls = cl.agent.fold.initial(start).state
  cls.ready = true
  cls.session = 'v'
  expect(
    frame(
      cl.agent.driver.encode(cls, { type: 'prompt', text: '', images }, 'cl')
    ).message.message.content
  ).toEqual([
    {
      type: 'image',
      source: { type: 'base64', media_type: 'image/png', data: 'aGVsbG8=' }
    }
  ])
  cls.turn = 'turn'
  expect(
    frame(
      cl.agent.driver.encode(cls, { type: 'steer', text: '', images }, 'cls')
    ).message.message.content
  ).toEqual([
    {
      type: 'image',
      source: { type: 'base64', media_type: 'image/png', data: 'aGVsbG8=' }
    }
  ])

  const cu = cursor({ clientName: 'Hyper' })
  const cus = cu.agent.fold.initial(start).state
  cus.opened = true
  expect(
    frame(
      cu.agent.driver.encode(cus, { type: 'prompt', text: '', images }, 'cu')
    ).images
  ).toEqual([{ data: 'aGVsbG8=', mimeType: 'image/png' }])
  expect(imageMediaType({ path: '/work/photo.JPEG' })).toBe('image/jpeg')
  expect(imageMediaType({ path: '/work/unknown' })).toBe(
    'application/octet-stream'
  )
})
