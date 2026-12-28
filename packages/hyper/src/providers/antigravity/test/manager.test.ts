import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, inject, test } from 'vitest'
import { createSessionManager } from '../../../index.js'
import { antigravity } from '../index.js'

const standIn = fileURLToPath(new URL('./stand-in-agy.cjs', import.meta.url))
const keeper = inject('hyperKeeperBinary')
const it = test.skipIf(keeper === null)

/** A launchable `agy` that runs the offline stand-in with this Node. */
const standInExecutable = (dir: string): string => {
  const path = join(dir, 'agy')
  writeFileSync(
    path,
    `#!/bin/sh\nexec '${process.execPath}' '${standIn}' "$@"\n`
  )
  chmodSync(path, 0o755)
  return path
}

type Entry = { type: string; [field: string]: unknown }

/** Opens a manager on the stand-in and collects every entry it writes for the session. */
const open = async () => {
  const dir = mkdtempSync(join(tmpdir(), 'antigravity-manager-'))
  const manager = await createSessionManager({
    dataDirectory: dir,
    providers: [
      antigravity({
        clientName: 'Hyper test',
        executable: standInExecutable(dir)
      })
    ],
    keeperBinary: keeper!
  })
  return { dir, manager }
}

/** Resolves once the predicate holds over the entries so far. */
const until = async (
  manager: Awaited<ReturnType<typeof open>>['manager'],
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

const count = (entries: Entry[], type: string) =>
  entries.filter(entry => entry.type === type).length

it("a permission request reaches the consumer once, with agy's request, and the answer ends the turn", async () => {
  const { dir, manager } = await open()
  try {
    const { sessionId } = await manager.startSession({
      provider: 'antigravity',
      folder: dir,
      model: 'gemini-4-carbon',
      settings: { effort: 'medium' },
      commandId: 'ask',
      text: 'PERMISSION please'
    })
    const entries = await until(
      manager,
      sessionId,
      rows =>
        count(rows, 'approval.requested') === 1 &&
        count(rows, 'turn.completed') === 0
    )
    expect(count(entries, 'approval.requested')).toBe(1)
    const request = entries.find(entry => entry.type === 'approval.requested')!
    expect(request).toMatchObject({
      choices: [
        { effect: 'approve', scope: 'once' },
        { effect: 'decline', scope: 'once' }
      ],
      request: {
        id: expect.stringMatching(/^perm-/),
        method: 'session/request_permission',
        params: { toolCall: { toolCallId: expect.any(String) } }
      }
    })
    const choice = (
      request['choices'] as { id: string; effect: string }[]
    ).find(item => item.effect === 'approve')!
    expect(
      await manager.answerApproval({
        sessionId,
        approvalId: request['approvalId'] as string,
        choiceId: choice.id,
        commandId: 'answer'
      })
    ).toMatchObject({ outcome: 'approved' })
    const done = await until(
      manager,
      sessionId,
      rows => count(rows, 'turn.completed') > 0
    )
    expect(done.find(entry => entry.type === 'turn.completed')).toMatchObject({
      outcome: 'completed'
    })
    expect(count(done, 'approval.resolved')).toBe(1)
  } finally {
    await manager.close()
  }
}, 60_000)
