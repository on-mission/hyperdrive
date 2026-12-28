import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { expect, test } from 'vitest'
import { logEntrySchema } from '../../../events/schema.js'
import type { SessionId } from '../../../events/values.js'
import { DurableSessionStore } from '../../../host/session-store.js'
import type { Incarnation, SourceKey } from '../../../keeper/record.js'

const oldBuild = process.env['HYPER_FACTS_OLD_BUILD']
const definition = {
  sessionId: 'session' as SessionId,
  providerId: 'codex',
  incarnation: 'incarnation' as Incarnation,
  bodyVersion: 1,
  settings: {},
  declaredTools: { hash: '', tools: [] }
}
const limitsWindow = (label: unknown) => ({
  name: 'primary',
  label,
  model: null,
  usedPercent: 20,
  resetsAt: null,
  windowMinutes: 300,
  status: null,
  fetchedAt: 1
})
const credits = {
  available: false,
  unlimited: false,
  balance: '0',
  fetchedAt: 1
}
const envelope = { formatVersion: 1, id: 'event', sessionId: 'session', at: 1 }

test.skipIf(oldBuild === undefined)(
  'old and new Hyper read each other’s saved limits events',
  async () => {
    if (oldBuild === undefined) throw new Error('Old build unavailable')
    const old = await import(
      pathToFileURL(join(oldBuild, 'packages/hyper/dist/host/session-store.js'))
        .href
    )
    const oldSchema = await import(
      pathToFileURL(join(oldBuild, 'packages/hyper/dist/events/schema.js')).href
    )
    const root = await mkdtemp(join(tmpdir(), 'hyper-credit-compat-'))
    const batch = (withCredits: boolean, label: unknown) => ({
      savedSeq: 1,
      activeTurnId: null,
      resume: undefined,
      raw: [],
      ends: [],
      display: [
        {
          type: 'event' as const,
          key: 'limits' as SourceKey,
          event: {
            type: 'limits' as const,
            at: 1,
            plan: null,
            windows: [limitsWindow(label)],
            ...(withCredits ? { credits } : {})
          }
        }
      ]
    })
    try {
      const newWriter = DurableSessionStore.create(
        join(root, 'new'),
        definition
      )
      await newWriter.commit(batch(true, { text: 'Premium requests' }))
      newWriter.close()
      const oldReader = old.DurableSessionStore.open(join(root, 'new'))
      const newRows = oldReader.history(false)
      oldReader.close()
      const newEvent = newRows.find(
        (row: { type: string }) => row.type === 'batch'
      ).batch.display[0].event
      const parsedByOld = oldSchema.logEntrySchema.parse({
        ...envelope,
        ...newEvent
      })
      if (parsedByOld.type !== 'limits')
        throw new Error('Old build did not parse the saved limits event')
      expect(parsedByOld).toMatchObject({
        type: 'limits',
        plan: null,
        windows: [
          {
            name: 'primary',
            label: { text: 'Premium requests', isPlural: false }
          }
        ]
      })
      expect(parsedByOld.windows[0]?.label).toEqual({
        text: 'Premium requests',
        isPlural: false
      })

      const oldWriter = old.DurableSessionStore.create(
        join(root, 'old'),
        definition
      )
      await oldWriter.commit(
        batch(false, { text: 'Premium requests', isPlural: true })
      )
      oldWriter.close()
      const newReader = DurableSessionStore.open(join(root, 'old'))
      const oldRow = newReader.history(false).find(row => row.type === 'batch')
      newReader.close()
      if (oldRow?.type !== 'batch')
        throw new Error('Missing saved legacy event')
      const oldEvent = oldRow.batch.display[0]
      if (oldEvent?.type !== 'event') throw new Error('Missing legacy event')
      const parsedByNew = logEntrySchema.parse({
        ...envelope,
        ...oldEvent.event
      })
      if (parsedByNew.type !== 'limits')
        throw new Error('New build did not parse the saved limits event')
      expect(parsedByNew).toMatchObject({
        type: 'limits',
        plan: null,
        windows: [{ name: 'primary', label: { text: 'Premium requests' } }]
      })
      expect(parsedByNew.windows[0]?.label).toEqual({
        text: 'Premium requests'
      })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }
)
