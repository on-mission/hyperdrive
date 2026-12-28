import { describe, expect, it } from 'vitest'
import { createWorkerFraming } from '../worker-framing.js'

describe('Cursor worker NDJSON framing', () => {
  it('decodes arbitrary byte boundaries, including split UTF-8 and CRLF', () => {
    const received: string[] = []
    const framing = createWorkerFraming(line => received.push(line))
    const bytes = Buffer.from('{"text":"雪"}\r\n{"id":2}\n')
    for (const byte of bytes) framing.push(Uint8Array.of(byte))
    framing.end()
    expect(received).toEqual(['{"text":"雪"}', '{"id":2}'])
  })

  it('delivers several lines per chunk and the final unterminated line', () => {
    const received: string[] = []
    const framing = createWorkerFraming(line => received.push(line))
    framing.push(Buffer.from('one\ntwo\nthree'))
    expect(received).toEqual(['one', 'two'])
    framing.end()
    expect(received).toEqual(['one', 'two', 'three'])
  })
})
