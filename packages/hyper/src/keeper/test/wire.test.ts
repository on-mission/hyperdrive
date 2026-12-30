import { Readable } from 'node:stream'
import { expect, test } from 'vitest'
import type { Reply, Request, SpawnInput } from '../protocol.gen.js'
import {
  decodeKeeperFrames,
  encodeKeeperFrame,
  encodeKeeperSpawnFrame
} from '../wire.js'

test('wire framing preserves raw bytes across fragmented and coalesced frames', async () => {
  const write: Request = {
    type: 'write',
    epoch: 2,
    connection: 'stdio#0',
    opId: 'write-1',
    bytes: Buffer.from([0, 255, 10])
  }
  const entry: Reply = {
    type: 'watch',
    item: {
      type: 'entry',
      entry: {
        kind: 'note',
        opId: 'note-1',
        stamp: { seq: 1, formatVersion: 1, wallMs: 2, monoMs: 3 },
        bytes: Buffer.alloc(0)
      }
    }
  }
  const frame = Buffer.concat(encodeKeeperFrame(write))
  const headerEnd = 8 + frame.readUInt32BE(4)
  expect(frame.readUInt32BE(0)).toBe(frame.length - 4)
  expect(JSON.parse(frame.toString('utf8', 8, headerEnd))).toEqual({
    ...write,
    bytes: null
  })
  expect(frame.subarray(headerEnd)).toEqual(write.bytes)
  const input = Readable.from([
    frame.subarray(0, 1),
    frame.subarray(1, 6),
    frame.subarray(6, frame.length - 1),
    Buffer.concat([
      frame.subarray(-1),
      ...encodeKeeperFrame(entry),
      ...encodeKeeperFrame({ type: 'ok' })
    ])
  ])
  const decoded = []
  for await (const value of decodeKeeperFrames(input)) decoded.push(value)
  expect(decoded).toEqual([write, entry, { type: 'ok' }])
})

test('wire EOF rejects a truncated frame', async () => {
  const frame = Buffer.concat(encodeKeeperFrame({ type: 'ok' }))
  const reader = decodeKeeperFrames(Readable.from([frame.subarray(0, -1)]))
  await expect(reader.next()).rejects.toThrow('Truncated Keeper frame.')
})

test('dedicated spawn encoding exceeds 64 KiB while ordinary frames remain capped', async () => {
  const spawn: SpawnInput = {
    formatVersion: 1,
    launch: {
      command: '/agent',
      args: [],
      env: { LARGE: 'x'.repeat(200_000) },
      cwd: '/',
      channels: [{ type: 'stdio', id: 'stdio' }]
    },
    incarnation: 'case',
    sessionDirectory: '/session',
    socketRoot: '/socket',
    diagnosticLog: '/diagnostic.log',
    recordCapBytes: null
  }
  const spawnFrame = Buffer.concat(encodeKeeperSpawnFrame(spawn))
  const spawnHeaderLength = spawnFrame.readUInt32BE(4)
  expect(spawnHeaderLength).toBeGreaterThan(65_536)
  expect(JSON.parse(spawnFrame.toString('utf8', 8, 8 + spawnHeaderLength))).toEqual(
    spawn
  )

  const ordinary: Request = {
    type: 'note',
    epoch: 1,
    opId: 'x'.repeat(65_536),
    bytes: Buffer.alloc(0)
  }
  expect(() => encodeKeeperFrame(ordinary)).toThrow(
    'Keeper header is too large.'
  )
  const header = Buffer.from(JSON.stringify({ ...ordinary, bytes: null }))
  const ordinaryFrame = Buffer.alloc(8 + header.length)
  ordinaryFrame.writeUInt32BE(4 + header.length, 0)
  ordinaryFrame.writeUInt32BE(header.length, 4)
  header.copy(ordinaryFrame, 8)
  await expect(
    decodeKeeperFrames(Readable.from([ordinaryFrame])).next()
  ).rejects.toThrow('Invalid Keeper header length.')
})
