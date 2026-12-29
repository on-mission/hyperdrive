import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, inject, test, vi } from 'vitest'
import type { PublicEntry } from '../../events/schema.js'
import { createSessionManager, cursor } from '../../index.js'
import { stdioChannel } from '../../test/fake-keeper.js'
import { testAgentEnvironment, testTempRoot } from '../../test/temp-root.js'

const keeperBinary = inject('hyperKeeperBinary')
const fixture = `
  const { appendFileSync } = require('node:fs');
  const { createInterface } = require('node:readline');
  const reply = frame => console.log(JSON.stringify(frame));
  createInterface({ input: process.stdin }).on('line', line => {
    const frame = JSON.parse(line);
    if (frame.kind === 'open') {
      appendFileSync('writes.jsonl', line + '\\n');
      if (process.env.FIXTURE_MISSING === '1' && frame.vendorSessionId)
        reply({kind: 'resume-status', status: 'missing', message: 'Cursor cannot find this saved conversation.'});
      else reply({kind: 'opened', agentId: frame.vendorSessionId || 'original-cursor'});
    } else if (frame.kind === 'prompt') {
      appendFileSync('writes.jsonl', line + '\\n');
      reply({kind: 'turn-finished', status: 'finished'});
    } else if (frame.kind === 'end-work') reply({kind: 'work-ended'});
  });
`

test.skipIf(keeperBinary === null).each([false, true])(
  'a stopped Cursor session resumes without an unreadable body (missing conversation: %s)',
  async missing => {
    if (keeperBinary === null) throw new Error('Keeper is unavailable.')
    const directory = await mkdtemp(
      join(testTempRoot(), 'hyper-stopped-resume-')
    )
    const report = vi.fn()
    const original = cursor({ clientName: 'Hyper' })
    original.configure?.({
      nodeBinary: process.execPath,
      report: () => undefined
    })
    const open = (later: boolean) =>
      createSessionManager({
        dataDirectory: directory,
        keeperBinary,
        report,
        providers: [
          {
            ...original,
            models: {
              ...original.models,
              catalogue: async () => ({
                provider: original.id,
                plan: null,
                fetchedAt: 1,
                models: [
                  {
                    id: 'fixture',
                    maker: 'Fixture',
                    family: null,
                    version: null,
                    displayName: 'Fixture',
                    contextWindow: null,
                    options: []
                  }
                ]
              })
            },
            agent: {
              ...original.agent,
              launchSpec() {
                return {
                  command: process.execPath,
                  args: ['-e', fixture],
                  cwd: directory,
                  env: {
                    ...testAgentEnvironment(),
                    FIXTURE_MISSING: missing ? '1' : '0'
                  },
                  channels: [{ type: 'stdio', id: stdioChannel }]
                }
              },
              ...(later
                ? {
                    turnEnd: {
                      bodyVersion: 2,
                      migrate: () => ({
                        refused: {
                          code: 'unsupported-turn-body',
                          message: 'Unknown turn state version.'
                        }
                      })
                    }
                  }
                : {})
            }
          }
        ]
      })
    let manager = await open(false)
    const session = { sessionId: 'stopped' }
    const ends = async () => {
      const { turns } = await manager.readConversation(session)
      return turns.map(turn => turn.outcome)
    }
    try {
      await manager.startSession({
        ...session,
        provider: original.id,
        model: 'fixture',
        folder: directory,
        appendSystemPrompt: 'KEEP',
        prompt: 'first',
        commandId: 'first'
      })
      await vi.waitFor(async () => expect(await ends()).toEqual(['completed']))
      await manager.close()
      manager = await open(true)
      const sent = manager.send({
        queue: false,
        ...session,
        prompt: 'second',
        commandId: 'second'
      })
      if (missing) {
        await expect(sent).resolves.toBe('queued')
        await vi.waitFor(async () => {
          const entries: PublicEntry[] = []
          await manager.read(session, entry => {
            entries.push(entry)
          })
          expect(entries).toContainEqual(
            expect.objectContaining({
              type: 'message.resolved',
              messageId: 'second',
              outcome: 'failed',
              failure: expect.objectContaining({
                kind: 'conversation-missing',
                message: 'Cursor cannot find this saved conversation.'
              })
            })
          )
        })
      } else {
        await expect(sent).resolves.toBe('queued')
        await vi.waitFor(async () =>
          expect(await ends()).toEqual(['completed', 'completed'])
        )
        await expect(
          manager.send({
            queue: false,
            ...session,
            prompt: 'third',
            commandId: 'third'
          })
        ).resolves.toBe('queued')
        await vi.waitFor(async () =>
          expect(await ends()).toEqual(['completed', 'completed', 'completed'])
        )
      }
      expect(
        report.mock.calls.filter(([diagnostic]) =>
          diagnostic.message.includes('without its saved turn body')
        )
      ).toEqual([
        [
          {
            message:
              'Resuming session "stopped" without its saved turn body: Unknown turn state version.',
            sessionId: 'stopped',
            provider: original.id,
            error: {
              code: 'unsupported-turn-body',
              message: 'Unknown turn state version.'
            }
          }
        ]
      ])
      const writes = (await readFile(join(directory, 'writes.jsonl'), 'utf8'))
        .trim()
        .split('\n')
        .map(line => JSON.parse(line))
      expect(
        writes
          .filter(frame => frame.kind === 'open')
          .map(frame => frame.vendorSessionId)
      ).toEqual([undefined, 'original-cursor'])
      expect(
        writes.filter(frame => frame.kind === 'prompt').map(frame => frame.text)
      ).toEqual(
        missing
          ? ['KEEP\n\nfirst']
          : ['KEEP\n\nfirst', 'KEEP\n\nsecond', 'third']
      )
    } finally {
      await manager.close()
      await rm(directory, { force: true, recursive: true })
    }
  },
  10_000
)
