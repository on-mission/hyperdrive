import { expect, test } from 'vitest'
import type { SessionId } from '../../../events/values.js'
import type {
  ConnectionId,
  Incarnation,
  RecordEntry
} from '../../../keeper/record.js'
import type { FoldContext } from '../../contract.js'
import { codex } from '../index.js'

const incarnation = 'turn-diff-fixture' as Incarnation
const connection = 'stdio#0' as ConnectionId
function entry(frame: unknown, seq: number): [RecordEntry, FoldContext] {
  return [
    {
      kind: 'bytes',
      dir: 'in',
      connection,
      opId: null,
      bytes: Buffer.from(`${JSON.stringify(frame)}\n`),
      stamp: { seq, formatVersion: 1, wallMs: seq, monoMs: seq }
    },
    {
      incarnation,
      startByte: 0,
      anchorAt: byteOffset => ({
        incarnation,
        connection,
        dir: 'in',
        seq,
        byteOffset
      })
    }
  ]
}

// The text of a live Codex 0.177.4 frame, trailing newline included.
const text =
  'diff --git a/sub/dir/a.txt b/sub/dir/a.txt\nindex 5dbd1c7e6ffde515d066db1a49dcb95da9ebd9f3..2183a940a7acf1044951d8e8ff167bd24dab54b0\n--- a/sub/dir/a.txt\n+++ b/sub/dir/a.txt\n@@ -1,4 +1,4 @@\n-alpha\n+alpha one\n bravo\n charlie\n shell\n'

test("each of the thread's turn diffs is one event with Codex's text unchanged; another thread's stays raw", () => {
  const provider = codex({ clientName: 'Hyper' })
  const { state } = provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'continue',
    folder: '/',
    settings: {},
    tools: { hash: '', tools: [] },
    sessionId: 'session' as SessionId,
    incarnation,
    body: { thread: 'thread', settings: {} }
  })
  const diff = (threadId: string) => ({
    method: 'turn/diff/updated',
    params: { threadId, turnId: 'turn', diff: text }
  })
  const out = [diff('thread'), diff('thread'), diff('other')].flatMap(
    (frame, seq) => {
      const [e, c] = entry(frame, seq)
      return provider.agent.fold.apply(state, e, c).out
    }
  )
  expect(out.filter(item => item.type === 'raw')).toHaveLength(3)
  const events = out.filter(item => item.type === 'event')
  expect(events.map(item => item.event)).toEqual([
    { type: 'turn.diff', turnId: 'turn', diff: text },
    { type: 'turn.diff', turnId: 'turn', diff: text }
  ])
  expect(new Set(events.map(item => item.key)).size).toBe(2)
})
