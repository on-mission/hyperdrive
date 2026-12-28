import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, inject, test, vi } from 'vitest'
import { createSessionManager, type SharedEntry } from '../../../index.js'
import { grok } from '../index.js'

const keeperBinary = inject('hyperKeeperBinary')

test.skipIf(keeperBinary === null)(
  'a helper approval stays open after the turn ends and after a reattach',
  async () => {
    const folder = await mkdtemp(join(tmpdir(), 'hyper-grok-helper-approval-'))
    const executable = join(folder, 'grok')
    const dataDirectory = join(folder, 'data')
    const stdinLog = join(folder, 'stdin.jsonl')
    const asked = join(folder, 'asked')
    await writeFile(
      executable,
      `#!${process.execPath}
const { appendFileSync, existsSync, writeFileSync } = require('node:fs')
const lines = require('node:readline').createInterface({
  input: process.stdin
})
const stdinLog = ${JSON.stringify(stdinLog)}
const asked = ${JSON.stringify(asked)}
const send = body => {
  process.stdout.write(JSON.stringify(body) + '\\n')
}
lines.on('line', line => {
  appendFileSync(stdinLog, line + '\\n')
  let request
  try {
    request = JSON.parse(line)
  } catch {
    return
  }
  if (!request.method) return
  if (request.method === 'initialize') {
    send({ jsonrpc: '2.0', id: request.id, result: { protocolVersion: 1 } })
    return
  }
  if (
    request.method === 'session/new' ||
    request.method === 'session/resume'
  ) {
    send({
      jsonrpc: '2.0',
      id: request.id,
      result: { sessionId: 'vendor-kept' }
    })
    return
  }
  if (request.method !== 'session/prompt') {
    send({ jsonrpc: '2.0', id: request.id, result: {} })
    return
  }
  if (!existsSync(asked)) {
    writeFileSync(asked, '1')
    const sessionId =
      request.params && request.params.sessionId
        ? request.params.sessionId
        : 'vendor-kept'
    send({
      jsonrpc: '2.0',
      method: '_x.ai/session_notification',
      params: {
        sessionId,
        update: {
          sessionUpdate: 'subagent_spawned',
          child_session_id: 'helper-1',
          description: 'Ask'
        }
      }
    })
    send({
      jsonrpc: '2.0',
      id: 'ask-1',
      method: 'session/request_permission',
      params: {
        sessionId: 'helper-1',
        toolCall: {
          toolCallId: 't',
          title: 'run',
          kind: 'execute',
          rawInput: { command: 'true' }
        },
        options: [
          { optionId: 'allow', kind: 'allow_once', name: 'Allow once' }
        ]
      }
    })
  }
  send({
    jsonrpc: '2.0',
    id: request.id,
    result: { stopReason: 'end_turn' }
  })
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
        text: 'Ask the helper'
      })
      const read = async () => {
        const entries: SharedEntry[] = []
        await manager.read({ sessionId }, entry => {
          entries.push(entry)
        })
        return entries
      }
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
          throw new Error('Waiting for the helper approval.')
        return requested
      })
      expect(approval.helperId).toBe('helper-1')
      expect(approval.turnId).toBeUndefined()
      expect(approval.choices.map(choice => choice.id)).toContain('allow')
      expect((await manager.getSession({ sessionId })).openApprovalIds).toEqual(
        [approval.approvalId]
      )
      expect(
        (await read()).filter(entry => entry.type === 'approval.resolved')
      ).toEqual([])
      await manager.detach()
      await manager.close()
      manager = await open()
      expect((await manager.getSession({ sessionId })).openApprovalIds).toEqual(
        [approval.approvalId]
      )
      await expect(
        manager.answerApproval({
          sessionId,
          approvalId: approval.approvalId,
          choiceId: 'allow',
          commandId: 'allow-helper'
        })
      ).resolves.toEqual({ outcome: 'approved' })
      await vi.waitFor(async () => {
        const lines = (await readFile(stdinLog, 'utf8'))
          .split('\n')
          .filter(line => line.length > 0)
        const answered = lines.some(line => {
          const message = JSON.parse(line) as {
            id?: unknown
            method?: unknown
            result?: { outcome?: { outcome?: unknown; optionId?: unknown } }
          }
          return (
            message.method === undefined &&
            message.id === 'ask-1' &&
            message.result?.outcome?.outcome === 'selected' &&
            message.result.outcome.optionId === 'allow'
          )
        })
        expect(answered).toBe(true)
      })
      expect(existsSync(asked)).toBe(true)
    } finally {
      await manager.close()
      await rm(folder, { recursive: true, force: true })
    }
  },
  30_000
)
