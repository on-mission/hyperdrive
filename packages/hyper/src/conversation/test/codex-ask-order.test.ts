import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, inject, test, vi } from 'vitest'
import type { SessionId } from '../../events/values.js'
import { createKeeperHost } from '../../host/host.js'
import { prepareSocketRoot } from '../../platform/host.js'
import { codex } from '../../providers/codex/index.js'
import {
  testAgentEnvironment,
  testSocketRoot,
  testTempRoot
} from '../../test/temp-root.js'
import { askTurn } from '../ask-turn.js'
import { forkSession } from '../fork.js'

// Use the real fold and Keeper, with an app-server stand-in that can move the
// turn/start reply to either side of turn/started or even turn/completed.
const server = `
  const { createInterface } = require('node:readline')
  const say = frame => process.stdout.write(JSON.stringify(frame) + '\\n')
  let threadId
  createInterface({ input: process.stdin }).on('line', line => {
    const { id, method, params } = JSON.parse(line)
    if (method === 'initialize') say({ id, result: {} })
    if (method === 'thread/start' || method === 'thread/fork') {
      threadId = 'thread-' + process.pid
      say({ id, result: { thread: { id: threadId, ephemeral: params.ephemeral } } })
    }
    if (method !== 'turn/start') return
    const [order, text] = params.input[0].text.split(':')
    const turn = { id: 'turn-' + id, clientTurnId: null, status: 'inProgress' }
    const reply = () => say({ id, result: { turn } })
    const notify = (method, body) => say({ method, params: { threadId, ...body } })
    const finish = () => {
      notify('item/completed', {
        turnId: turn.id,
        item: { type: 'agentMessage', id: 'answer-' + id, text, phase: 'final_answer' }
      })
      notify('turn/completed', { turn: { ...turn, status: 'completed' } })
    }
    if (order === 'reply-first') reply()
    notify('turn/started', { turn })
    if (order === 'after-end') {
      finish()
      setTimeout(reply, 15)
    } else {
      if (order === 'started-first') reply()
      setTimeout(finish, 5)
    }
  })
`

const keeperBinary = inject('hyperKeeperBinary')

test.skipIf(keeperBinary === null)(
  'concurrent ephemeral forks reattach and answer two asks in every reply order',
  async () => {
    if (keeperBinary === null) throw new Error('Keeper is unavailable.')
    const root = await mkdtemp(join(testTempRoot(), 'hyper-ask-order-'))
    const socketRoot = testSocketRoot(root, 's')
    await prepareSocketRoot(socketRoot)
    const codexProvider = codex({ clientName: 'Hyper' })
    const provider = {
      ...codexProvider,
      agent: {
        ...codexProvider.agent,
        launchSpec: () => ({
          command: process.execPath,
          args: ['-e', server],
          env: testAgentEnvironment(),
          cwd: root,
          channels: [{ id: 'stdio' as const, type: 'stdio' as const }]
        })
      }
    }
    const open = () =>
      createKeeperHost({
        nodeBinary: process.execPath,
        directory: join(root, 'data'),
        socketRoot,
        keeperBinary,
        providers: [provider]
      })
    let host = open()
    const sessions: SessionId[] = []
    try {
      expect((await host.attach({ lockTimeoutMs: 0 })).failed).toEqual([])
      const parents = await Promise.all(
        Array.from({ length: 4 }, async () => {
          const parent = await host.createSession({
            providerId: provider.id,
            settings: { folder: root, sandbox: 'read-only' },
            declaredTools: { hash: '', tools: [] }
          })
          sessions.push(parent)
          await expect(
            askTurn(host, { sessionId: parent, text: 'reply-first:seed' })
          ).resolves.toBe('seed')
          return parent
        })
      )
      const orders = ['started-first', 'after-end', 'reply-first'] as const
      for (let round = 0; round < 6; round++) {
        const children = await Promise.all(
          parents.map(async parent => {
            const fork = await forkSession(host, {
              sessionId: parent,
              ephemeral: true
            })
            const child = fork.sessionId as SessionId
            sessions.push(child)
            return child
          })
        )
        const workers = children.map(
          sessionId => host.sessionSnapshot({ sessionId }).child?.pid
        )
        expect(workers).not.toContain(undefined)
        await host.release()
        host = open()
        expect((await host.attach({ lockTimeoutMs: 0 })).failed).toEqual([])
        expect(
          children.map(
            sessionId => host.sessionSnapshot({ sessionId }).child?.pid
          )
        ).toEqual(workers)
        const attached = host
        let result: 'pending' | 'done' | { error: unknown } = 'pending'
        void Promise.all(
          children.map(async (sessionId, index) => {
            for (let turn = 0; turn < 2; turn++) {
              const order = orders[(round + index + turn) % orders.length]
              const text = `answer-${round}-${index}-${turn}`
              await expect(
                askTurn(attached, { sessionId, text: `${order}:${text}` })
              ).resolves.toBe(text)
              expect(attached.sessionSnapshot({ sessionId }).idle).toBe(true)
            }
          })
        ).then(
          () => {
            result = 'done'
          },
          error => {
            result = { error }
          }
        )
        await vi.waitFor(() => expect(result).toBe('done'))
        for (const sessionId of children) {
          expect(await host.stopAgent({ sessionId })).not.toHaveProperty(
            'refused'
          )
          sessions.splice(sessions.indexOf(sessionId), 1)
        }
      }
    } finally {
      try {
        await Promise.allSettled(
          sessions.map(sessionId => host.stopAgent({ sessionId }))
        )
      } finally {
        await host.release()
        await rm(root, { recursive: true, force: true })
      }
    }
  },
  180_000
)
