import { mkdtemp, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, inject, test, vi } from 'vitest'
import { connectKeeper } from '../../keeper/client.js'
import { createSessionManagerForKeeper } from '../../manager/index.js'
import { catalogueSchema } from '../../providers/catalogue.js'
import { codex } from '../../providers/codex/index.js'
import {
  testAgentEnvironment,
  testSocketRoot,
  testTempRoot
} from '../../test/temp-root.js'
import { TableSessionLedger } from '../ledger.js'

const binary = inject('hyperKeeperBinary')
const old = process.env['HYPER_EXACT_OLD'] === '1'
const waitFor = (f: () => unknown) => vi.waitFor(f, { timeout: 15_000 })

test.skipIf(binary === null)(
  'accepted silent agent steer: original Stop order',
  async () => {
    if (binary === null) throw new Error('Keeper unavailable')
    const root = await mkdtemp(join(testTempRoot(), 'hyper-stop-exact-'))
    const agent = fileURLToPath(
      new URL('./steer-wait-agent.cjs', import.meta.url)
    )
    const base = codex({ clientName: 'fixture', dataDirectory: root })
    const provider = {
      ...base,
      agent: {
        ...base.agent,
        launchSpec: () => ({
          command: process.execPath,
          args: [agent, 'codex', root, 'accepted-stop'],
          cwd: root,
          env: testAgentEnvironment(),
          channels: [{ id: 'stdio' as const, type: 'stdio' as const }]
        })
      },
      models: {
        ...base.models,
        catalogue: async () =>
          catalogueSchema.parse({
            provider: 'codex',
            plan: null,
            fetchedAt: 1,
            models: [
              {
                id: 'fixture-model',
                maker: 'Test',
                family: null,
                version: null,
                displayName: 'Fixture',
                recommended: true,
                contextWindow: null,
                options: []
              }
            ]
          })
      }
    }
    const gate = Promise.withResolvers<void>()
    const reached = Promise.withResolvers<void>()
    const get = TableSessionLedger.prototype.getCommand
    const spy = vi
      .spyOn(TableSessionLedger.prototype, 'getCommand')
      .mockImplementation(async function (this: TableSessionLedger, id) {
        const result = await get.call(this, id)
        if (
          result?.command.type === 'steer' &&
          result.result?.steer === 'accepted'
        ) {
          reached.resolve()
          await gate.promise
        }
        return result
      })
    const manager = await createSessionManagerForKeeper({
      dataDirectory: join(root, 'data'),
      socketRoot: testSocketRoot(root),
      keeperBinary: binary,
      nodeBinary: process.execPath,
      providers: [provider]
    })
    let keeper: Awaited<ReturnType<typeof connectKeeper>> = null
    let stopped: Promise<string> | undefined
    const rows: Array<{
      seq: number
      kind: string
      frame?: {
        id?: unknown
        method?: string
        type?: string
        result?: unknown
      }
    }> = []
    try {
      const session = { sessionId: 'session' }
      await manager.startSession({
        ...session,
        provider: 'codex',
        model: 'fixture-model',
        folder: root,
        commandId: 'first',
        prompt: 'first'
      })
      await waitFor(async () =>
        expect((await manager.getSession(session)).activeTurnId).not.toBeNull()
      )
      keeper = await connectKeeper(join(root, 'data/sessions/session'))
      if (keeper === null) throw new Error('Keeper unavailable')
      const activeKeeper = keeper
      void (async () => {
        for await (const item of activeKeeper.watch(0)) {
          if (item.type !== 'entry') continue
          const entry = item.entry
          if (entry.kind !== 'bytes' && entry.kind !== 'note') continue
          const text = Buffer.from(entry.bytes).toString()
          for (const line of text.split('\n')) {
            try {
              rows.push({
                seq: entry.stamp.seq,
                kind: entry.kind === 'note' ? 'note' : entry.dir,
                frame: JSON.parse(line)
              })
            } catch {}
          }
        }
      })().catch(() => undefined)
      const sending = manager.send({
        ...session,
        commandId: 'follow',
        prompt: 'follow',
        queue: false
      })
      void sending.catch(() => undefined)
      await waitFor(() => stat(join(root, 'steer')))
      await reached.promise
      stopped = manager.stop({ ...session, commandId: 'stop' })
      void stopped.catch(() => undefined)
      await waitFor(async () =>
        expect((await manager.getSession(session)).activeTurnId).toBeNull()
      )
      if (old)
        await expect(
          Promise.race([
            stopped,
            new Promise(resolve => setTimeout(() => resolve('pending'), 300))
          ])
        ).resolves.toBe('pending')
      else await expect(stopped).resolves.toBe('stopped')
      gate.resolve()
      await waitFor(async () => {
        const events: string[] = []
        await manager.read(session, entry => {
          if (entry.type === 'turn.completed') events.push('turn-end')
        })
        expect(events).toEqual(['turn-end'])
      })
      if (old)
        await expect(
          Promise.race([
            stopped,
            new Promise(resolve => setTimeout(() => resolve('pending'), 300))
          ])
        ).resolves.toBe('pending')
      await waitFor(() =>
        expect(rows.some(r => r.frame?.method === 'turn/completed')).toBe(true)
      )
      const steer = rows.find(
        r => r.kind === 'out' && r.frame?.method === 'turn/steer'
      )
      const interrupt = rows.find(
        r => r.kind === 'out' && r.frame?.method === 'turn/interrupt'
      )
      const intent = rows.find(
        r => r.kind === 'note' && r.frame?.type === 'interrupt-intent'
      )
      const reply = rows.find(
        r => r.kind === 'in' && r.frame?.id === steer?.frame?.id
      )
      const interruptReply = rows.find(
        r => r.kind === 'in' && r.frame?.id === interrupt?.frame?.id
      )
      const end = rows.find(
        r => r.kind === 'in' && r.frame?.method === 'turn/completed'
      )
      expect(
        [steer, reply, intent, interrupt, interruptReply, end].every(Boolean)
      ).toBe(true)
      if (!steer || !reply || !intent || !interrupt || !interruptReply || !end)
        throw new Error('Missing recorded sequence')
      expect(steer.seq).toBeLessThan(reply.seq)
      expect(reply.seq).toBeLessThan(intent.seq)
      expect(intent.seq).toBeLessThan(interrupt.seq)
      expect(interrupt.seq).toBeLessThan(interruptReply.seq)
      expect(interruptReply.seq).toBeLessThanOrEqual(end.seq)
      expect(reply.frame?.result).toBeDefined()
      expect(interruptReply.frame?.result).toBeDefined()
      expect(
        rows.some(r => r.kind === 'in' && r.frame?.method === 'item/completed')
      ).toBe(false)
      console.log(
        'EXACT_ORDER',
        JSON.stringify({
          old,
          steer: steer?.seq,
          reply: reply?.seq,
          intent: intent?.seq,
          interrupt: interrupt?.seq,
          interruptReply: interruptReply?.seq,
          end: end?.seq
        })
      )
    } finally {
      gate.resolve()
      spy.mockRestore()
      keeper?.close()
      await manager.close().catch(() => undefined)
      if (stopped !== undefined) await stopped.catch(() => undefined)
      await rm(root, { force: true, recursive: true })
    }
  },
  30_000
)
