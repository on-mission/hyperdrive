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
  'Claude calls the app-named server',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'hyper-claude-host-name-'))
    await mkdir(join(root, 'providers'), { recursive: true })
    await symlink(
      required(process.env['HYPER_CLAUDE_SDK_DIRECTORY']),
      join(root, 'providers', 'claude'),
      'dir'
    )
    const provider = claude({
      clientName: 'hyper-host-name-test',
      executable: required(process.env['HYPER_CLAUDE_EXECUTABLE']),
      dataDirectory: root
    })
    useBuiltWorker(provider)
    const calls: string[] = []
    const manager = await createSessionManager({
      dataDirectory: root,
      providers: [provider],
      keeperBinary: required(process.env['HYPER_KEEPER_BINARY']),
      hostTools: {
        name: 'acme_tools',
        helpers: 'allow',
        tools: [
          {
            name: 'echo',
            description: 'Returns the supplied word.',
            input: z.object({ word: z.string() })
          }
        ],
        async call(call) {
          calls.push(call.input.word)
          return { text: call.input.word }
        }
      }
    })
    try {
      const session = await manager.startSession({
        provider: 'claude',
        model: 'claude-haiku-5-5',
        settings: { permission: 'full' },
        folder: root,
        hostTools: ['echo'],
        prompt: 'Call the echo tool with word papaya and then say its result.'
      })
      const entries: PublicEntry[] = []
      await vi.waitFor(
        async () => {
          entries.length = 0
          await manager.read(session, e => {
            entries.push(e)
          })
          expect(entries.some(e => e.type === 'turn.completed')).toBe(true)
        },
        { timeout: 90000 }
      )
      expect(calls).toEqual(['papaya'])
      expect(entries).toContainEqual(
        expect.objectContaining({
          type: 'tool.started',
          kind: 'host',
          name: 'echo',
          nativeName: 'mcp__acme_tools__echo'
        })
      )
    } finally {
      await manager.close()
      await rm(root, { recursive: true, force: true })
    }
  },
  120000
)
