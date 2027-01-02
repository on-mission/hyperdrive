import { existsSync, readdirSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { startupSessionDirectoryId, timeStartup } from '../startup-phases.js'
import { sendShape } from './5-send-shape.js'
import { antigravityFinishedCalls } from './6-antigravity-finished-calls.js'
import { questionShape } from './7-question-shape.js'
import { historyVersion } from './8-history-version.js'
import { codexToolPage } from './9-codex-tool-page.js'
import { historyType } from './10-history-type.js'
import { grokFinishedTools } from './11-grok-finished-tools.js'
import { messageTail } from './12-message-tail.js'
import { rawHistoryChunks } from './13-raw-history-chunks.js'
import { historyGeneration } from './14-history-generation.js'
import { rawHistorySlots } from './15-raw-history-slots.js'
import { retainedHistory } from './16-retained-history.js'

/**
 * One numbered change to the shape of a session store's saved values. A step
 * runs inside the caller's transaction and may rewrite values in place and
 * clear caches that rebuild. It never changes a history row's position, seq,
 * binding or source, the bindings, the state (the Keeper cursor: savedSeq,
 * settled replayFrom, resume), promotion, replacements, append operations,
 * history lookups, or anything outside the database (keeper.json, record/).
 */
export type StoreStep = {
  /** The store version this step produces. */
  readonly to: number
  /** The store versions it starts from. */
  readonly from: readonly number[]
  readonly name: string
  readonly run: (db: DatabaseSync, session: StoreSession) => void
}

/**
 * The other stores of the store's session: its root store's and every
 * incarnation's, the store itself left out. A step may read them, never
 * write them.
 */
export type StoreSession = { readonly otherStores: readonly string[] }

/** The session around the store in `directory`, a root or an incarnation folder. */
export const storeSession = (directory: string): StoreSession => {
  const root =
    basename(dirname(directory)) === 'incarnations'
      ? dirname(dirname(directory))
      : directory
  return timeStartup(
    'incarnation-scan',
    startupSessionDirectoryId(root),
    () => {
      let incarnations: string[] = []
      try {
        incarnations = readdirSync(join(root, 'incarnations'), {
          withFileTypes: true
        })
          .filter(item => item.isDirectory())
          .map(item => join(root, 'incarnations', item.name))
      } catch {}
      return {
        otherStores: [root, ...incarnations]
          .filter(folder => folder !== directory)
          .map(folder => join(folder, 'session.sqlite'))
          .filter(path => existsSync(path))
      }
    }
  )
}

/**
 * Every step this build carries, oldest first.
 *
 * Keeping steps: each step stays for at least 6 months after the release that
 * first carried it. After that it may be deleted; `oldestMigratableVersion`
 * then rises to the oldest remaining step's start. When dropping a step,
 * point the older-store refusal at a release that still carries that step.
 *
 * - 5 send-shape: first carried 2026-12-23. Keep until at least 2027-06-23.
 * - 6 antigravity-finished-calls: first carried 2026-12-24. Keep until at least
 *   2027-06-24.
 * - 7 question-shape: first carried 2026-12-24. Keep until at least 2027-06-24.
 * - 8 history-version: first carried 2026-12-24. Keep until at least 2027-06-24.
 * - 9 codex-tool-page: first carried 2026-12-26. Keep until at least 2027-06-26.
 * - 10 history-type: first carried 2026-12-26. Keep until at least 2027-06-26.
 * - 11 grok-finished-tools: first carried 2026-12-27. Keep until at least
 *   2027-06-27.
 * - 12 message-tail: adds an empty index filled by the message reader.
 * - 13 raw-history-chunks: adds empty chunk storage and a raw row codec.
 * - 14 history-generation: adds a durable rewrite generation.
 * - 15 raw-history-slots: adds empty metadata for legacy raw rows.
 * - 16 retained-history: opt-in fence and atomic fork receipt.
 */
export const storeSteps: readonly StoreStep[] = [
  sendShape,
  antigravityFinishedCalls,
  questionShape,
  historyVersion,
  codexToolPage,
  historyType,
  grokFinishedTools,
  messageTail,
  rawHistoryChunks,
  historyGeneration,
  rawHistorySlots,
  retainedHistory
]

/** The oldest store version a remaining step can bring up to date. */
export const oldestMigratableVersion = 3

/**
 * Brings one store from `found` to the newest version: the missing steps run
 * in one transaction that also raises `user_version`, so a crash leaves the
 * store wholly at `found` or wholly up to date.
 */
export const migrateStore = <T>(
  db: DatabaseSync,
  found: number,
  target: number,
  open: () => T,
  session: StoreSession
): T => {
  db.exec('BEGIN IMMEDIATE')
  try {
    let version = found
    while (version < target) {
      const step = storeSteps.find(candidate =>
        candidate.from.includes(version)
      )
      if (step === undefined)
        throw new Error(
          `No migration step starts from store version ${version}.`
        )
      step.run(db, session)
      version = step.to
    }
    db.exec(`PRAGMA user_version = ${target}`)
    const store = open()
    db.exec('COMMIT')
    return store
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK')
    throw error
  }
}
