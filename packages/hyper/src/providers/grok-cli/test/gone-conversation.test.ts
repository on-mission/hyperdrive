import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, inject, test, vi } from 'vitest'
import { createSessionManager, type SharedEntry } from '../../../index.js'
import { nodeStandIn } from '../../../test/node-stand-in.js'
import { grok } from '../index.js'

const keeperBinary = inject('hyperKeeperBinary')

const pathNotFound = {
  code: -32603,
  message: 'Path not found.',
  data: {
    detail: 'No such file or directory (os error 2)',
    code: 'FS_NOT_FOUND'
  }
}

test.skipIf(keeperBinary === null)(
  'a gone conversation reports the failure, keeps its id, and the next send asks again',
  async () => {
    const folder = await mkdtemp(join(tmpdir(), 'hyper-grok-gone-'))
    const dataDirectory = join(folder, 'data')
    const methods = join(folder, 'methods.txt')
    const executable = nodeStandIn(join(folder, 'grok'), {
      source: `const { appendFileSync } = require('node:fs')
const lines = require('node:readline').createInterface({ input: process.stdin })
const log = ${JSON.stringify(methods)}
const gone = ${JSON.stringify(pathNotFound)}
lines.on('line', line => {
  const request = JSON.parse(line)
  if (request.method) appendFileSync(log, request.method + '\\n')
  if (!Object.hasOwn(request, 'id')) return
  const reply = { jsonrpc: '2.0', id: request.id }
  switch (request.method) {
    case 'initialize':
      reply.result = { protocolVersion: 1 }
      break
    case 'session/new':
      reply.result = { sessionId: 'vendor-kept' }
      break
    case 'session/prompt':
      reply.result = { stopReason: 'end_turn' }
      break
    case 'session/resume':
      reply.error = gone
      break
    default:
      reply.result = {}
  }
  console.log(JSON.stringify(reply))
})
`
    })
    const { models: _models, ...provider } = grok({
      clientName: 'test',
      dataDirectory,
      executable
    })
    const open = () =>
      createSessionManager({
        dataDirectory,
        providers: [provider],
        ...(keeperBinary === null ? {} : { keeperBinary })
      })
    let manager = await open()
    try {
      const { sessionId } = await manager.startSession({
        provider: 'grok-cli',
        folder,
        model: 'grok-4.7',
        prompt: 'Hello'
      })
      const read = async () => {
        const entries: SharedEntry[] = []
        await manager.read({ sessionId, raw: true }, entry => {
          entries.push(entry)
        })
        return entries
      }
      await vi.waitFor(async () => {
        expect(await read()).toContainEqual(
          expect.objectContaining({
            type: 'turn.completed',
            outcome: 'completed'
          })
        )
      })
      const saved = (await manager.getSession({ sessionId })).vendorSessionId
      expect(saved).toBe('vendor-kept')
      await manager.close()
      manager = await open()
      const asked = async () =>
        (await readFile(methods, 'utf8'))
          .split('\n')
          .filter(line => line === 'session/resume').length
      const before = await asked()
      const send = (commandId: string) =>
        manager.send({ queue: false, sessionId, commandId, prompt: 'Again' })
      const failed = async (messageId: string, failure: object) => {
        await expect(send(messageId)).resolves.toBe('queued')
        await vi.waitFor(async () => {
          expect(await read()).toContainEqual(
            expect.objectContaining({
              type: 'message.resolved',
              messageId,
              outcome: 'failed',
              failure: expect.objectContaining(failure)
            })
          )
        })
      }
      await failed('again', {
        message: 'Path not found.',
        kind: 'conversation-missing',
        vendorCode: -32603,
        raw: {
          code: -32603,
          message: 'Path not found.',
          data: {
            detail: 'No such file or directory (os error 2)',
            code: 'FS_NOT_FOUND'
          }
        }
      })
      expect((await manager.getSession({ sessionId })).vendorSessionId).toBe(
        saved
      )
      const afterFirst = await asked()
      expect(afterFirst).toBeGreaterThan(before)
      await failed('later', {
        message: 'Path not found.'
      })
      expect(await asked()).toBeGreaterThan(afterFirst)
      const calls = (await readFile(methods, 'utf8')).split('\n')
      expect(calls.filter(line => line === 'session/new')).toEqual([
        'session/new'
      ])
    } finally {
      await manager.close()
      await rm(folder, { recursive: true, force: true })
    }
  },
  30_000
)
