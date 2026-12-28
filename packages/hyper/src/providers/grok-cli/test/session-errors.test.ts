import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, inject, test, vi } from 'vitest'
import { createSessionManager, type SharedEntry } from '../../../index.js'
import { grok } from '../index.js'

const keeperBinary = inject('hyperKeeperBinary')

test.skipIf(keeperBinary === null)(
  'the public turn preserves Grok’s billing limit error',
  async () => {
    const folder = await mkdtemp(join(tmpdir(), 'hyper-grok-turn-'))
    const executable = join(folder, 'grok')
    const dataDirectory = join(folder, 'data')
    await writeFile(
      executable,
      `#!${process.execPath}
const lines = require('node:readline').createInterface({ input: process.stdin })
lines.on('line', line => {
  const request = JSON.parse(line)
  if (!Object.hasOwn(request, 'id')) return
  const reply = { jsonrpc: '2.0', id: request.id }
  switch (request.method) {
    case 'initialize':
      reply.result = { protocolVersion: 1 }
      break
    case 'session/new':
      reply.result = { sessionId: 'fixture' }
      break
    case 'session/prompt':
      reply.error = { code: -32603, message: 'Internal error',
        data: { http_status: 402, message: 'Credits exhausted.' } }
      break
    default:
      reply.result = {}
  }
  console.log(JSON.stringify(reply))
})
`,
      { mode: 0o700 }
    )
    // Supply the known model to exercise the harness turn independently of the catalogue.
    const { models: _models, ...provider } = grok({
      clientName: 'test',
      dataDirectory,
      executable
    })
    const manager = await createSessionManager({
      dataDirectory,
      providers: [provider],
      ...(keeperBinary === null ? {} : { keeperBinary })
    })
    try {
      const { sessionId } = await manager.startSession({
        provider: 'grok-cli',
        folder,
        model: 'grok-4.7',
        text: 'Hello'
      })
      await vi.waitFor(async () => {
        const entries: SharedEntry[] = []
        await manager.read({ sessionId }, entry => {
          entries.push(entry)
        })
        expect(entries).toContainEqual(
          expect.objectContaining({
            type: 'turn.completed',
            outcome: 'failed',
            failure: {
              kind: 'limit-reached',
              message: 'Internal error: Credits exhausted.',
              resetsAt: null,
              vendorCode: -32603,
              provider: 'grok-cli',
              sessionId,
              turnId: expect.any(String),
              raw: {
                code: -32603,
                message: 'Internal error',
                data: { http_status: 402, message: 'Credits exhausted.' }
              }
            }
          })
        )
      })
    } finally {
      await manager.close()
      await rm(folder, { recursive: true, force: true })
    }
  }
)
