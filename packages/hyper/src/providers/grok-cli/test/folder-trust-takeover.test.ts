import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, inject, test, vi } from 'vitest'
import { createSessionManager, type SharedEntry } from '../../../index.js'
import { grok } from '../index.js'

const keeperBinary = inject('hyperKeeperBinary')

test.skipIf(keeperBinary === null)(
  'an unanswered folder-trust question survives a takeover and can be answered after it',
  async () => {
    const folder = await mkdtemp(join(tmpdir(), 'hyper-grok-trust-takeover-'))
    const executable = join(folder, 'grok')
    const dataDirectory = join(folder, 'data')
    const stdinLog = join(folder, 'stdin.jsonl')
    // A stand-in Grok: it asks its trust question while the session opens,
    // as Grok 1.0.116 does, and carries on without waiting for the answer.
    await writeFile(
      executable,
      `#!${process.execPath}
const { appendFileSync } = require('node:fs')
const lines = require('node:readline').createInterface({ input: process.stdin })
const send = body => process.stdout.write(JSON.stringify(body) + '\\n')
lines.on('line', line => {
  appendFileSync(${JSON.stringify(stdinLog)}, line + '\\n')
  let request
  try { request = JSON.parse(line) } catch { return }
  if (!request.method) return
  if (request.method === 'initialize') {
    send({ jsonrpc: '2.0', id: request.id, result: { protocolVersion: 1 } })
    return
  }
  if (request.method === 'session/new' || request.method === 'session/resume') {
    send({ jsonrpc: '2.0', id: 'trust-1', method: '_x.ai/folder_trust/request',
      params: { sessionId: 'vendor-kept', cwd: ${JSON.stringify(folder)},
        workspace: ${JSON.stringify(folder)}, configKinds: ['skills'] } })
    send({ jsonrpc: '2.0', id: request.id, result: { sessionId: 'vendor-kept' } })
    return
  }
  if (request.method !== 'session/prompt') {
    send({ jsonrpc: '2.0', id: request.id, result: {} })
    return
  }
  send({ jsonrpc: '2.0', id: request.id, result: { stopReason: 'end_turn' } })
})
`,
      { mode: 0o700 }
    )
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
        text: 'Hello'
      })
      const read = async () => {
        const entries: SharedEntry[] = []
        await manager.read({ sessionId }, entry => {
          entries.push(entry)
        })
        return entries
      }
      // The first turn ends with the question still open.
      const approval = await vi.waitFor(async () => {
        const entries = await read()
        expect(entries).toContainEqual(
          expect.objectContaining({
            type: 'turn.completed',
            outcome: 'completed'
          })
        )
        const requested = entries.find(
          entry => entry.type === 'approval.requested'
        )
        if (requested?.type !== 'approval.requested')
          throw new Error('Waiting for the trust question.')
        return requested
      })
      expect(approval.blocking).toBe(false)
      expect(
        (await manager.getSession({ sessionId })).openNonBlockingApprovalIds
      ).toEqual([approval.approvalId])
      // Another manager takes the running agent over.
      await manager.detach()
      await manager.close()
      manager = await open()
      expect(
        (await manager.getSession({ sessionId })).openNonBlockingApprovalIds
      ).toEqual([approval.approvalId])
      expect(
        (await read()).filter(entry => entry.type === 'approval.resolved')
      ).toEqual([])
      await expect(
        manager.answerApproval({
          sessionId,
          approvalId: approval.approvalId,
          choiceId: 'decline',
          commandId: 'decline-trust'
        })
      ).resolves.toEqual({ outcome: 'declined' })
      await vi.waitFor(async () => {
        const answered = (await readFile(stdinLog, 'utf8'))
          .split('\n')
          .filter(line => line.length > 0)
          .some(line => {
            const message = JSON.parse(line) as {
              id?: unknown
              method?: unknown
              result?: { outcome?: unknown }
            }
            return (
              message.method === undefined &&
              message.id === 'trust-1' &&
              message.result?.outcome === 'declined'
            )
          })
        expect(answered).toBe(true)
      })
    } finally {
      await manager.close()
      await rm(folder, { recursive: true, force: true })
    }
  },
  30_000
)
