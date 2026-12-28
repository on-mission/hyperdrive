import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { rm } from 'node:fs/promises'
import { createServer, type Socket } from 'node:net'
import { expect, test } from 'vitest'
import {
  localListenAddress,
  localSocketRoot,
  prepareSocketRoot
} from '../../platform/host.js'
import { relayWithoutHalfClose } from '../tool-socket.js'

test('a reply after the relay input ends still arrives, and the relay ends when the server closes', async () => {
  const root = localSocketRoot(randomBytes(8).toString('hex'))
  await prepareSocketRoot(root)
  const address = localListenAddress(root, 'relay')
  const server = createServer()
  const connected = new Promise<Socket>(resolve => {
    server.once('connection', resolve)
  })
  server.listen(address)
  await once(server, 'listening')
  try {
    const relay = spawn(
      process.execPath,
      ['-e', relayWithoutHalfClose, address],
      { stdio: ['pipe', 'pipe', 'inherit'] }
    )
    let output = ''
    relay.stdout.on('data', chunk => {
      output += chunk.toString('utf8')
    })
    const peer = await connected
    const received = new Promise<string>(resolve => {
      peer.once('data', data => resolve(data.toString('utf8')))
    })
    relay.stdin.end('request\n')
    // The server hears the request but not an end: stdin ending kept the socket open.
    expect(await received).toBe('request\n')
    const peerEnded = new Promise<boolean>(resolve => {
      peer.once('end', () => resolve(true))
      setTimeout(() => resolve(false), 300)
    })
    expect(await peerEnded).toBe(false)
    peer.write('reply\n')
    while (!output.includes('reply')) await new Promise(r => setTimeout(r, 20))
    expect(output).toBe('reply\n')
    expect(relay.exitCode).toBeNull()
    peer.end()
    const [code] = await once(relay, 'exit')
    expect(code).toBe(0)
  } finally {
    server.close()
    await rm(root, { force: true, recursive: true }).catch(() => {})
  }
})
