import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, inject, test, vi } from 'vitest'
import { createSessionManager } from '../../../index.js'
import { antigravity } from '../index.js'

const standIn = fileURLToPath(new URL('./stand-in-agy.cjs', import.meta.url))
const keeper = inject('hyperKeeperBinary')
const it = test.skipIf(keeper === null)

type Entry = { type: string; [field: string]: unknown }
type Manager = Awaited<ReturnType<typeof createSessionManager>>

const open = async () => {
  const dir = mkdtempSync(join(tmpdir(), 'antigravity-question-'))
  const path = join(dir, 'agy')
  writeFileSync(
    path,
    `#!/bin/sh\nexec '${process.execPath}' '${standIn}' "$@"\n`
  )
  chmodSync(path, 0o755)
  const manager = await createSessionManager({
    dataDirectory: dir,
    providers: [antigravity({ clientName: 'Hyper test', executable: path })],
    keeperBinary: keeper!
  })
  return { dir, manager }
}

/** Resolves once the predicate holds over the entries so far. */
const until = async (
  manager: Manager,
  sessionId: string,
  done: (entries: Entry[]) => boolean
): Promise<Entry[]> => {
  const entries: Entry[] = []
  const finished = Promise.withResolvers<Entry[]>()
  const unsubscribe = await manager.subscribe(
    { sessionId, after: null },
    entry => {
      entries.push(entry as unknown as Entry)
      if (done(entries)) finished.resolve(entries.slice())
    }
  )
  try {
    return await finished.promise
  } finally {
    unsubscribe()
  }
}

/** A question is shown in the log before the request is open for an answer: wait for the request. */
const openForAnswer = async (
  manager: Manager,
  sessionId: string,
  after: string | null = null
): Promise<string> => {
  let open: string | null = null
  await vi.waitFor(async () => {
    open = (await manager.getSession({ sessionId })).pendingQuestionId ?? null
    expect(open).not.toBeNull()
    expect(open).not.toBe(after)
  })
  if (open === null) throw new Error('The question never opened for an answer.')
  return open
}

/** Through the keeper and the stand-in: questions answered in turn, and a question stopped. */

it('an answer sent with metadata keeps it on the answer record and its conversation item', async () => {
  const { dir, manager } = await open()
  try {
    const { sessionId } = await manager.startSession({
      provider: 'antigravity',
      folder: dir,
      model: 'gemini-4-carbon',
      settings: { effort: 'medium' },
      commandId: 'ask-tagged',
      text: 'ASK Which color?'
    })
    await openForAnswer(manager, sessionId)
    const metadata = { tag: 'from-consumer', n: 1 }
    expect(
      await manager.send({
        queue: false,
        sessionId,
        commandId: 'tagged',
        text: 'red',
        metadata
      })
    ).toBe('answered')
    const rows = await until(manager, sessionId, entries =>
      entries.some(row => row.type === 'question.answered')
    )
    expect(rows.find(row => row.type === 'question.answered')).toMatchObject({
      text: 'red',
      metadata
    })
    const { items } = await manager.readConversation({ sessionId })
    expect(items.find(item => item.kind === 'decision')).toMatchObject({
      outcome: 'answered',
      submitted: { text: 'red' },
      metadata
    })
  } finally {
    await manager.close()
  }
}, 60_000)

it('two questions are one ask, answered by one prompt that lists each answer', async () => {
  const { dir, manager } = await open()
  try {
    const { sessionId } = await manager.startSession({
      provider: 'antigravity',
      folder: dir,
      model: 'gemini-4-carbon',
      settings: { effort: 'medium' },
      commandId: 'ask',
      text: 'ASK Which color? | Which size?'
    })
    const questionId = await openForAnswer(manager, sessionId)
    const asked = await until(manager, sessionId, rows =>
      rows.some(row => row.type === 'question')
    )
    expect(asked.filter(row => row.type === 'question')).toEqual([
      expect.objectContaining({
        questionId,
        questions: [
          expect.objectContaining({ id: '1', text: 'Which color?' }),
          expect.objectContaining({ id: '2', text: 'Which size?' })
        ]
      })
    ])
    // Two questions: a plain message can't answer them.
    await expect(
      manager.send({ queue: false, sessionId, text: 'red' })
    ).rejects.toMatchObject({ kind: 'invalid-request' })
    expect(
      await manager.answerQuestion({
        sessionId,
        questionId,
        commandId: 'answers',
        answers: { '1': { text: 'red' }, '2': { text: 'large' } }
      })
    ).toEqual({ outcome: 'answered' })
    const done = await until(manager, sessionId, rows =>
      rows.some(row => row.type === 'turn.completed')
    )
    expect(done.find(row => row.type === 'turn.completed')).toMatchObject({
      outcome: 'completed'
    })
    expect(done.find(row => row.type === 'question.answered')).toMatchObject({
      questionId,
      answers: { '1': { text: 'red' }, '2': { text: 'large' } },
      text: 'Which color?\nred\n\nWhich size?\nlarge'
    })
    expect(done.find(row => row.type === 'text.completed')?.['text']).toContain(
      'Which color?\nred\n\nWhich size?\nlarge'
    )
  } finally {
    await manager.close()
  }
}, 60_000)
