import { mkdirSync } from 'node:fs'
import { join } from 'node:path'

const [root, directory] = process.argv.slice(2)
const { DurableSessionStore } = await import(
  join(root!, 'packages/hyper/src/host/session-store.ts')
)
mkdirSync(directory!, { recursive: true })
const store = DurableSessionStore.create(directory!, {
  sessionId: 'saved-format-sample',
  incarnation: 'saved-format-binding',
  providerId: 'fake',
  bodyVersion: 1,
  takeoverVersion: 1,
  settings: { model: 'stand-in', folder: '.', settings: {} },
  declaredTools: { tools: [], hash: 'empty' }
})
try {
  store.setInitialResume({ vendorSessionId: 'stand-in-conversation' })
  store.appendHistory('start', [
    {
      formatVersion: 1,
      sessionId: 'saved-format-sample',
      id: 'sample-start',
      type: 'session.started',
      at: 1,
      provider: 'fake',
      model: 'stand-in',
      folder: '.',
      settings: {}
    }
  ])
  await store.ledger.saveCommand({
    id: 'sample-write',
    command: { type: 'interrupt', reason: 'stop' },
    owningTurnId: 'turn',
    writes: [{ connection: 'stdio#1', bytes: Uint8Array.of(0, 127, 255) }]
  })
  await store.commit({
    savedSeq: 7,
    activeTurnId: null,
    display: [
      {
        type: 'event',
        key: 'turn-end',
        event: {
          type: 'turn.completed',
          outcome: 'completed',
          turnId: 'turn',
          at: 7
        }
      }
    ],
    raw: [
      { type: 'raw', key: 'raw-turn', at: 7, frame: { text: 'stand-in reply' } }
    ],
    ends: [
      {
        type: 'turn-ended',
        turnId: 'turn',
        settled: true,
        body: { text: 'kept body' },
        replayFrom: { seq: 7, byteOffset: 12 }
      }
    ]
  })
  store.appendHistory('later', [
    {
      formatVersion: 1,
      sessionId: 'saved-format-sample',
      id: 'sample-later',
      type: 'notice',
      at: 8,
      message: 'Later entry.'
    }
  ])
  store.markStopped()
} finally {
  store.close()
}
