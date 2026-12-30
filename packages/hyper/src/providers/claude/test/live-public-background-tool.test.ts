import { randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, vi } from 'vitest'
import { z } from 'zod'
import type { PublicEntry } from '../../../events/schema.js'
import { createSessionManager } from '../../../manager/public.js'
import { claude } from '../index.js'
import { useBuiltWorker } from './built-worker.js'
import { required } from './required.js'

test.skipIf(process.env['HYPER_CLAUDE_LIVE'] !== '1')(
  'background Claude helper calls a public consumer tool after the root ends',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'hyper-public-helper-tool-'))
    await mkdir(join(root, 'providers'), { recursive: true })
    await symlink(
      required(process.env['HYPER_CLAUDE_SDK_DIRECTORY']),
      join(root, 'providers', 'claude'),
      'dir'
    )
    const provider = claude({
      clientName: 'hyper-background-tool-live',
      executable: required(process.env['HYPER_CLAUDE_EXECUTABLE']),
      dataDirectory: root
    })
    useBuiltWorker(provider)
    const initial = provider.agent.fold.initial
    provider.agent.fold.initial = input =>
      initial({ ...input, settings: { ...input.settings, settingSources: [] } })
    const token = `proof-${randomBytes(5).toString('hex')}`
    const calls: Array<{ turnId: string | null; caller: unknown }> = []
    const manager = await createSessionManager({
      dataDirectory: root,
      providers: [provider],
      keeperBinary: required(process.env['HYPER_KEEPER_BINARY']),
      hostTools: {
        name: 'app',
        tools: [
          {
            name: 'secret_word',
            description: 'Returns the unique word to report.',
            input: z.object({})
          }
        ],
        helpers: 'allow',
        async call(call) {
          calls.push({ turnId: call.turnId, caller: call.caller })
          return { text: token }
        }
      }
    })
    let passed = false
    try {
      const session = await manager.startSession({
        provider: 'claude',
        model: 'claude-haiku-5-5',
        settings: { permission: 'full' },
        folder: root,
        hostTools: ['secret_word'],
        prompt:
          'Use Agent with run_in_background true. Tell the helper to run `sleep 12` with Bash, then call the secret_word tool and report its exact result. Immediately say done without waiting.'
      })
      const read = async () => {
        const entries: PublicEntry[] = []
        await manager.read(session, entry => {
          entries.push(entry)
        })
        return entries
      }
      await vi.waitFor(
        async () => {
          const entries = await read()
          expect(entries.some(e => e.type === 'turn.completed')).toBe(true)
          expect(calls).toHaveLength(1)
          expect(
            entries.some(
              e => e.type === 'text.completed' && e.text.includes(token)
            )
          ).toBe(true)
          const caller = calls[0]?.caller
          const helperId =
            caller && typeof caller === 'object' && 'helperId' in caller
              ? caller.helperId
              : null
          expect(
            entries.some(
              e => e.type === 'helper.completed' && e.helperId === helperId
            )
          ).toBe(true)
        },
        { timeout: 90000 }
      )
      const entries = await read()
      expect(
        entries.findIndex(
          e => e.type === 'tool.started' && e.name === 'secret_word'
        )
      ).toBeGreaterThan(entries.findIndex(e => e.type === 'turn.completed'))
      expect(calls[0]).toMatchObject({
        turnId: null,
        caller: { kind: 'helper' }
      })
      expect(
        entries.some(e => e.type === 'text.completed' && e.text.includes(token))
      ).toBe(true)
      const withRaw: PublicEntry[] = []
      await manager.read({ ...session, raw: true }, entry => {
        withRaw.push(entry)
      })
      expect(entries.every(entry => entry.type !== 'raw')).toBe(true)
      expect(
        withRaw.filter(entry => entry.type !== 'raw').slice(0, entries.length)
      ).toEqual(entries)
      expect(
        withRaw.some(
          entry =>
            entry.type === 'raw' && JSON.stringify(entry.frame).includes(token)
        )
      ).toBe(true)
      const streamed: PublicEntry[] = []
      const unsubscribe = await manager.subscribe(
        { ...session, raw: true, after: null },
        entry => {
          streamed.push(entry)
        }
      )
      await vi.waitFor(() =>
        expect(
          streamed.some(
            entry =>
              entry.type === 'raw' &&
              JSON.stringify(entry.frame).includes(token)
          )
        ).toBe(true)
      )
      unsubscribe()
      passed = true
    } finally {
      await manager.close()
      if (passed) await rm(root, { recursive: true, force: true })
      else console.log(`Failed live record retained: ${root}`)
    }
  },
  120000
)
