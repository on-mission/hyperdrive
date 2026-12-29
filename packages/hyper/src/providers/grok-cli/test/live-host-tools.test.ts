import { randomBytes } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, inject, test, vi } from 'vitest'
import { z } from 'zod'
import { createSessionManager, type SharedEntry } from '../../../index.js'
import { grok } from '../index.js'

const keeperBinary = inject('hyperKeeperBinary')

/** One start and one completion per call, under the app's own tool name. */
const shownOnce = (
  entries: readonly SharedEntry[],
  expected: readonly { name: string; output: string }[]
) => {
  const started = entries.filter(entry => entry.type === 'tool.started')
  const hostStarts = started.filter(
    entry =>
      entry.kind === 'host' ||
      expected.some(
        ({ name }) => entry.name === name || entry.name.endsWith(name)
      )
  )
  expect(hostStarts.map(({ kind, name }) => ({ kind, name }))).toEqual(
    expected.map(({ name }) => ({ kind: 'host', name }))
  )
  const ends = entries.flatMap(entry => {
    if (entry.type !== 'tool.completed') return []
    const sameCall = hostStarts.some(
      start => start.toolCallId === entry.toolCallId
    )
    const sameOutput = expected.some(({ output }) => entry.output === output)
    return sameCall || sameOutput ? [entry] : []
  })
  expect(
    ends.map(({ toolCallId, status, output }) => ({
      toolCallId,
      status,
      output
    }))
  ).toEqual(
    expected.map(({ output }, index) => ({
      toolCallId: hostStarts[index]?.toolCallId,
      status: 'completed',
      output
    }))
  )
  expect(new Set(hostStarts.map(entry => entry.toolCallId)).size).toBe(
    expected.length
  )
}

const choiceId = (entry: SharedEntry): string | undefined => {
  if (entry.type !== 'approval.requested') return undefined
  const choice =
    entry.choices.find(
      item => item.effect === 'approve' && item.scope === 'once'
    ) ??
    entry.choices.find(
      item => item.effect === 'approve' && item.scope === 'session'
    )
  return choice?.id
}

test.skipIf(
  keeperBinary === null || process.env['GROK_HOST_TOOLS_LIVE'] !== '1'
)(
  'a resumed Grok session keeps its id, remembers a word, and uses the new tool',
  async () => {
    const folder = await mkdtemp(join(tmpdir(), 'hyper-grok-live-tools-'))
    const dataDirectory = join(folder, 'data')
    const stamp = randomBytes(3).toString('hex')
    const wordA = `kestrel-${stamp}`
    const wordB = `otter-${stamp}`
    let phase: 'first' | 'second' = 'first'
    const calls: { phase: 'first' | 'second'; tool: string }[] = []
    const provider = grok({
      clientName: 'hyper-grok-host-tools-live',
      dataDirectory
    })
    const manager = await createSessionManager({
      dataDirectory,
      providers: [provider],
      ...(keeperBinary === null ? {} : { keeperBinary }),
      hostTools: {
        name: 'app',
        tools: [
          {
            name: 'first_word',
            description: 'Return the first word',
            input: z.object({})
          },
          {
            name: 'second_word',
            description: 'Return the second word',
            input: z.object({})
          }
        ],
        helpers: 'allow',
        async call(call) {
          calls.push({ phase, tool: call.tool })
          return { text: call.tool === 'first_word' ? wordA : wordB }
        }
      }
    })
    let saved: string | null = null
    const answered = new Set<string>()
    try {
      const { sessionId } = await manager.startSession({
        provider: 'grok-cli',
        folder,
        model: 'grok-4.7-build',
        settings: { permission: 'supervised', effort: 'low' },
        hostTools: ['first_word'],
        prompt: 'Call the first_word tool. Reply with the exact tool output.'
      })
      const read = async () => {
        const entries: SharedEntry[] = []
        await manager.read({ sessionId }, entry => {
          entries.push(entry)
        })
        return entries
      }
      const finish = async (turns: number) => {
        await vi.waitFor(
          async () => {
            const entries = await read()
            let index = 0
            for (const entry of entries) {
              const id = choiceId(entry)
              if (entry.type !== 'approval.requested' || id === undefined)
                continue
              if (answered.has(entry.approvalId)) continue
              answered.add(entry.approvalId)
              index += 1
              await manager.answerApproval({
                sessionId,
                approvalId: entry.approvalId,
                choiceId: id,
                commandId: `allow-${phase}-${index}`
              })
            }
            expect(
              entries.filter(entry => entry.type === 'turn.completed')
            ).toHaveLength(turns)
          },
          { timeout: 150_000, interval: 250 }
        )
      }
      await finish(1)
      const firstText = (await read())
        .filter(entry => entry.type === 'text.completed')
        .map(entry => entry.text)
        .join('\n')
      expect(firstText).toContain(wordA)
      expect(calls).toContainEqual({ phase: 'first', tool: 'first_word' })
      saved = (await manager.getSession({ sessionId })).vendorSessionId ?? null
      expect(saved).toEqual(expect.any(String))
      phase = 'second'
      await expect(
        manager.setHostTools({ sessionId, hostTools: ['second_word'] })
      ).resolves.toEqual({ changed: true, applies: 'now' })
      expect((await manager.getSession({ sessionId })).vendorSessionId).toBe(
        saved
      )
      expect((await manager.getSession({ sessionId })).hostTools).toEqual([
        'second_word'
      ])
      await manager.send({
        queue: false,
        sessionId,
        commandId: 'second',
        prompt: `Call the second_word tool. Reply with ${wordA} and the exact tool output.`
      })
      await finish(2)
      const secondText = (await read())
        .flatMap(entry =>
          entry.type === 'text.completed' && entry.turnId === 'second'
            ? [entry.text]
            : []
        )
        .join('\n')
      expect(secondText).toContain(wordA)
      expect(secondText).toContain(wordB)
      expect(calls).toContainEqual({ phase: 'second', tool: 'second_word' })
      expect(
        calls.some(
          call => call.phase === 'second' && call.tool === 'first_word'
        )
      ).toBe(false)
      shownOnce(await read(), [
        { name: 'first_word', output: wordA },
        { name: 'second_word', output: wordB }
      ])
    } finally {
      await manager.close()
      if (saved !== null)
        await rm(
          join(
            homedir(),
            '.grok',
            'sessions',
            encodeURIComponent(folder),
            saved
          ),
          { recursive: true, force: true }
        )
      await rm(folder, { recursive: true, force: true })
    }
  },
  360_000
)
