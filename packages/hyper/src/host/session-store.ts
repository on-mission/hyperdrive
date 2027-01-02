import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import {
  DatabaseSync,
  type StatementResultingChanges,
  type StatementSync
} from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import { deserialize, serialize } from 'node:v8'
import { earlierConversationEnd } from '../conversation/handoff.js'
import {
  configuredSessionSettings,
  historyChange,
  type ProjectedTypes,
  projectedChangeTypes,
  projectedDisplayTypes,
  projectHistory,
  reportedForkEphemeral,
  savedApprovalFact
} from '../conversation/history.js'
import { jsonValueSchema } from '../events/json.js'
import {
  advanceHistoryState,
  affectsSessionState,
  eventId,
  type HistoryState,
  initialHistoryState
} from '../events/projection.js'
import { type ReaderCache, validReaderCache } from '../events/reader-cache.js'
import {
  type Goal,
  type HeldWork,
  type ImageRef,
  type LogEntry,
  logEntrySchema,
  usageContextSchema
} from '../events/schema.js'
import { historyTypeCandidate } from '../events/typed-read.js'
import type {
  DeclaredToolSet,
  Failure,
  JsonValue,
  ProviderId,
  SessionId,
  SessionSettings
} from '../events/values.js'
import { HyperFailure } from '../failure.js'
import type {
  Incarnation,
  RequestId,
  Seq,
  SourceKey
} from '../keeper/record.js'
import type { Diagnostic } from '../manager/public.js'
import type {
  BeforeResume,
  ForkPoint,
  ForkResult,
  OpenRequest,
  ResumeHandle,
  SteerOutcome
} from '../providers/contract.js'
import { grokProviderId } from '../providers/grok-cli/provider-id.js'
import {
  type ActivePointers,
  advancePointers,
  type CompactionMark,
  emptyPointers,
  movePointers
} from './active-pointers.js'
import type { DeferredCommand } from './commands.js'
import { carriesMessage, isHeldQueueCommand, isPrompt } from './commands.js'
import {
  type DerivedFile,
  DerivedFilePending,
  derivedFileName,
  openDerivedFile
} from './derived-file.js'
import {
  type DeferredViewFact,
  type DeferredViewFacts,
  type StoreViewUpdate,
  sessionViewObserver
} from './files/session-view-updates.js'
import type {
  ForkReservation,
  RetainedForkRange,
  RetainedHistoryPreimage,
  RetainedMetadataTable
} from './fork-retention.js'
import type {
  CommandEntry,
  CommandResult,
  SessionLedger,
  ToolEntry
} from './ledger.js'
import { commandIsOpen, TableSessionLedger } from './ledger.js'
import {
  applyLeftAtOpen,
  emptyLeftAtOpen,
  type LeftAtOpenFold
} from './left-at-open.js'
import {
  initialObservedQueue,
  type ObservedQueue,
  observeQueueEntry,
  observesQueue
} from './message-queue.js'
import { MessageTailStore } from './message-tail-store.js'
import type { PumpCommit, PumpStore } from './pump.js'
import {
  chunkedRawHistory,
  literalRawHistory,
  RawHistoryCodec,
  rawHistoryWriteBudget
} from './raw-history-codec.js'
import { decodeSavedValue, encodeSavedValue } from './saved-value.js'
import { startupSessionDirectoryId, timeStartup } from './startup-phases.js'
import { repairCodexToolPages } from './store-migrations/9-codex-tool-page.js'
import { repairGrokFinishedTools } from './store-migrations/11-grok-finished-tools.js'
import { messageTailSchema } from './store-migrations/12-message-tail.js'
import { rawHistoryChunkSchema } from './store-migrations/13-raw-history-chunks.js'
import { historyGenerationSchema } from './store-migrations/14-history-generation.js'
import { rawHistorySlotSchema } from './store-migrations/15-raw-history-slots.js'
import { retainedHistoryVersion } from './store-migrations/16-retained-history.js'
import {
  changedHistoryRepair,
  finishHistoryRepair,
  type HistoryRepair,
  pendingHistoryRepairs,
  runHistoryRepair
} from './store-migrations/deferred-repair.js'
import { historyTypeSchema } from './store-migrations/history-type.js'
import { historyVersionSchema } from './store-migrations/history-version.js'
import {
  migrateStore,
  oldestMigratableVersion,
  storeSession
} from './store-migrations/index.js'
import { exists } from './store-migrations/values.js'
import type { StoreSlice, StoreWork } from './store-work.js'
import { backgroundTurn } from './time-slice.js'

const legacyConversationEnd =
  '[Conversation context restored. Reply with "Ready." only and do not call any tools until the next message.]'

export type SessionDefinition = {
  readonly sessionId: SessionId
  readonly providerId: ProviderId
  readonly incarnation: Incarnation
  readonly settings: SessionSettings
  readonly declaredTools: DeclaredToolSet
  /** Tool list at this process launch, retained for first-turn replay. */
  readonly launchTools?: DeclaredToolSet
  readonly bodyVersion: number
  /** Set at launch. Imported or older bindings can lack this value. */
  readonly takeoverVersion?: number
}

export type ConversationExpectation = {
  incarnation: Incarnation
  /** Journal position at planning. Later bookkeeping rows can follow it. */
  historyRevision: number
  /** The history epoch planned from. Checked at admission and never saved. */
  epoch?: string | undefined
  /** Fence a fork without history without walking a long concurrent suffix. */
  bounded?: true
}
export type ConversationTarget = Pick<
  SessionDefinition,
  'providerId' | 'settings' | 'declaredTools'
>
export type ReplaceConversationInput = {
  sessionId: SessionId
  operationId: string
  expected: ConversationExpectation
  target?: ConversationTarget
  mode:
    | { kind: 'resume'; resume?: ResumeHandle }
    | { kind: 'fork'; point: ForkPoint }
    | { kind: 'fresh' | 'relaunch' }
  historyChange: JsonValue
  firstPrompt?: { text: string }
}

export type ReplacementOutcome = {
  from: Incarnation
  to: Incarnation
  status: 'pending' | 'confirmed'
  firstPrompt?: 'pending'
  firstPromptCommandId?: string
}

export type ReplacementPlan = {
  input: ReplaceConversationInput
  definition: SessionDefinition
  fork?: {
    source: ResumeHandle
    point: ForkPoint
    runsIn: 'source' | 'candidate'
  }
  resume?: ResumeHandle
  result: ReplacementOutcome
  /** Committed position of the replacement marker, before archive loss. */
  historyBase?: number
  sequenceBaseline?: { id: string; rewrite: string | null }
  refusal?: Failure
  step:
    | 'planned'
    | 'source-stopped'
    | 'candidate-spawned'
    | 'committed'
    | 'abandoned'
}

export type CreateSessionInput = ConversationTarget & {
  sessionId?: SessionId
  operationId?: string
  start?: {
    kind: 'fork'
    point: ForkPoint
    expected: ConversationExpectation
    ephemeral?: boolean
    sourceSessionId?: SessionId
  }
  scratch?: { sourceSessionId: SessionId; operationId: string }
  /** Text that goes with the first prompt. */
  handoff?: string
  /** A fork marker without a translated prefix. */
  forkMarker?: JsonValue
  seedHistory?: {
    sourceSessionId: SessionId
    through: HistoryCursor | 'latest'
    marker: JsonValue
  }
}

export type ScratchDeleteResult =
  /** `unknown` is saved while the provider is asked, and tried again. */
  { status: 'deleted' | 'skipped' | 'unknown' } | { refused: Failure }

type DeferredRow = {
  input: DeferredCommand
  epoch: number
  delivery?: CommandResult
  dispatchedAt?: Seq
}

const waitsForDeferredTurn = (
  command: DeferredCommand,
  delivery: CommandResult
) =>
  isPrompt(command.command) &&
  delivery.refused === undefined &&
  (delivery.delivery === 'queued' || delivery.delivery === 'written')

type ScratchOwnership = {
  operationId: string
  incarnation: Incarnation
  sourceVendorSessionId: string | null
  deletion?: ScratchDeleteResult
}

export type ForkOutcome = ForkResult | { unknown: true }

export type HistoryCursor = { entry: number; eventIndex: number | null }
export type HistoryTail = {
  incarnation: Incarnation
  position: number
}

export type HistoryBatch<Body extends JsonValue> = Omit<
  PumpCommit<Body>,
  'ends'
> & {
  readonly ends: readonly Omit<PumpCommit<Body>['ends'][number], 'body'>[]
}

export type HistoryDecodeIssue = {
  part: 'row' | 'raw'
  reason: string
  raw: JsonValue
}

export class HistoryDecodeError extends Error {
  readonly position: number
  readonly issue: HistoryDecodeIssue

  constructor(position: number, issue: HistoryDecodeIssue) {
    super(issue.reason)
    this.position = position
    this.issue = issue
  }
}

// Only the public raw path receives payloads for ordinary vendor frames.
export type HistoryRaw = boolean | 'slots' | 'display' | 'prepare-slots'

export type HistoryEntry<Body extends JsonValue> = {
  cursor: HistoryCursor
  decodeIssues?: readonly HistoryDecodeIssue[]
  missingRawSlots?: true
  rawSlots?: true
  /**
   * Saved sizes. `decoded` is what reading this row decoded, raw included.
   * `largeRaw`: the row needs its raw frames, and they were over the reader's
   * limit, so they were not decoded and the row must not be projected.
   */
  releaseBytes?: {
    display: number
    raw: number
    decoded: number
    largeRaw?: true
  }
  incarnation: Incarnation
  definition: SessionDefinition
  resume: ResumeHandle | undefined
} & (
  | { type: 'batch'; batch: HistoryBatch<Body> }
  | { type: 'change'; change: JsonValue }
)

type StoredHistory<Body extends JsonValue> =
  | Omit<Extract<HistoryEntry<Body>, { type: 'batch' }>, 'cursor'>
  | Omit<Extract<HistoryEntry<Body>, { type: 'change' }>, 'cursor'>

type LocalHistory<Body extends JsonValue> =
  | (Omit<
      Extract<StoredHistory<Body>, { type: 'batch' }>,
      'definition' | 'incarnation' | 'decodeIssues'
    > & { rawKeys?: readonly SourceKey[] })
  | Omit<
      Extract<StoredHistory<Body>, { type: 'change' }>,
      'definition' | 'incarnation' | 'decodeIssues'
    >

type HistorySource = 'keeper' | 'local' | 'seed'

// Fingerprint collisions can only trigger an exact whole-log restore.
const restoreKey = (id: string): number =>
  Number.parseInt(
    /^event-([a-f0-9]{13})/u.exec(id)?.[1] ??
      createHash('sha256').update(id).digest('hex').slice(0, 13),
    16
  )

type LookupKind =
  | 'approval'
  | 'command'
  | 'display-key'
  | 'event'
  | 'final-item'
  | 'host-tools'
  | 'message'
  | 'prompt-rejection'
  | 'prompt-confirmed'
  | 'prompt-start'
  | 'question'
  | 'usage'
  | 'raw-key'
  | 'settings'
  | 'turn-completed'

const fieldsOf = (value: unknown): Record<string, unknown> | undefined =>
  value === null || typeof value !== 'object' || Array.isArray(value)
    ? undefined
    : (value as Record<string, unknown>)

const commandOf = (value: unknown): string | null => {
  const fields = fieldsOf(value)
  const id =
    fields?.['type'] === 'command'
      ? fields['commandId']
      : fields?.['type'] === 'message.queued'
        ? fields['messageId']
        : undefined
  return typeof id === 'string' ? id : null
}

const rawChange = (change: JsonValue): boolean =>
  fieldsOf(change)?.['type'] === 'raw'

type SummaryStart = Pick<
  Extract<LogEntry, { type: 'session.started' }>,
  'at' | 'model' | 'folder'
>

export type HistorySummary = {
  selectionIssue?: string
  projection?: HistoryState
  settings?: SessionSettings
  start?: SummaryStart
  forkedFrom?: Extract<LogEntry, { type: 'session.forked' }>['from']
  lastCompletedTurn?: string | undefined
  lastTurnEntry?:
    | Extract<LogEntry, { type: 'turn.completed' }>
    | null
    | undefined
  hasUserMessages?: true
  observedQueue?: ObservedQueue
  leftAtOpen?: LeftAtOpenFold
  quitTurns?: Set<string>
  openApprovals?: Map<
    string,
    { turnId: string | undefined; turnEnded: boolean; blocking?: false }
  >
  openTools?: Set<string>
  openHelpers?: Map<string, string | undefined>
  openCompactions?: Map<string, string | null>
  /** Held work the harness reported and hasn't ended, by work id. */
  openWork?: Map<string, HeldWork>
  seedVendorIds?: string[]
  /**
   * The goal the harness last reported for this conversation; null after a
   * clear, a fork, or a summarize, restore, rebind or switch. Absent in a
   * summary saved before goals, where none was ever reported.
   */
  goal?: Goal | null
  /** Where the active conversation begins. Absent in a summary saved before it was kept. */
  active?: ActivePointers
}

const summaryEvent = (type: unknown): boolean =>
  affectsSessionState(type) ||
  observesQueue(type) ||
  type === 'session.started' ||
  type === 'session.forked' ||
  type === 'tool.started' ||
  type === 'tool.completed' ||
  type === 'helper.started' ||
  type === 'helper.completed' ||
  type === 'compaction.started' ||
  type === 'compaction.finished' ||
  type === 'goal.updated' ||
  type === 'goal.cleared' ||
  type === 'session.compacted' ||
  type === 'session.restored' ||
  type === 'session.rebound' ||
  type === 'session.switched' ||
  type === 'work.changed' ||
  type === 'work.ended'

type Boundary<Body extends JsonValue> = PumpCommit<Body>['ends'][number] & {
  readonly bodyVersion: number
  /** Original replay checkpoint; older releases continue to read body. */
  readonly replayBody?: Body
}

type ResumeBase = {
  readonly resume: ResumeHandle
  readonly body: JsonValue
  readonly bodyVersion: number | null
  /** A goal call the agent was started with, sent before the resume. */
  readonly beforeResume?: BeforeResume
}

export type RestartPlan = Omit<ResumeBase, 'resume'> & {
  readonly resume?: ResumeHandle
  readonly from: Incarnation
  readonly to: Incarnation
  readonly step: 'planned' | 'old-stopped' | 'new-spawned'
  readonly retryUnstartedPrompt?: string
}

export type PendingHandoff = {
  text: string
  legacyId?: string
  operationId?: string
}

type SavedState<Body extends JsonValue> = {
  readonly savedSeq: Seq | null
  readonly pendingHandoff?: PendingHandoff | null
  readonly retriedPrompt?: string
  readonly stopped?: boolean
  readonly restart?: RestartPlan
  readonly resumeBase?: ResumeBase
  readonly forkBase?: {
    source: ResumeHandle
    point: ForkPoint
    ephemeral?: boolean
  }
  readonly activeTurnId: string | null
  readonly settled: readonly Boundary<Body>[]
  readonly resume: ResumeHandle | undefined
  readonly resumeStatus: PumpCommit<Body>['resumeStatus']
  readonly resumeFailure?: Failure | undefined
}

const initial: SavedState<never> = {
  savedSeq: null,
  activeTurnId: null,
  settled: [],
  resume: undefined,
  resumeStatus: undefined
}

const unpack = <T>(row: Record<string, unknown>): T =>
  decodeSavedValue(row['value'] as Uint8Array) as T

const decodeHistoryBlob = <T>(
  bytes: Uint8Array,
  part: HistoryDecodeIssue['part'],
  readable?: (value: unknown) => boolean,
  decodeBytes?: (bytes: Uint8Array) => Uint8Array
):
  | { value: T; issue?: never }
  | { value?: never; issue: HistoryDecodeIssue } => {
  try {
    bytes = decodeBytes?.(bytes) ?? bytes
    const value = unpack<T>({ value: bytes })
    if (readable !== undefined && !readable(value))
      throw new Error('The saved value has an unreadable shape.')
    return { value }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    return {
      issue: {
        part,
        reason,
        raw: {
          encoding: 'base64',
          bytes: Buffer.from(bytes).toString('base64')
        }
      }
    }
  }
}

const readableHistoryRow = (value: unknown): boolean => {
  const row = fieldsOf(value)
  if (row?.['type'] === 'change') return Object.hasOwn(row, 'change')
  if (row?.['type'] !== 'batch') return false
  const batch = fieldsOf(row['batch'])
  return (
    Array.isArray(batch?.['display']) &&
    batch['display'].every(display => {
      const item = fieldsOf(display)
      return (
        typeof item?.['key'] === 'string' &&
        fieldsOf(item['event']) !== undefined
      )
    }) &&
    Array.isArray(batch?.['ends'])
  )
}

const readableRawKeys = (value: unknown): value is readonly SourceKey[] => {
  if (!Array.isArray(value) || value.length === 0) return false
  for (const key of value) if (typeof key !== 'string') return false
  return true
}

const readRawKeys = (value: Uint8Array): readonly SourceKey[] | undefined =>
  decodeHistoryBlob<readonly SourceKey[]>(value, 'raw', readableRawKeys).value

const unpackIndexed = <T>(row: Record<string, unknown>): T => {
  const decoded = decodeHistoryBlob<T>(
    row['value'] as Uint8Array,
    'row',
    readableHistoryRow
  )
  if (decoded.issue !== undefined)
    throw new HistoryDecodeError(Number(row['position']), decoded.issue)
  return decoded.value
}

const table = <Entry>(
  db: DatabaseSync,
  name: 'commands' | 'tools',
  encode: (entry: Entry) => Uint8Array,
  write: (work: () => StatementResultingChanges) => void
) => {
  const get = db.prepare(`SELECT value FROM ${name} WHERE key = ?`)
  const set = db.prepare(`
    INSERT INTO ${name} (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `)
  const values = db.prepare(`SELECT value FROM ${name} ORDER BY rowid`)
  return {
    get(key: string): Entry | undefined {
      const row = get.get(key)
      return row === undefined ? undefined : unpack<Entry>(row)
    },
    set(key: string, entry: Entry): void {
      write(() => set.run(key, encode(entry)))
    },
    *values(): Iterable<Entry> {
      for (const row of values.iterate()) yield unpack<Entry>(row)
    }
  }
}

// Serialize brief contention with readers in other processes. There is one
// host writer, and store transactions never span an await.
export const storeBusyTimeoutMs = 1_000
// Keep the rollback journal between commits instead of creating and
// deleting it each time: the same durability, without a file create and
// unlink per commit, which file indexers on macOS watch and can stall.
const openSessionStores = new Set<DatabaseSync>()

/** Session stores this process still has open. Page caches live with these. */
export const openSessionStoreCount = (): number => openSessionStores.size

const retainSessionStore = (db: DatabaseSync): void => {
  openSessionStores.add(db)
}

const releaseSessionStore = (db: DatabaseSync): void => {
  openSessionStores.delete(db)
}

let connectionId = 0
class SessionDatabase extends DatabaseSync {
  readonly connectionId = ++connectionId
  journalMode: unknown = 'unknown'
  openMs = 0
  pragmaMs = 0
  device?: number
  inode?: number
}
const openStoreFile = (file: string, measure: boolean): DatabaseSync => {
  const started = measure ? performance.now() : 0
  const db = measure
    ? new SessionDatabase(file, { timeout: storeBusyTimeoutMs })
    : new DatabaseSync(file, { timeout: storeBusyTimeoutMs })
  const opened = measure ? performance.now() : 0
  if (db instanceof SessionDatabase) db.openMs = opened - started
  try {
    // Only the default mode changes; a store someone put in WAL stays there.
    const mode = db.prepare('PRAGMA journal_mode').get()?.['journal_mode']
    if (db instanceof SessionDatabase) db.journalMode = mode
    if (mode === 'delete') {
      db.exec(
        'PRAGMA journal_mode = PERSIST; PRAGMA journal_size_limit = 1048576'
      )
      if (db instanceof SessionDatabase) db.journalMode = 'persist'
    }
  } catch (error) {
    db.close()
    throw error
  } finally {
    if (db instanceof SessionDatabase) db.pragmaMs = performance.now() - opened
  }
  return db
}
// Values are written in V8's format. Reads take both it and the portable
// format, which marks each value itself; writing portable values would be a
// store step of its own.
const writePortableValues = false
/**
 * The default shape version for new and migrated stores, saved in
 * `PRAGMA user_version`. Retained history opts in to a separate fence.
 */
export const sessionStoreVersion = 15

const deferredViewFact = (
  command: DeferredCommand['command']
): DeferredViewFact | undefined =>
  carriesMessage(command) || command.type === 'steer'
    ? true
    : command.type === 'reply' || command.type === 'answer'
      ? command.request
      : undefined

/** Rows up to a byte bound. `more` tells that it stopped before the last one. */
type HistoryPart<Body extends JsonValue> = {
  entries: HistoryEntry<Body>[]
  more: boolean
}

export class DurableSessionStore<Body extends JsonValue> {
  private currentDefinition: SessionDefinition
  private readonly viewObserver: ReturnType<typeof sessionViewObserver>
  private pendingView?: StoreViewUpdate
  readonly ledger: SessionLedger
  readonly directory: string

  private readonly db: DatabaseSync
  private derived?: DerivedFile
  private insertLookup?: StatementSync
  private insertHistory?: StatementSync
  private rawHistoryCodec?: RawHistoryCodec
  private insertType?: StatementSync
  private advanceTypeMark?: StatementSync
  private typeTable?: boolean
  private readerCacheWrite?: StatementSync
  private dataVersionStatement?: StatementSync
  private readonly readCommandEntry: (key: string) => CommandEntry | undefined
  private readonly writeCommandEntry: (key: string, entry: CommandEntry) => void

  private constructor(
    directory: string,
    db: DatabaseSync,
    definition: SessionDefinition
  ) {
    this.db = db
    this.directory = directory
    this.viewObserver = sessionViewObserver(directory)
    this.currentDefinition = definition
    const commands = table<CommandEntry>(
      db,
      'commands',
      this.encode,
      this.write
    )
    this.readCommandEntry = commands.get
    const openCommands = db.prepare(
      'SELECT value FROM commands WHERE is_open = 1 ORDER BY rowid'
    )
    const saveCommand = db.prepare(`
      INSERT INTO commands (key, value, is_open) VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, is_open = excluded.is_open
    `)
    this.writeCommandEntry = (key, entry) => {
      this.write(() =>
        saveCommand.run(key, this.encode(entry), Number(commandIsOpen(entry)))
      )
    }
    retainSessionStore(db)
    this.ledger = new TableSessionLedger(
      table<ToolEntry>(db, 'tools', this.encode, this.write),
      {
        ...commands,
        *openValues() {
          for (const row of openCommands.iterate())
            yield unpack<CommandEntry>(row)
        },
        set: (key, entry) => {
          const save = () => this.writeCommandEntry(key, entry)
          if (entry.result?.refused !== undefined) {
            this.transaction(() => {
              save()
              this.finishDeferred(key)
            })
            return
          }
          if (
            entry.command.type !== 'prompt' ||
            commands.get(key) !== undefined
          ) {
            save()
            return
          }
          this.transaction(() => {
            save()
            this.recordUserMessage(entry)
          })
        }
      }
    )
  }

  get definition(): SessionDefinition {
    return this.currentDefinition
  }

  static create<Body extends JsonValue>(
    directory: string,
    definition: SessionDefinition,
    measure = false
  ): DurableSessionStore<Body> {
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    const db = openStoreFile(join(directory, 'session.sqlite'), measure)
    try {
      db.exec(`
        BEGIN;
        CREATE TABLE bindings (id TEXT PRIMARY KEY, value BLOB NOT NULL, archived_resume BLOB);
        CREATE TABLE state (
          incarnation TEXT NOT NULL, value BLOB NOT NULL, resume BLOB,
          resume_status TEXT, active_turn_id TEXT
        );
        CREATE TABLE history_head (value BLOB);
        INSERT INTO history_head VALUES (NULL);
        CREATE TABLE history (
          position INTEGER PRIMARY KEY, binding TEXT NOT NULL, source TEXT NOT NULL,
          seq INTEGER, value BLOB NOT NULL
        );
        CREATE INDEX keeper_positions ON history(binding, seq)
          WHERE source = 'keeper';
        CREATE TABLE history_raw (
          position INTEGER PRIMARY KEY, value BLOB NOT NULL, codec INTEGER NOT NULL DEFAULT 0
        );
        ${rawHistoryChunkSchema}
        CREATE TABLE history_lookup (
          kind TEXT NOT NULL, id TEXT NOT NULL, binding TEXT NOT NULL,
          position INTEGER NOT NULL, offset INTEGER NOT NULL DEFAULT -1, detail TEXT,
          PRIMARY KEY (kind, id, binding, position, offset)
        ) WITHOUT ROWID;
        CREATE INDEX prompt_start_turn ON history_lookup(binding, detail)
          WHERE kind = 'prompt-start';
        CREATE TABLE append_operations (
          binding TEXT NOT NULL, id TEXT NOT NULL, first INTEGER NOT NULL, count INTEGER NOT NULL,
          PRIMARY KEY (binding, id)
        );
        CREATE TABLE commands (key TEXT PRIMARY KEY, value BLOB NOT NULL, is_open INTEGER NOT NULL);
        CREATE INDEX open_commands ON commands(is_open) WHERE is_open = 1;
        CREATE TABLE tools (key TEXT PRIMARY KEY, value BLOB NOT NULL);
        CREATE TABLE deferred_commands (id TEXT PRIMARY KEY, value BLOB NOT NULL, finished INTEGER NOT NULL DEFAULT 0);
        CREATE INDEX active_deferred_commands ON deferred_commands(finished) WHERE finished = 0;
        CREATE TABLE replacements (id TEXT PRIMARY KEY, value BLOB NOT NULL);
        CREATE TABLE promotion (incarnation TEXT NOT NULL, history_base INTEGER NOT NULL, has_messages INTEGER NOT NULL);
        CREATE TABLE forks (id TEXT PRIMARY KEY, input BLOB NOT NULL, value BLOB NOT NULL);
        CREATE TABLE scratch_ownership (value BLOB NOT NULL);
        CREATE TABLE creation (input BLOB NOT NULL);
        ${historyVersionSchema}
        ${historyTypeSchema}
        ${messageTailSchema}
        ${historyGenerationSchema}
        ${rawHistorySlotSchema}
        PRAGMA user_version = ${sessionStoreVersion};
      `)
      db.prepare('INSERT INTO bindings VALUES (?, ?, NULL)').run(
        definition.incarnation,
        writePortableValues
          ? encodeSavedValue(definition)
          : serialize(definition)
      )
      db.prepare('INSERT INTO state VALUES (?, ?, NULL, NULL, NULL)').run(
        definition.incarnation,
        writePortableValues ? encodeSavedValue(initial) : serialize(initial)
      )
      db.exec('COMMIT')
      const store = new DurableSessionStore<Body>(directory, db, definition)
      store.updateView({ refresh: true })
      return store
    } catch (error) {
      releaseSessionStore(db)
      db.close()
      throw error
    }
  }

  /**
   * Opens a store at this build's version. An older store is brought up to
   * date only with `migrate`, which only the host's migration pass passes,
   * after taking the host lock and before any agent attaches; any other open
   * of an older store is refused, so nothing reads it in its old shape.
   */
  static open<Body extends JsonValue>(
    directory: string,
    options: {
      migrate?: boolean
      measure?: boolean
      retainedHistory?: boolean
    } = {}
  ): DurableSessionStore<Body> {
    const file = join(directory, 'session.sqlite')
    const sessionId = startupSessionDirectoryId(directory)
    const measured = options.measure === true
    const started = measured ? performance.now() : 0
    const info = statSync(file)
    const db = timeStartup('store-open', sessionId, () =>
      openStoreFile(file, measured)
    )
    if (db instanceof SessionDatabase) {
      db.device = info.dev
      db.inode = info.ino
    }
    try {
      const found = timeStartup('store-open', sessionId, () =>
        Number(db.prepare('PRAGMA user_version').get()?.['user_version'])
      )
      const readable = options.retainedHistory
        ? retainedHistoryVersion
        : sessionStoreVersion
      if (!Number.isSafeInteger(found) || found > readable)
        throw new HyperFailure(
          'hyper-unavailable',
          `This folder has session store version ${String(found)}. This build reads version ${readable}.`
        )
      if (found < oldestMigratableVersion)
        throw new HyperFailure(
          'hyper-unavailable',
          `This folder has session store version ${found}, from an older Hyper. This build can migrate store version ${oldestMigratableVersion} or newer.`
        )
      const open = () => {
        const row = db
          .prepare(
            'SELECT bindings.value FROM bindings JOIN state ON bindings.id = state.incarnation'
          )
          .get()
        if (row === undefined)
          throw new Error('Missing Keeper session definition.')
        return new DurableSessionStore<Body>(
          directory,
          db,
          unpack<SessionDefinition>(row)
        )
      }
      if (found < sessionStoreVersion) {
        if (options.migrate !== true)
          throw new HyperFailure(
            'hyper-unavailable',
            `This session store (version ${found}) has not been brought up to version ${sessionStoreVersion} yet.`
          )
        const session = storeSession(directory)
        return timeStartup('store-open', sessionId, () =>
          migrateStore(
            db,
            found,
            sessionStoreVersion,
            () => {
              const store = open()
              store.state()
              store.historySummary()
              store.promotion()
              store.replacements()
              return store
            },
            session
          )
        )
      }
      return timeStartup('store-open', sessionId, () => open())
    } catch (error) {
      releaseSessionStore(db)
      db.close()
      throw error
    } finally {
      if (db instanceof SessionDatabase)
        db.openMs = performance.now() - started - db.pragmaMs
    }
  }

  private encode = (value: unknown): Uint8Array =>
    writePortableValues ? encodeSavedValue(value) : serialize(value)

  private write = (work: () => StatementResultingChanges): void => {
    work()
  }

  private updateView(update: StoreViewUpdate): void {
    const observer = this.viewObserver()
    if (observer === undefined) return
    if (this.db.isTransaction) {
      this.pendingView = { ...this.pendingView, ...update }
      return
    }
    try {
      observer(this as unknown as DurableSessionStore<JsonValue>, update)
    } catch {
      // A derived list observer cannot change a durable write's result.
    }
  }

  private updateDeferredView(id: string, value: DeferredViewFact | null): void {
    if (this.viewObserver() === undefined) return
    const changes = this.pendingView?.deferred ?? new Map()
    changes.set(id, value)
    this.updateView({ deferred: changes })
  }

  private finishTransaction(
    result: 'COMMIT' | 'ROLLBACK',
    definition?: SessionDefinition
  ): void {
    const sample = this.writeSample && result === 'COMMIT'
    const started = sample ? performance.now() : 0
    try {
      this.db.exec(result)
    } finally {
      if (sample) this.commitMs += performance.now() - started
    }
    const pending = this.pendingView
    delete this.pendingView
    if (result === 'ROLLBACK') return
    if (definition !== undefined) this.currentDefinition = definition
    if (pending !== undefined || definition !== undefined)
      this.updateView({
        ...pending,
        ...(definition === undefined ? {} : { definition })
      })
  }

  private stateFields(row: Record<string, unknown>) {
    return {
      resume:
        row['resume'] === null
          ? undefined
          : unpack<ResumeHandle>({ value: row['resume'] }),
      resumeStatus: (row['resume_status'] ??
        undefined) as SavedState<Body>['resumeStatus'],
      activeTurnId: row['active_turn_id'] as string | null
    }
  }

  snapshotState() {
    const row = this.db
      .prepare('SELECT resume, resume_status, active_turn_id FROM state')
      .get()
    if (row === undefined) throw new Error('Missing Keeper session state.')
    return this.stateFields(row)
  }

  state(): SavedState<Body> {
    const row = this.db
      .prepare('SELECT value, resume, resume_status, active_turn_id FROM state')
      .get()
    if (row === undefined) throw new Error('Missing Keeper session state.')
    return {
      ...unpack<
        Omit<SavedState<Body>, 'resume' | 'resumeStatus' | 'activeTurnId'>
      >(row),
      ...this.stateFields(row)
    }
  }

  private saveState(state: SavedState<Body>): void {
    const { resume, resumeStatus, activeTurnId, ...body } = state
    this.write(() =>
      this.db
        .prepare(
          'UPDATE state SET value = ?, resume = ?, resume_status = ?, active_turn_id = ?'
        )
        .run(
          this.encode(body),
          resume === undefined ? null : this.encode(resume),
          resumeStatus ?? null,
          activeTurnId
        )
    )
    if (this.viewObserver() !== undefined)
      this.updateView({ state: { resume, resumeStatus, activeTurnId } })
  }

  markExited(): void {
    this.saveState({ ...this.state(), stopped: true, activeTurnId: null })
  }

  markStopped(): void {
    const { restart: _restart, ...current } = this.state()
    this.saveState({ ...current, stopped: true, activeTurnId: null })
  }

  recordAgentLaunch(takeoverVersion: number): void {
    const { launchTools: _launchTools, ...current } = this.currentDefinition
    const definition = { ...current, takeoverVersion }
    this.write(() =>
      this.db
        .prepare('UPDATE bindings SET value = ? WHERE id = ?')
        .run(this.encode(definition), definition.incarnation)
    )
    this.currentDefinition = definition
    this.updateView({ definition })
  }

  saveRestart(plan: RestartPlan): void {
    this.saveState({ ...this.state(), restart: plan })
  }

  beginIncarnation(
    definition: SessionDefinition,
    plan: RestartPlan,
    epoch: number
  ): void {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const { pendingHandoff } = this.state()
      const resume = this.snapshotState().resume
      this.db
        .prepare('UPDATE bindings SET archived_resume = ? WHERE id = ?')
        .run(
          resume === undefined ? null : this.encode(resume),
          this.definition.incarnation
        )
      const commands = this.db
        .prepare('SELECT value FROM commands WHERE is_open = 1 ORDER BY rowid')
        .all()
      for (const row of commands) {
        const command = unpack<CommandEntry>(row)
        const safe =
          command.unsubmitted === true ||
          command.result?.delivery === 'not-written'
        // A message that was never submitted goes out from the next host.
        // A continue that was never submitted is dropped: its caller was
        // told it failed.
        if (safe && carriesMessage(command.command)) {
          if (
            command.queued === undefined &&
            this.deferred(command.id) === undefined
          )
            this.queueCommand(
              {
                id: command.id,
                ...(command.messageId === undefined
                  ? {}
                  : { messageId: command.messageId }),
                command: command.command,
                owningTurnId: null,
                queued: command.queued
              },
              epoch - 1
            )
          this.db.prepare('DELETE FROM commands WHERE key = ?').run(command.id)
        } else {
          const result: CommandResult = safe
            ? { delivery: 'not-written' }
            : { delivery: 'unknown' }
          this.db
            .prepare('UPDATE commands SET value = ?, is_open = 0 WHERE key = ?')
            .run(this.encode({ ...command, result }), command.id)
        }
      }
      for (const row of this.db
        .prepare('SELECT value FROM deferred_commands WHERE finished = 0')
        .all()) {
        const saved = unpack<DeferredRow>(row)
        if (
          isPrompt(saved.input.command) &&
          (saved.dispatchedAt === undefined ||
            !this.db
              .prepare('SELECT 1 FROM commands WHERE key = ?')
              .get(saved.input.id))
        ) {
          this.db
            .prepare('UPDATE deferred_commands SET value = ? WHERE id = ?')
            .run(
              this.encode({ input: saved.input, epoch: epoch - 1 }),
              saved.input.id
            )
        } else {
          this.finishDeferredCommand(
            saved.input.id,
            saved.delivery ?? { delivery: 'unknown' },
            -1
          )
          this.finishDeferred(saved.input.id)
        }
      }
      if (plan.retryUnstartedPrompt !== undefined)
        this.db
          .prepare('DELETE FROM commands WHERE key = ?')
          .run(plan.retryUnstartedPrompt)
      this.db.exec('DELETE FROM tools')
      this.db
        .prepare('INSERT INTO bindings VALUES (?, ?, NULL)')
        .run(definition.incarnation, this.encode(definition))
      this.db
        .prepare('UPDATE state SET incarnation = ?')
        .run(definition.incarnation)
      this.saveState({
        ...initial,
        ...(pendingHandoff === undefined ? {} : { pendingHandoff }),
        restart: plan,
        ...(plan.retryUnstartedPrompt === undefined
          ? {}
          : { retriedPrompt: plan.retryUnstartedPrompt }),
        resume: plan.resume,
        ...(plan.resume === undefined
          ? {}
          : {
              resumeBase: {
                resume: plan.resume,
                body: plan.body,
                bodyVersion: plan.bodyVersion,
                ...(plan.beforeResume === undefined
                  ? {}
                  : { beforeResume: plan.beforeResume })
              }
            })
      })
      this.advanceHistory(0, [], { resetSettings: true })
      this.updateView({ refresh: true })
      this.finishTransaction('COMMIT', definition)
    } catch (error) {
      this.finishTransaction('ROLLBACK')
      throw error
    }
  }

  turnKeys(): ReadonlySet<SourceKey> {
    return new Set(
      this.db
        .prepare(
          "SELECT id FROM history_lookup WHERE kind = 'display-key' AND binding = ?"
        )
        .all(this.definition.incarnation)
        .map(row => row['id'] as SourceKey)
    )
  }

  pumpStore(): PumpStore {
    const state = this.state()
    const incarnation = this.definition.incarnation
    const position = this.historyRevision()
    const key = this.db.prepare(
      'SELECT 1 FROM history_lookup WHERE kind = ? AND id = ? AND binding = ? LIMIT 1'
    )
    const shown = this.db.prepare(`
      SELECT 1 FROM history_lookup WHERE kind = 'display-key' AND id = ? AND binding = ?
      AND (detail IS NULL OR position > ?) LIMIT 1
    `)
    const previousReplayFrom = state.settled.at(-2)?.replayFrom
    return {
      savedSeq: state.savedSeq,
      replayFrom: state.settled.at(-1)?.replayFrom ?? { seq: 0, byteOffset: 0 },
      ...(previousReplayFrom === undefined ? {} : { previousReplayFrom }),
      activeTurnId: state.activeTurnId,
      shownKeys: {
        has: id => shown.get(id, incarnation, position) !== undefined
      },
      finalizedItems: {
        has: id => key.get('final-item', id, incarnation) !== undefined
      },
      confirmedPrompts: {
        has: id => key.get('prompt-confirmed', id, incarnation) !== undefined
      },
      rawKeys: { has: id => key.get('raw-key', id, incarnation) !== undefined },
      indexedKeys: true
    }
  }

  private keeperLookup(kind: LookupKind, id: string, after: Seq) {
    return this.db
      .prepare(`
      SELECT history_lookup.detail FROM history_lookup JOIN history USING (position)
      WHERE kind = ? AND id = ? AND history_lookup.binding = ?
        AND source = 'keeper' AND seq > ? ORDER BY position LIMIT 1
    `)
      .get(kind, id, this.definition.incarnation, after)
  }

  /** Submitted prompts whose correlated start or rejection is not in history. */
  submittedPromptsAwaitingStart(): { pending: string[]; unreadable: string[] } {
    const incarnation = this.definition.incarnation
    const prefix = `message/${incarnation}/`
    const rows = this.db
      .prepare(`
      SELECT substr(message.id, ?) AS id, commands.value
      FROM history_lookup AS message
      LEFT JOIN commands ON commands.key = substr(message.id, ?)
      WHERE message.kind = 'message' AND message.binding = ?
        AND message.id >= ? AND message.id < ?
        AND NOT EXISTS (SELECT 1 FROM history_lookup AS start
          WHERE start.kind IN ('prompt-start', 'prompt-rejection')
            AND start.id = substr(message.id, ?) AND start.binding = message.binding)
      ORDER BY message.position
    `)
      .all(
        prefix.length + 1,
        prefix.length + 1,
        incarnation,
        prefix,
        `${prefix}\u{10ffff}`,
        prefix.length + 1
      )
    const pending: string[] = []
    const unreadable: string[] = []
    for (const row of rows) {
      const id = row['id'] as string
      try {
        if (!(row['value'] instanceof Uint8Array))
          throw new Error('Missing command')
        const entry = unpack<CommandEntry>(row)
        if (
          entry.id !== id ||
          entry.command == null ||
          typeof entry.command.type !== 'string'
        )
          throw new Error('Unreadable command')
        if (
          entry.result !== undefined &&
          (typeof entry.result !== 'object' ||
            entry.result === null ||
            ![
              'queued',
              'written',
              'not-written',
              'partial',
              'unknown'
            ].includes(entry.result.delivery))
        )
          throw new Error('Unreadable command delivery')
        if (entry.unsubmitted !== undefined && entry.unsubmitted !== true)
          throw new Error('Unreadable command submission')
        if (
          !isPrompt(entry.command) ||
          entry.unsubmitted === true ||
          entry.result?.delivery === 'not-written' ||
          entry.result?.refused !== undefined
        )
          continue
        if (
          entry.result?.delivery === 'unknown' ||
          entry.result?.delivery === 'partial'
        )
          unreadable.push(id)
        else pending.push(id)
      } catch {
        unreadable.push(id)
      }
    }
    return { pending, unreadable }
  }

  /** Persist a written prompt's start proved by replay or a completed turn. */
  recoverPromptStart(
    commandId: string,
    turnId: string,
    replayedAt?: Seq
  ): boolean {
    let recovered = false
    this.transaction(() => {
      if (this.promptStart(commandId) !== undefined) {
        recovered = true
        return
      }
      const command = this.db
        .prepare('SELECT value FROM commands WHERE key = ?')
        .get(commandId)
      if (command === undefined) return
      const entry = unpack<CommandEntry>(command)
      if (!isPrompt(entry.command) || entry.result?.delivery !== 'written')
        return
      const proof =
        replayedAt === undefined
          ? this.db
              .prepare(`
        SELECT history_lookup.position FROM history_lookup JOIN history USING (position)
        WHERE history_lookup.kind = 'turn-completed' AND history_lookup.id = ?
          AND history_lookup.binding = ? AND history.source = 'keeper'
        ORDER BY history_lookup.position DESC LIMIT 1
      `)
              .get(turnId, this.definition.incarnation)
          : this.db
              .prepare(`
        SELECT position FROM history WHERE binding = ? AND source = 'keeper'
          AND seq >= ? ORDER BY seq LIMIT 1
      `)
              .get(this.definition.incarnation, replayedAt)
      if (proof === undefined) return
      this.lookup(
        'prompt-start',
        commandId,
        this.definition.incarnation,
        Number(proof['position']),
        -1,
        turnId
      )
      recovered = true
    })
    return recovered
  }

  promptStart(id: string, after: Seq = -1): { turnId: string } | undefined {
    const row = this.keeperLookup('prompt-start', id, after)
    return row === undefined ? undefined : { turnId: row['detail'] as string }
  }

  promptConfirmation(
    id: string
  ): { turnId: string; evidence: JsonValue } | undefined {
    const row = this.db
      .prepare(`
      SELECT history.position, history.value, offset FROM history_lookup JOIN history USING (position)
      WHERE kind = 'prompt-confirmed' AND id = ? AND history_lookup.binding = ?
      ORDER BY position LIMIT 1
    `)
      .get(id, this.definition.incarnation)
    if (row === undefined) return undefined
    const saved = unpackIndexed<LocalHistory<Body>>(row)
    const event =
      saved.type === 'batch'
        ? saved.batch.display[Number(row['offset'])]?.event
        : fieldsOf(saved.change)
    if (
      event?.['type'] !== 'turn.confirmed' ||
      typeof event['turnId'] !== 'string'
    )
      return undefined
    const evidence = jsonValueSchema.safeParse(event['evidence'])
    return evidence.success
      ? { turnId: event['turnId'], evidence: evidence.data }
      : undefined
  }

  promptConfirmed(id: string): JsonValue | undefined {
    return this.promptConfirmation(id)?.evidence
  }

  promptRejected(id: string, after: Seq = -1): boolean {
    return this.keeperLookup('prompt-rejection', id, after) !== undefined
  }

  /** The harness's reason for rejecting this prompt, when it gave one. */
  promptRejection(id: string, after: Seq = -1): Failure | undefined {
    const detail = this.keeperLookup('prompt-rejection', id, after)?.['detail']
    if (typeof detail !== 'string') return undefined
    // A damaged row gives no reason: the caller reports the plain rejection.
    try {
      const reason: unknown = JSON.parse(detail)
      return reason !== null &&
        typeof reason === 'object' &&
        typeof Reflect.get(reason, 'code') === 'string' &&
        typeof Reflect.get(reason, 'message') === 'string'
        ? (reason as Failure)
        : undefined
    } catch {
      return undefined
    }
  }

  rejectedTurn(turnId: string): boolean {
    return (
      this.db
        .prepare(`
      SELECT 1 FROM history_lookup AS start JOIN history_lookup AS rejection
        ON rejection.kind = 'prompt-rejection' AND rejection.id = start.id
        AND rejection.binding = start.binding
      WHERE start.kind = 'prompt-start' AND start.binding = ? AND start.detail = ?
      LIMIT 1
    `)
        .get(this.definition.incarnation, turnId) !== undefined
    )
  }

  turnCompleted(turnId: string, after: Seq): boolean {
    return this.keeperLookup('turn-completed', turnId, after) !== undefined
  }

  hasCompletedTurn(turnId: string): boolean {
    return (
      this.db
        .prepare(
          "SELECT 1 FROM history_lookup WHERE kind = 'turn-completed' AND id = ? AND binding = ? LIMIT 1"
        )
        .get(turnId, this.definition.incarnation) !== undefined
    )
  }

  settingsResult(
    id: string
  ): NonNullable<PumpCommit<Body>['settings']>[number] | undefined {
    const row = this.db
      .prepare(`
      SELECT history.position, history.value, offset FROM history_lookup JOIN history USING (position)
      WHERE kind = 'settings' AND id = ? AND history_lookup.binding = ?
      ORDER BY position DESC, offset LIMIT 1
    `)
      .get(id, this.definition.incarnation)
    if (row === undefined) return undefined
    return unpackIndexed<Extract<LocalHistory<Body>, { type: 'batch' }>>(row)
      .batch.settings?.[Number(row['offset'])]
  }

  hostToolsResult(
    id: string
  ): NonNullable<PumpCommit<Body>['hostTools']>[number] | undefined {
    const row = this.db
      .prepare(`
      SELECT history.position, history.value, offset FROM history_lookup JOIN history USING (position)
      WHERE kind = 'host-tools' AND id = ? AND history_lookup.binding = ?
      ORDER BY position DESC, offset LIMIT 1
    `)
      .get(id, this.definition.incarnation)
    if (row === undefined) return undefined
    return unpackIndexed<Extract<LocalHistory<Body>, { type: 'batch' }>>(row)
      .batch.hostTools?.[Number(row['offset'])]
  }

  private finishDeferredStatement?: StatementSync
  private finishDeferred(id: string): void {
    this.finishDeferredStatement ??= this.db.prepare(
      'UPDATE deferred_commands SET finished = 1 WHERE id = ? AND finished = 0'
    )
    const result = this.finishDeferredStatement.run(id)
    if (result.changes !== 0) this.updateDeferredView(id, null)
  }

  /** Fence this physical store before any child can publish a reference. */
  fenceRetainedHistory(): void {
    const found = Number(
      this.db.prepare('PRAGMA user_version').get()?.['user_version']
    )
    if (found === retainedHistoryVersion) return
    if (found !== sessionStoreVersion)
      throw new Error('The store must be current before retaining history.')
    migrateStore(this.db, found, retainedHistoryVersion, () => undefined, {
      otherStores: []
    })
  }

  /**
   * Register while the source change gate still owns the captured
   * generation. A descendant of an existing pin shares that pin's ID.
   */
  pinRetainedRange(id: string, range: RetainedForkRange): void {
    if (
      !Number.isSafeInteger(range.first) ||
      !Number.isSafeInteger(range.last) ||
      range.first < 1 ||
      range.first > range.last
    )
      throw new Error('The retained history range is invalid.')
    this.transaction(() => {
      const saved = this.db
        .prepare('SELECT range AS value FROM retained_pin WHERE id = ?')
        .get(id)
      if (saved !== undefined) {
        if (!isDeepStrictEqual(unpack<RetainedForkRange>(saved), range))
          throw new Error('The physical pin already covers a different range.')
        return
      }
      const generation = this.historyGeneration()
      if (
        range.storeId !== generation.id ||
        range.generation !== generation.rewrite ||
        range.last > this.historyRevision()
      )
        throw new Error(
          'The physical store changed before its range was pinned.'
        )
      this.db
        .prepare('INSERT INTO retained_pin VALUES (?, ?, ?, ?)')
        .run(id, range.first, range.last, this.encode(range))
    })
  }

  /** A null value in a saved preimage records a hole at the time of the pin. */
  retainedHistoryPreimage(
    pin: string,
    position: number
  ): RetainedHistoryPreimage | undefined {
    const row = this.db
      .prepare(
        'SELECT binding, source, seq, display, raw, codec FROM retained_row WHERE pin = ? AND position = ?'
      )
      .get(pin, position)
    if (row === undefined) return undefined
    return {
      binding: row['binding'] as Incarnation | null,
      source: row['source'] as string | null,
      seq: row['seq'] as number | null,
      display: row['display'] as Uint8Array | null,
      raw: row['raw'] as Uint8Array | null,
      codec: row['codec'] as number | null
    }
  }

  retainedMetadataPreimage(
    pin: string,
    table: RetainedMetadataTable,
    key: string
  ) {
    return this.db
      .prepare(
        'SELECT first, second FROM retained_metadata WHERE pin = ? AND kind = ? AND key = ?'
      )
      .get(pin, table, key)
  }

  /** Drop protection and reclaim a bounded batch of its now-unused facts. */
  releaseRetainedPinBatch(pin: string): boolean {
    let complete = true
    this.transaction(() => {
      this.db.prepare('DELETE FROM retained_pin WHERE id = ?').run(pin)
      for (const [table, key] of [
        ['retained_row', 'position'],
        ['retained_metadata', 'kind, key']
      ] as const) {
        const match = key === 'position' ? key : `(${key})`
        this.db
          .prepare(`
          DELETE FROM ${table} WHERE pin = ? AND ${match} IN (
            SELECT ${key} FROM ${table} WHERE pin = ? ORDER BY ${key} LIMIT 128
          )
        `)
          .run(pin, pin)
        if (
          this.db
            .prepare(`SELECT 1 FROM ${table} WHERE pin = ? LIMIT 1`)
            .get(pin)
        )
          complete = false
      }
    })
    return complete
  }

  retainedForkReceipt(): ForkReservation | undefined {
    if (!exists(this.db, 'retained_fork_receipt')) return undefined
    const row = this.db
      .prepare(
        'SELECT reservation AS value FROM retained_fork_receipt WHERE singleton = 1'
      )
      .get()
    return row === undefined ? undefined : unpack<ForkReservation>(row)
  }

  stageCreation(
    input: CreateSessionInput,
    seed: readonly HistoryEntry<Body>[],
    scratch?: ScratchOwnership,
    handoff?: string,
    reservation?: ForkReservation
  ): void {
    this.transaction(() => {
      this.db.prepare('INSERT INTO creation VALUES (?)').run(this.encode(input))
      if (reservation !== undefined) {
        if (
          reservation.child !== this.definition.sessionId ||
          reservation.operation !== input.operationId
        )
          throw new Error('The retained fork receipt disagrees with creation.')
        this.db
          .prepare('INSERT INTO retained_fork_receipt VALUES (1, ?, ?)')
          .run(reservation.operation, this.encode(reservation))
      }
      if (handoff !== undefined)
        this.saveState({ ...this.state(), pendingHandoff: { text: handoff } })
      const saveDefinition = this.db.prepare(
        'INSERT OR IGNORE INTO bindings VALUES (?, ?, ?)'
      )
      const recorded = new Set<Incarnation>([this.definition.incarnation])
      const seedResumes = new Map<Incarnation, ResumeHandle>()
      const rawBudget = rawHistoryWriteBudget()
      for (const row of seed) {
        if (!recorded.has(row.incarnation)) {
          saveDefinition.run(row.incarnation, this.encode(row.definition), null)
          recorded.add(row.incarnation)
        }
        if (
          row.resume !== undefined &&
          row.incarnation !== this.definition.incarnation
        )
          seedResumes.set(row.incarnation, row.resume)
        this.writeHistory('seed', row, null, undefined, rawBudget)
      }
      const saveResume = this.db.prepare(
        'UPDATE bindings SET archived_resume = ? WHERE id = ?'
      )
      for (const [binding, resume] of seedResumes)
        saveResume.run(this.encode(resume), binding)
      this.advanceHistory(
        seed.length,
        // A seed row's cursor is where it lay in the source.
        seed.map((row, index) => ({
          ...row,
          cursor: { ...row.cursor, entry: index + 1 }
        })),
        { seed: true }
      )
      // Before the view is refreshed: a scratch session is never listed.
      if (scratch !== undefined)
        this.db
          .prepare('INSERT INTO scratch_ownership VALUES (?)')
          .run(this.encode(scratch))
      this.updateView({ refresh: true })
    })
  }

  scratchOwnership(): ScratchOwnership | undefined {
    const row = this.db.prepare('SELECT value FROM scratch_ownership').get()
    return row === undefined ? undefined : unpack(row)
  }

  /** The session a scratch works for, or undefined for any other session. */
  scratchSource(): SessionId | undefined {
    return this.scratchOwnership() === undefined
      ? undefined
      : this.creationInput()?.scratch?.sourceSessionId
  }

  saveScratchDeletion(
    ownership: ScratchOwnership,
    deletion: ScratchDeleteResult
  ): void {
    this.write(() =>
      this.db
        .prepare('UPDATE scratch_ownership SET value = ?')
        .run(this.encode({ ...ownership, deletion }))
    )
  }

  creationInput(): CreateSessionInput | undefined {
    const row = this.db.prepare('SELECT input AS value FROM creation').get()
    return row === undefined ? undefined : unpack(row)
  }

  commandEvents(id: string): readonly JsonValue[] {
    return this.indexedChanges('command', id)
  }

  queueOwnsPrompt(id: string): boolean {
    // Queue admission is durable, including after its message is resolved.
    return this.commandEvents(id).some(
      event => fieldsOf(event)?.['type'] === 'message.queued'
    )
  }

  turnRows(turnId: string): readonly HistoryEntry<Body>[] {
    const found = this.db
      .prepare(`
      SELECT DISTINCT history.position, history.binding FROM history_lookup
      JOIN history USING (position)
      WHERE kind = 'turn-completed' AND id = ? AND history.source != 'seed'
      ORDER BY history.position
    `)
      .all(turnId)
    const positions = new Set<number>()
    for (const row of found) {
      positions.add(Number(row['position']))
      const binding = String(row['binding'])
      const marker = this.db
        .prepare(
          'SELECT first FROM append_operations WHERE binding = ? AND id = ?'
        )
        .get(binding, eventId(`quit/${binding}/${turnId}`))
      if (marker !== undefined) positions.add(Number(marker['first']))
    }
    return [...positions]
      .sort((a, b) => a - b)
      .flatMap(position =>
        this.historyRange(position - 1, position, false).map(row =>
          row.type !== 'batch'
            ? row
            : {
                ...row,
                batch: {
                  ...row.batch,
                  display: row.batch.display.filter(
                    item =>
                      item.event.type === 'turn.completed' &&
                      item.event['turnId'] === turnId
                  )
                }
              }
        )
      )
  }

  localEvents(
    key: 'approval_id' | 'event_id',
    id: string
  ): readonly JsonValue[] {
    return this.indexedChanges(key === 'approval_id' ? 'approval' : 'event', id)
  }

  hasQuestion(id: string): boolean {
    const rows = this.db
      .prepare(`
      SELECT history.position, history.value, offset FROM history_lookup JOIN history USING (position)
      WHERE kind = 'question' AND id = ?
    `)
      .all(id)
    for (const row of rows) {
      const saved = unpackIndexed<LocalHistory<Body>>(row)
      const event =
        saved.type === 'batch'
          ? saved.batch.display[Number(row['offset'])]?.event
          : fieldsOf(saved.change)
      if (!this.readIndexedEvent(event).success)
        throw new HyperFailure('other', 'A saved question could not be read.', {
          sessionId: this.definition.sessionId,
          raw: event as JsonValue | undefined
        })
    }
    return rows.length > 0
  }

  private readIndexedEvent(event: Record<string, unknown> | undefined) {
    return logEntrySchema.safeParse({
      formatVersion: 1,
      id: 'index-entry',
      sessionId: this.definition.sessionId,
      ...event
    })
  }

  usageContext(turnId: string) {
    const row = this.db
      .prepare(`
      SELECT history.position, history.value, offset FROM history_lookup JOIN history USING (position)
      WHERE kind = 'usage' AND id = ? ORDER BY position DESC, offset DESC LIMIT 1
    `)
      .get(turnId)
    if (row === undefined) return undefined
    const saved = unpackIndexed<LocalHistory<Body>>(row)
    const event =
      saved.type === 'batch'
        ? saved.batch.display[Number(row['offset'])]?.event
        : fieldsOf(saved.change)
    return usageContextSchema.safeParse(event?.['context']).data
  }

  private indexedChanges(kind: LookupKind, id: string): readonly JsonValue[] {
    return this.db
      .prepare(`
      SELECT history.position, history.value FROM history_lookup
      JOIN history USING (position) WHERE kind = ? AND id = ?
      ORDER BY position
    `)
      .all(kind, id)
      .map(
        row =>
          unpackIndexed<Extract<LocalHistory<Body>, { type: 'change' }>>(row)
            .change
      )
  }

  replacements(): readonly ReplacementPlan[] {
    return this.db
      .prepare('SELECT value FROM replacements ORDER BY rowid')
      .all()
      .map(row => unpack<ReplacementPlan>(row))
  }

  promotion():
    | {
        incarnation: Incarnation
        historyBase: number
        hasUserMessages: boolean
      }
    | undefined {
    const row = this.db
      .prepare('SELECT incarnation, history_base, has_messages FROM promotion')
      .get()
    if (row === undefined) return undefined
    return {
      incarnation: row['incarnation'] as Incarnation,
      historyBase: Number(row['history_base']),
      hasUserMessages: row['has_messages'] === 1
    }
  }

  promoteReplacement(
    plan: ReplacementPlan,
    historyBase: number,
    hasUserMessages: boolean,
    source: Incarnation
  ): void {
    this.transaction(() => {
      const prior = this.promotion()
      if (
        plan.result.to === prior?.incarnation
          ? prior?.historyBase !== historyBase
          : plan.result.from !== source ||
            historyBase <= (prior?.historyBase ?? 0)
      )
        this.rewriteHistoryGeneration()
      this.saveReplacement({ ...plan, historyBase })
      this.db.exec('DELETE FROM promotion')
      this.db
        .prepare('INSERT INTO promotion VALUES (?, ?, ?)')
        .run(plan.result.to, historyBase, Number(hasUserMessages))
      this.updateView({ refresh: true })
    })
  }

  saveReplacement(plan: ReplacementPlan): void {
    const save = () => {
      const previous = this.db
        .prepare('SELECT value FROM replacements WHERE id = ?')
        .get(plan.input.operationId)
      const prior =
        previous === undefined ? undefined : unpack<ReplacementPlan>(previous)
      const changedCommitted =
        prior?.step === 'committed' &&
        (plan.step !== 'committed' ||
          prior.result.to !== plan.result.to ||
          (plan.historyBase !== undefined &&
            prior.historyBase !== plan.historyBase) ||
          !isDeepStrictEqual(prior.definition, plan.definition) ||
          !isDeepStrictEqual(prior.resume, plan.resume) ||
          !isDeepStrictEqual(
            prior.input.historyChange,
            plan.input.historyChange
          ))
      if (changedCommitted) this.rewriteHistoryGeneration()
      this.db
        .prepare(`
        INSERT INTO replacements VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET value = excluded.value
      `)
        .run(
          plan.input.operationId,
          this.encode({
            ...plan,
            ...(prior?.historyBase !== undefined &&
            plan.historyBase === undefined
              ? { historyBase: prior.historyBase }
              : {}),
            ...(prior?.sequenceBaseline === undefined
              ? {}
              : { sequenceBaseline: prior.sequenceBaseline })
          })
        )
      if (changedCommitted) this.updateView({ refresh: true })
    }
    if (this.db.isTransaction) save()
    else this.transaction(save)
  }

  fork(id: string): { input: unknown; result: ForkOutcome } | undefined {
    const row = this.db
      .prepare('SELECT input, value FROM forks WHERE id = ?')
      .get(id)
    if (row === undefined) return undefined
    return { input: unpack({ value: row['input'] }), result: unpack(row) }
  }

  saveFork(id: string, input: unknown, result: ForkOutcome): void {
    this.write(() =>
      this.db
        .prepare(`
        INSERT INTO forks VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET value = excluded.value
      `)
        .run(id, this.encode(input), this.encode(result))
    )
  }

  setInitialFork(
    source: ResumeHandle,
    point: ForkPoint,
    ephemeral?: boolean
  ): void {
    this.saveState({
      ...this.state(),
      forkBase: {
        source,
        point,
        ...(ephemeral === undefined ? {} : { ephemeral })
      }
    })
  }

  private recordForkSeedResume(resume: ResumeHandle): void {
    const row = this.db
      .prepare(
        "SELECT position, value FROM history WHERE source = 'seed' AND binding = ? ORDER BY position DESC LIMIT 1"
      )
      .get(this.definition.incarnation)
    if (row === undefined) return
    const marker = unpack<LocalHistory<Body>>(row)
    if (marker.type !== 'change') return
    this.db
      .prepare('UPDATE history SET value = ? WHERE position = ?')
      .run(this.encode({ ...marker, resume }), Number(row['position']))
  }

  setInitialResume(resume: ResumeHandle): void {
    const state = this.state()
    this.saveState({
      ...state,
      resume,
      resumeBase: { resume, body: null, bodyVersion: null }
    })
  }

  private deferred(id: string): DeferredRow | undefined {
    const row = this.db
      .prepare('SELECT value FROM deferred_commands WHERE id = ?')
      .get(id)
    return row === undefined ? undefined : unpack(row)
  }

  deferredResult(input: DeferredCommand): CommandResult | undefined {
    const existing = this.deferred(input.id)
    if (existing === undefined) return undefined
    if (
      !isDeepStrictEqual(
        {
          ...existing.input,
          messageId: existing.input.messageId ?? existing.input.id,
          owningTurnId:
            input.owningTurnId === undefined
              ? undefined
              : existing.input.owningTurnId
        },
        { ...input, messageId: input.messageId ?? input.id }
      )
    )
      throw new Error('Command ID already has different queued input.')
    return existing.delivery ?? { delivery: 'queued' }
  }

  queueCommand(input: DeferredCommand, epoch: number): CommandResult {
    const existing = this.deferredResult(input)
    if (existing !== undefined) return existing
    const fact = deferredViewFact(input.command)
    const save = () => {
      this.db
        .prepare('INSERT INTO deferred_commands(id, value) VALUES (?, ?)')
        .run(input.id, this.encode({ input, epoch }))
      // This derived column lives in a separate table so older stores and
      // older readers keep using their existing deferred command format.
      this.db.exec(
        'CREATE TABLE IF NOT EXISTS deferred_view_facts (id TEXT PRIMARY KEY, fact)'
      )
      this.db
        .prepare('INSERT OR REPLACE INTO deferred_view_facts VALUES (?, ?)')
        .run(input.id, fact === true ? 1 : (fact ?? null))
      if (fact !== undefined) this.updateDeferredView(input.id, fact)
    }
    if (this.db.isTransaction) save()
    else this.transaction(save)
    return { delivery: 'queued' }
  }

  deferredViewFacts(): DeferredViewFacts {
    const items = new Map<string, DeferredViewFact>()
    const indexed = exists(this.db, 'deferred_view_facts')
    const legacy = this.db.prepare(
      'SELECT value FROM deferred_commands WHERE id = ?'
    )
    const rows = this.db.prepare(
      indexed
        ? `SELECT deferred_commands.id, deferred_view_facts.id AS known, fact
           FROM deferred_commands LEFT JOIN deferred_view_facts USING (id)
           WHERE finished = 0 ORDER BY deferred_commands.rowid`
        : 'SELECT id FROM deferred_commands WHERE finished = 0 ORDER BY rowid'
    )
    for (const row of rows.iterate()) {
      const id = String(row['id'])
      let fact: DeferredViewFact | undefined
      try {
        if (row['known'] !== undefined && row['known'] !== null) {
          const stored = row['fact']
          fact =
            stored === 1
              ? true
              : typeof stored === 'string'
                ? (stored as RequestId)
                : undefined
        } else {
          // Existing V8-serialized rows have no separately readable command
          // kind. Read only the legacy rows the old short-circuit would reach.
          const saved = legacy.get(id)
          if (saved === undefined) continue
          fact = deferredViewFact(unpack<DeferredRow>(saved).input.command)
        }
      } catch (cause) {
        return { items, barrier: id, unreadable: { cause } }
      }
      if (fact !== undefined) items.set(id, fact)
      if (fact === true) return { items, barrier: id }
    }
    return { items }
  }

  async unsentDeferredPrompts(): Promise<DeferredCommand[]> {
    const prompts: DeferredCommand[] = []
    for (const row of this.db
      .prepare(
        'SELECT value FROM deferred_commands WHERE finished = 0 ORDER BY rowid'
      )
      .all()) {
      const { input } = unpack<DeferredRow>(row)
      if (!isPrompt(input.command)) continue
      const saved = await this.ledger.getCommand(input.id)
      if (
        saved === null ||
        saved.unsubmitted ||
        saved.result?.delivery === 'not-written'
      )
        prompts.push(input)
    }
    return prompts
  }

  savedPrompt(id: string): CommandEntry | undefined {
    const entry = this.readCommandEntry(id)
    return entry?.command.type === 'prompt' ? entry : undefined
  }

  hasPendingDeferredCommands(): boolean {
    return (
      this.db
        .prepare('SELECT 1 FROM deferred_commands WHERE finished = 0 LIMIT 1')
        .get() !== undefined
    )
  }

  hasHeldDeferredCommands(
    requests: ReadonlyMap<RequestId, OpenRequest> | undefined
  ): boolean {
    for (const row of this.db
      .prepare('SELECT value FROM deferred_commands WHERE finished = 0')
      .iterate()) {
      if (isHeldQueueCommand(unpack<DeferredRow>(row).input.command, requests))
        return true
    }
    return false
  }

  nextDeferredCommand(
    epoch: number,
    idle: boolean,
    seq: Seq,
    admit: (item: DeferredCommand) => boolean = () => true
  ): DeferredCommand | undefined {
    for (const row of this.db
      .prepare(
        'SELECT value FROM deferred_commands WHERE finished = 0 ORDER BY rowid'
      )
      .iterate()) {
      const {
        input,
        epoch: savedBy,
        delivery,
        dispatchedAt
      } = unpack<DeferredRow>(row)
      if (savedBy >= epoch || !admit(input)) continue
      // An admitted prompt holds the queue until its own turn starts or
      // the command is refused, including after a host replacement.
      if (delivery !== undefined || (isPrompt(input.command) && !idle))
        return undefined
      if (dispatchedAt === undefined)
        this.write(() =>
          this.db
            .prepare('UPDATE deferred_commands SET value = ? WHERE id = ?')
            .run(
              this.encode({ input, epoch: savedBy, dispatchedAt: seq }),
              input.id
            )
        )
      return input
    }
    return undefined
  }

  finishDeferredCommand(
    id: string,
    delivery: CommandResult,
    dispatchedAt: Seq
  ): void {
    const current = this.deferred(id)
    if (current === undefined || current.delivery !== undefined) return
    const finished = !waitsForDeferredTurn(current.input, delivery)
    this.write(() =>
      this.db
        .prepare(
          'UPDATE deferred_commands SET value = ?, finished = max(finished, ?) WHERE id = ?'
        )
        .run(
          this.encode({
            ...current,
            delivery,
            dispatchedAt: current.dispatchedAt ?? dispatchedAt
          }),
          Number(finished),
          id
        )
    )
    if (finished) this.updateDeferredView(id, null)
  }

  private declare writeSample: boolean | undefined
  private declare rawInsertMs: number
  private declare mainInsertMs: number
  private declare lookupInsertMs: number
  private declare beginMs: number
  private declare commitMs: number
  private declare writeError: unknown

  private sampleWrite(): void {
    this.writeSample = true
    this.rawInsertMs = this.mainInsertMs = this.lookupInsertMs = 0
    this.beginMs = this.commitMs = 0
    this.writeError = undefined
  }

  writeDiagnostics(): string {
    const error = this.writeError
    const db = this.db instanceof SessionDatabase ? this.db : undefined
    const code =
      error instanceof Error &&
      'errcode' in error &&
      typeof error.errcode === 'number'
        ? ` sqliteExtendedCode=${error.errcode}`
        : ''
    return `connectionId=${db?.connectionId ?? 'unknown'} storeDevice=${db?.device ?? 'unknown'} storeInode=${db?.inode ?? 'unknown'} journalMode=${db?.journalMode ?? 'unknown'} openMs=${db?.openMs.toFixed(1) ?? 'unknown'} pragmaMs=${db?.pragmaMs.toFixed(1) ?? 'unknown'} beginSqlMs=${this.beginMs.toFixed(1)} rawInsertMs=${this.rawInsertMs.toFixed(1)} mainInsertMs=${this.mainInsertMs.toFixed(1)} lookupInsertMs=${this.lookupInsertMs.toFixed(1)} commitSqlMs=${this.commitMs.toFixed(1)}${code}`
  }

  private transaction(work: () => void | boolean): void {
    const started = this.writeSample ? performance.now() : 0
    try {
      this.db.exec('BEGIN IMMEDIATE')
    } finally {
      if (this.writeSample) this.beginMs += performance.now() - started
    }
    try {
      const result = work() === false ? 'ROLLBACK' : 'COMMIT'
      this.finishTransaction(result)
    } catch (error) {
      this.finishTransaction('ROLLBACK')
      throw error
    }
  }

  nextHistoryPosition(after: number, through: number): number | undefined {
    const row = this.db
      .prepare(
        'SELECT position FROM history WHERE position > ? AND position <= ? ORDER BY position LIMIT 1'
      )
      .get(after, through)
    return row === undefined ? undefined : Number(row['position'])
  }

  historyRevision(): number {
    return Number(
      this.db.prepare('SELECT max(position) AS revision FROM history').get()?.[
        'revision'
      ] ?? 0
    )
  }

  loadLegacyHandoff(plan: ReplacementPlan): void {
    const prompt = plan.input.firstPrompt
    if (prompt === undefined) return
    const legacyId =
      plan.result.firstPromptCommandId ??
      `replacement/${plan.input.operationId}`
    const started = this.promptStart(legacyId)
    const state = this.state()
    const pending =
      plan.result.firstPrompt === 'pending' ||
      (started !== undefined && started.turnId === state.activeTurnId)
    const completed =
      started !== undefined &&
      this.db
        .prepare(
          `SELECT history.position, history.value FROM history_lookup JOIN history USING (position)
         WHERE kind = 'turn-completed' AND id = ? AND history_lookup.binding = ?
           AND source = 'keeper'`
        )
        .all(started.turnId, this.definition.incarnation)
        .some(row =>
          unpack<Extract<LocalHistory<Body>, { type: 'batch' }>>(
            row
          ).batch.display.some(
            ({ event }) =>
              event.type === 'turn.completed' &&
              event['turnId'] === started.turnId &&
              event['outcome'] === 'completed'
          )
        )
    const marker = historyChange(plan.input.historyChange)?.event.type
    const { text } = prompt
    const replaceEnding =
      (marker === 'session.compacted' || marker === 'session.restored') &&
      (text === legacyConversationEnd ||
        text.endsWith(`\n${legacyConversationEnd}`))
    this.saveState({
      ...state,
      pendingHandoff:
        pending && !completed
          ? {
              text: replaceEnding
                ? text.slice(0, -legacyConversationEnd.length) +
                  earlierConversationEnd
                : text,
              legacyId,
              operationId: plan.input.operationId
            }
          : null
    })
  }

  preparePromotion(
    predecessor: HistorySummary,
    predecessorRows: number,
    plan: ReplacementPlan,
    inheritedHandoff?: SavedState<Body>['pendingHandoff']
  ): void {
    this.transaction(() => {
      this.saveState({
        ...this.state(),
        pendingHandoff:
          plan.input.firstPrompt === undefined
            ? (inheritedHandoff ?? null)
            : {
                text: plan.input.firstPrompt.text,
                operationId: plan.input.operationId
              }
      })
      const entries: HistoryEntry<Body>[] = [
        {
          type: 'change',
          incarnation: this.definition.incarnation,
          definition: plan.definition,
          resume: plan.resume,
          cursor: { entry: 0, eventIndex: null },
          change: plan.input.historyChange
        },
        ...this.history(false)
      ]
      this.advanceHistory(entries.length, entries, {
        predecessor: {
          ...predecessor,
          ...(predecessor.active === undefined
            ? {}
            : {
                active: movePointers(predecessor.active, predecessorRows + 1)
              })
        },
        resetSettings: true
      })
    })
  }

  readerCache(): ReaderCache | undefined {
    try {
      const state = this.state()
      // A fork's seed row is rewritten when its first resume handle arrives.
      if (state.forkBase !== undefined && state.resume === undefined) return
      const row = this.db
        .prepare('SELECT value FROM reader_cache_v2 WHERE id = 1')
        .get()
      if (row?.['value'] == null) return
      const value = deserialize(row['value'] as Uint8Array) as unknown
      return validReaderCache(value, this.definition.sessionId)
        ? value
        : undefined
    } catch {
      return
    }
  }

  private derivedFile(): DerivedFile | undefined {
    if (this.derived !== undefined) return this.derived
    const file = openDerivedFile(this.directory, storeBusyTimeoutMs)
    if (file !== undefined) this.derived = file
    return file
  }

  /** The derived file is opened by the first use of a message slot. */
  messageTailIndex(): MessageTailStore {
    return new MessageTailStore(this.db, undefined, () => {
      const file = this.derivedFile()
      if (file === undefined)
        throw new DerivedFilePending('The derived file is being prepared.')
      return file.db
    })
  }

  /** Saves a copy of the derived file when its last one has fallen behind. */
  saveIndexCopy(): Promise<void> | undefined {
    if (!existsSync(join(this.directory, derivedFileName))) return undefined
    if (this.derivedFile() === undefined) return undefined
    const head = this.messageTailIndex().seekMetadata(0)
    return head === undefined
      ? undefined
      : this.derived?.saveCopy(`${head.logic} ${head.epoch}`, head.cursor)
  }

  /** What to throw for an error met while reading or writing the index. */
  indexFailure(error: unknown): unknown {
    return this.derived === undefined ? error : this.derived.failure(error)
  }

  pendingHistoryRepairs(): readonly HistoryRepair[] {
    return pendingHistoryRepairs(this.db)
  }

  async repairSavedHistory(
    repair: HistoryRepair,
    signal?: AbortSignal,
    reportUnreadable?: (position: number) => void
  ): Promise<boolean> {
    const work =
      repair === 'codex-tool-page'
        ? repairCodexToolPages(this.db)
        : repairGrokFinishedTools(this.db, reportUnreadable)
    await runHistoryRepair(work, signal)
    return changedHistoryRepair(this.db, repair)
  }

  finishHistoryRepair(repair: HistoryRepair): void {
    finishHistoryRepair(this.db, repair)
  }

  invalidateRepairedHistory(grok: boolean): void {
    this.transaction(() => {
      for (const cache of ['recent_messages', 'reader_cache_v2'])
        if (exists(this.db, cache)) this.db.exec(`DELETE FROM ${cache}`)
      if (grok && exists(this.db, 'turn_index_v1'))
        this.db.exec('DELETE FROM turn_index_v1')
      // A replaced store has no derived file, and none is made for it here.
      // The repair's new epoch refuses what a file still to be prepared holds.
      const tail =
        existsSync(join(this.directory, derivedFileName)) &&
        this.derivedFile() !== undefined
          ? this.messageTailIndex()
          : new MessageTailStore(this.db)
      tail.invalidateForRepair()
    })
  }

  /**
   * One row of the derived turn index (row 0 its head, then its
   * checkpoints), or undefined when absent or unreadable. A cache, never a
   * saved format: a reader rebuilds it from the log.
   */
  turnIndexRow(id: number, maxBytes?: number): unknown {
    try {
      const exists = this.db
        .prepare(
          "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'turn_index_v1'"
        )
        .get()
      if (exists === undefined) return undefined
      const row = this.db
        .prepare(
          maxBytes === undefined
            ? 'SELECT value FROM turn_index_v1 WHERE id = ?'
            : 'SELECT value FROM turn_index_v1 WHERE id = ? AND length(value) <= ?'
        )
        .get(...(maxBytes === undefined ? [id] : [id, maxBytes]))
      return row?.['value'] == null
        ? undefined
        : deserialize(row['value'] as Uint8Array)
    } catch {
      return undefined
    }
  }

  forkIndexRow(id: number): unknown {
    try {
      if (!exists(this.db, 'fork_index_v1')) return undefined
      const row = this.db
        .prepare('SELECT value FROM fork_index_v1 WHERE id = ?')
        .get(id)
      return row === undefined
        ? undefined
        : deserialize(row['value'] as Uint8Array)
    } catch {
      return undefined
    }
  }

  saveForkIndexRows(rows: readonly { id: number; value: unknown }[]): void {
    const values = rows.map(({ id, value }) => [id, serialize(value)] as const)
    this.db.exec(
      'CREATE TABLE IF NOT EXISTS fork_index_v1 (id INTEGER PRIMARY KEY, value BLOB NOT NULL)'
    )
    const upsert = this.db.prepare(
      'INSERT OR REPLACE INTO fork_index_v1 VALUES (?, ?)'
    )
    this.transaction(() => {
      for (const [id, value] of values) upsert.run(id, value)
    })
  }

  /** Writes turn index rows; `fresh` drops every earlier row first. */
  saveTurnIndex(
    rows: readonly { id: number; position: number; value: unknown }[],
    fresh: boolean
  ): void {
    if (this.db.isTransaction)
      throw new Error('The turn index cannot join a history transaction.')
    this.db.exec(
      'CREATE TABLE IF NOT EXISTS turn_index_v1 (id INTEGER PRIMARY KEY, position INTEGER NOT NULL, value BLOB NOT NULL)'
    )
    const write = this.db.prepare(
      'INSERT OR REPLACE INTO turn_index_v1 (id, position, value) VALUES (?, ?, ?)'
    )
    this.db.exec('BEGIN IMMEDIATE')
    try {
      if (fresh) this.db.exec('DELETE FROM turn_index_v1')
      for (const row of rows)
        write.run(row.id, row.position, serialize(row.value))
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  /** A bounded batch of earliest saved row positions for the restore index. */
  stageRestoreIds(
    epoch: string,
    ids: ReadonlyMap<string, number>,
    progress: unknown
  ): void {
    if (this.db.isTransaction)
      throw new Error('The restore index cannot join a history transaction.')
    this.db.exec(`CREATE TABLE IF NOT EXISTS turn_restore_ids (
      key INTEGER PRIMARY KEY, epoch INTEGER NOT NULL, position INTEGER NOT NULL
    )`)
    this.db.exec(`CREATE TABLE IF NOT EXISTS turn_restore_row_progress (
      id INTEGER PRIMARY KEY CHECK (id = 0), value BLOB NOT NULL
    )`)
    const write = this.db.prepare(`
      INSERT INTO turn_restore_ids VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET position =
        CASE WHEN epoch = excluded.epoch THEN min(position, excluded.position)
        ELSE excluded.position END, epoch = excluded.epoch
    `)
    const generation = restoreKey(`restore-id-rows/${epoch}`)
    const checkpoint = serialize(progress)
    this.db.exec('BEGIN IMMEDIATE')
    try {
      for (const [id, position] of ids)
        write.run(restoreKey(id), generation, position)
      this.db
        .prepare(
          'INSERT OR REPLACE INTO turn_restore_row_progress VALUES (0, ?)'
        )
        .run(checkpoint)
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  restoreIdsProgress(): unknown {
    try {
      for (const name of ['turn_restore_ids', 'turn_restore_row_progress'])
        if (
          !this.db
            .prepare(
              "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?"
            )
            .get(name)
        )
          return undefined
      const row = this.db
        .prepare('SELECT value FROM turn_restore_row_progress WHERE id = 0')
        .get()
      return row?.['value'] == null
        ? undefined
        : deserialize(row['value'] as Uint8Array)
    } catch {
      return undefined
    }
  }

  hasRestorePrefixIds(
    epoch: string,
    through: number,
    ids: readonly string[]
  ): boolean {
    // A missing or damaged table throws to the exact restore fallback.
    const query = this.db.prepare(`
      SELECT 1 FROM turn_restore_ids
      WHERE key IN (${ids.map(() => '?').join(',')}) AND epoch = ? AND position <= ?
      LIMIT 1
    `)
    return (
      query.get(
        ...ids.map(restoreKey),
        restoreKey(`restore-id-rows/${epoch}`),
        through
      ) !== undefined
    )
  }

  saveReaderCache(
    value: ReaderCache,
    replaceInvalid = false,
    timing?: StoreSlice
  ): void {
    const state = this.state()
    if (state.forkBase !== undefined && state.resume === undefined) return
    if (this.db.isTransaction)
      throw new Error('Reader cache cannot join a history transaction.')
    if (
      value.tail.incarnation !== this.definition.incarnation ||
      value.tail.position > this.historyRevision()
    )
      return
    if (replaceInvalid) {
      const valid = this.readerCache()
      if (
        valid !== undefined &&
        valid.epoch === value.epoch &&
        valid.tail.position >= value.tail.position
      )
        return
    }
    if (this.readerCacheWrite === undefined) {
      const exists = this.db
        .prepare(
          "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'reader_cache_v2'"
        )
        .get()
      if (exists === undefined)
        this.db.exec(
          'CREATE TABLE reader_cache_v2 (id INTEGER PRIMARY KEY, position INTEGER NOT NULL, value BLOB NOT NULL)'
        )
      this.readerCacheWrite = this.db.prepare(`
        INSERT INTO reader_cache_v2 (id, position, value) VALUES (1, ?, ?)
        ON CONFLICT(id) DO UPDATE SET position = excluded.position, value = excluded.value
        WHERE excluded.position > reader_cache_v2.position
          OR ? = 1
      `)
    }
    timing?.phase('openValidate')
    const bytes = serialize(value)
    timing?.phase('serialize')
    this.readerCacheWrite.run(
      value.tail.position,
      bytes,
      Number(replaceInvalid)
    )
  }

  historyDataVersion(): number {
    this.dataVersionStatement ??= this.db.prepare('PRAGMA data_version')
    return Number(this.dataVersionStatement.get()?.['data_version'])
  }

  historyGeneration(): { id: string; rewrite: string | null } {
    const row = this.db
      .prepare('SELECT id, rewrite FROM history_generation')
      .get()
    return {
      id: String(row?.['id']),
      rewrite: (row?.['rewrite'] ?? null) as string | null
    }
  }

  private rewriteHistoryGeneration(): void {
    this.db.exec(
      'UPDATE history_generation SET rewrite = lower(hex(randomblob(16)))'
    )
  }

  /** The store's history version: its salt and counter (see store-migrations/history-version.ts). */
  historyVersion(): string {
    const row = this.db.prepare('SELECT value, salt FROM history_version').get()
    return `${String(row?.['salt'])}:${String(row?.['value'])}`
  }

  historySummary(): HistorySummary {
    const row = this.db.prepare('SELECT value FROM history_head').get()
    return row?.['value'] == null ? {} : unpack(row)
  }

  /** Older checkpoints skipped malformed approval bodies. Repair only their lifecycle facts. */
  restoreApprovalFacts(): void {
    const rows = this.db.prepare(`
      SELECT history_lookup.id, history.position, history.value FROM history_lookup JOIN history USING (position)
      WHERE kind = 'approval' ORDER BY history.position
    `)
    const latest = new Map<
      string,
      {
        fact: NonNullable<ReturnType<typeof savedApprovalFact>>
        readable: boolean
      }
    >()
    for (const row of rows.iterate()) {
      const decoded = decodeHistoryBlob<LocalHistory<Body>>(
        row['value'] as Uint8Array,
        'row',
        readableHistoryRow
      )
      if (decoded.issue !== undefined) {
        latest.delete(String(row['id']))
        continue
      }
      if (decoded.value.type !== 'change') continue
      const fact = savedApprovalFact(decoded.value.change)
      if (fact !== undefined)
        latest.set(fact.approvalId, {
          fact,
          readable: logEntrySchema.safeParse(decoded.value.change).success
        })
    }
    const unreadable = [...latest.values()].filter(({ readable }) => !readable)
    if (unreadable.length === 0) return
    const summary = this.historySummary()
    let changed = false
    for (const { fact } of unreadable) {
      if (fact.type === 'approval.resolved') {
        if (summary.openApprovals?.delete(fact.approvalId)) changed = true
      } else if (!summary.openApprovals?.has(fact.approvalId)) {
        summary.openApprovals ??= new Map()
        summary.openApprovals.set(fact.approvalId, {
          turnId: fact.turnId,
          turnEnded:
            fact.turnId !== undefined &&
            summary.lastCompletedTurn === fact.turnId,
          ...(fact.blocking === false ? { blocking: false as const } : {})
        })
        changed = true
      }
    }
    if (changed) {
      this.db
        .prepare('UPDATE history_head SET value = ?')
        .run(serialize(summary))
      this.updateView({ summary })
    }
  }

  private advanceHistory(
    count: number,
    added: readonly HistoryEntry<Body>[] = [],
    change?: {
      resetSettings?: true
      forkResume?: ResumeHandle
      seed?: true
      predecessor?: HistorySummary
    }
  ): void {
    let hasUserMessages = false
    const quits: string[] = []
    const inputs = added.flatMap<HistoryEntry<Body>>(row => {
      if (row.type === 'batch') {
        for (const { event } of row.batch.display)
          if (event.type === 'message.user') hasUserMessages = true
        const display = row.batch.display.filter(({ event }) =>
          summaryEvent(event.type)
        )
        return display.length > 0 ||
          row.batch.settings?.some(output => output.result.kind === 'applied')
          ? [{ ...row, batch: { ...row.batch, display, raw: [] } }]
          : []
      }
      const data = row.change
      if (data === null || typeof data !== 'object' || Array.isArray(data))
        return []
      const marker = data['turnId']
      if (data['kind'] === 'quit-turn' && typeof marker === 'string')
        quits.push(marker)
      const wrapped = data['event']
      return summaryEvent(data['type']) ||
        data['type'] === 'session.selection' ||
        (wrapped !== null &&
          typeof wrapped === 'object' &&
          !Array.isArray(wrapped) &&
          summaryEvent(wrapped['type']))
        ? [row]
        : []
    })
    if (
      inputs.length === 0 &&
      !hasUserMessages &&
      change === undefined &&
      quits.length === 0
    ) {
      return
    }
    const summary = change?.predecessor ?? this.historySummary()
    if (change?.seed) {
      const ids = [
        ...new Set(
          added.flatMap(row =>
            row.resume === undefined ? [] : [row.resume.vendorSessionId]
          )
        )
      ]
      if (ids.length > 0) summary.seedVendorIds = ids
    }
    if (quits.length > 0) {
      summary.quitTurns ??= new Set()
      for (const turn of quits) summary.quitTurns.add(turn)
    }
    if (hasUserMessages) summary.hasUserMessages = true
    const marked =
      change?.predecessor === undefined
        ? (summary.active?.compacted ?? [])
        : undefined
    if (change?.resetSettings) {
      delete summary.settings
      delete summary.selectionIssue
    }
    if (inputs.length > 0) {
      const sessionId = this.definition.sessionId
      const projected = projectHistory(sessionId, {
        definition: this.definition,
        entries: inputs,
        historyRevision: count,
        resume: undefined
      })
      let active =
        summary.active ??
        emptyPointers(summary.projection === undefined ? 0 : undefined)
      for (const entry of projected.entries)
        active = advancePointers(
          active,
          entry,
          projected.cursors.get(entry.id)?.entry ?? 0,
          projected.unconfirmed
        )
      summary.active = active
      const entries = projected.entries.map(entry => {
        if (entry.type === 'session.forked') {
          summary.openTools?.clear()
          summary.openHelpers?.clear()
          summary.openCompactions?.clear()
          summary.openApprovals?.clear()
          summary.openWork?.clear()
        }
        if (entry.type === 'session.started' && summary.start === undefined)
          summary.start = {
            at: entry.at,
            model: entry.model,
            folder: entry.folder
          }
        else if (
          entry.type === 'session.forked' &&
          entry.sessionId === sessionId
        )
          summary.forkedFrom = entry.from
        if (observesQueue(entry.type)) {
          summary.observedQueue ??= initialObservedQueue()
          observeQueueEntry(summary.observedQueue, entry)
        }
        const approval = savedApprovalFact(
          entry.type === 'raw' && entry.issue !== undefined
            ? entry.frame
            : entry
        )
        if (approval?.type === 'approval.requested') {
          summary.openApprovals ??= new Map()
          summary.openApprovals.set(approval.approvalId, {
            turnId: approval.turnId,
            turnEnded: false,
            ...(approval.blocking === false ? { blocking: false as const } : {})
          })
        } else if (approval?.type === 'approval.resolved') {
          summary.openApprovals?.delete(approval.approvalId)
        }
        switch (entry.type) {
          case 'tool.started':
            summary.openTools ??= new Set()
            summary.openTools.add(entry.toolCallId)
            break
          case 'tool.completed':
            summary.openTools?.delete(entry.toolCallId)
            break
          case 'helper.started':
            summary.openHelpers ??= new Map()
            summary.openHelpers.set(entry.helperId, entry.turnId)
            break
          case 'helper.completed':
            summary.openHelpers?.delete(entry.helperId)
            break
          case 'compaction.started':
            summary.openCompactions ??= new Map()
            summary.openCompactions.set(entry.attemptId, entry.turnId)
            break
          case 'compaction.finished':
            summary.openCompactions?.delete(entry.attemptId)
            break
          case 'goal.updated':
            summary.goal = entry.goal
            break
          // A fork's own history starts with no goal.
          case 'session.forked':
            if (entry.sessionId === sessionId) summary.goal = null
            break
          // The new conversation starts with no goal; a relaunch of the same
          // one keeps it.
          case 'goal.cleared':
          case 'session.compacted':
          case 'session.restored':
          case 'session.rebound':
          case 'session.switched':
            summary.goal = null
            break
          case 'work.changed':
            summary.openWork ??= new Map()
            summary.openWork.delete(entry.work.workId)
            summary.openWork.set(entry.work.workId, entry.work)
            break
          case 'work.ended':
            summary.openWork?.delete(entry.workId)
            break
          case 'turn.completed':
            summary.lastCompletedTurn = entry.turnId
            for (const approval of summary.openApprovals?.values() ?? [])
              if (
                approval.turnId !== undefined &&
                approval.turnId === entry.turnId
              )
                approval.turnEnded = true
            for (const [id, turn] of summary.openCompactions ?? [])
              if (turn === null || turn === entry.turnId)
                summary.openCompactions?.delete(id)
            break
        }
        if (entry.type === 'turn.completed') {
          const cut =
            entry.turnId !== undefined &&
            summary.quitTurns?.delete(entry.turnId) === true &&
            (entry.outcome === 'stopped' || entry.outcome === 'failed')
          const completion = cut ? { ...entry, cutOffAt: entry.at } : entry
          summary.lastTurnEntry =
            entry.turnId === undefined || change?.seed ? null : completion
          return completion
        }
        return entry
      })
      if (
        entries.some(
          entry =>
            affectsSessionState(entry.type) ||
            entry.type === 'message.user' ||
            (entry.type === 'raw' &&
              entry.issue !== undefined &&
              savedApprovalFact(entry.frame) !== undefined)
        )
      ) {
        summary.projection ??= initialHistoryState(sessionId)
        advanceHistoryState(
          summary.projection,
          sessionId,
          entries,
          (record, entry) => {
            summary.leftAtOpen = applyLeftAtOpen(
              summary.leftAtOpen ?? emptyLeftAtOpen,
              record,
              entry
            )
          }
        )
      }
      let selectionIssue: string | undefined
      const configured = configuredSessionSettings(
        {
          definition: this.definition,
          entries: inputs
        },
        reason => {
          selectionIssue ??= reason
        }
      )
      if (configured !== this.definition.settings) {
        summary.settings = configured
        delete summary.selectionIssue
      }
      if (selectionIssue !== undefined) summary.selectionIssue = selectionIssue
    }
    const ephemeral = reportedForkEphemeral(change?.forkResume)
    if (ephemeral !== undefined && summary.forkedFrom !== undefined)
      summary.forkedFrom = { ...summary.forkedFrom, ephemeral }
    this.db
      .prepare('UPDATE history_head SET value = ?')
      .run(this.encode(summary))
    const marks = summary.active?.compacted ?? []
    if (marks !== marked && (marks.length > 0 || marked?.length !== 0))
      this.saveCompactionMarks(marks)
    this.updateView({ summary })
  }

  /**
   * The compactions that still count, on their own: a read says where the
   * active conversation begins without decoding the summary they come from.
   */
  compactionMarks(): readonly CompactionMark[] {
    if (!exists(this.db, 'compaction_marks')) return []
    const row = this.db.prepare('SELECT value FROM compaction_marks').get()
    return row === undefined ? [] : unpack(row)
  }

  private saveCompactionMarks(marks: readonly CompactionMark[]): void {
    if (!exists(this.db, 'compaction_marks')) {
      if (marks.length === 0) return
      this.db.exec('CREATE TABLE compaction_marks (value BLOB NOT NULL)')
    }
    this.db.exec('DELETE FROM compaction_marks')
    if (marks.length > 0)
      this.db
        .prepare('INSERT INTO compaction_marks VALUES (?)')
        .run(this.encode(marks))
  }

  /** Whether this store has the type index. A store that does not is read in full. */
  hasHistoryType(): boolean {
    this.typeTable ??=
      this.db
        .prepare(
          "SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'history_type'"
        )
        .get() !== undefined
    return this.typeTable
  }

  /** The last history position whose type rows are filled from the start. */
  typedThrough(): number {
    return this.hasHistoryType() ? (this.historyTypeMark() ?? 0) : 0
  }

  private historyTypeMark(): number | undefined {
    const row = this.db.prepare('SELECT position FROM history_type_mark').get()
    return row === undefined ? undefined : Number(row['position'])
  }

  /**
   * Fills the type index through `through`, committing the marker with each
   * chunk before yielding. A concurrent fill can advance the marker while
   * this one waits. A missing or stalled marker leaves the index unusable.
   */
  async ensureHistoryTypes(
    through = this.historyRevision(),
    timing?: StoreWork
  ): Promise<boolean> {
    if (!this.hasHistoryType()) return false
    for (;;) {
      const from = this.historyTypeMark()
      if (from === undefined) return false
      if (from >= through) return true
      const to = Math.min(from + 2_000, through)
      const slice = timing?.start()
      let reached = from
      try {
        this.transaction(() => {
          // A single saved row can exceed this budget. Decode and index it
          // alone before yielding, so a chunk never holds a page of payloads.
          const byteBudget = 1024 * 1024
          let bytes = 0
          const rows = this.historyRows(
            true,
            'WHERE history.position > ? AND history.position <= ? ORDER BY history.position'
          ).iterate(from, to)
          const entries = this.iterateHistory(rows, undefined, true, length => {
            bytes += length
          })
          for (const entry of entries) {
            slice?.phase('historyDecode')
            const decoded = {
              providerId: entry.definition.providerId,
              ...(entry.decodeIssues === undefined
                ? {}
                : { decodeIssues: entry.decodeIssues })
            }
            if (entry.type === 'batch')
              this.rememberTypes(entry.cursor.entry, {
                display: entry.batch.display,
                raw: entry.batch.raw,
                ...(entry.batch.starts === undefined
                  ? {}
                  : { starts: entry.batch.starts }),
                ...decoded
              })
            else
              this.rememberTypes(entry.cursor.entry, {
                change: entry.change,
                ...decoded
              })
            reached = entry.cursor.entry
            slice?.phase('historyIndex')
            if (
              bytes >= byteBudget ||
              entry.decodeIssues?.some(issue => issue.part === 'raw')
            )
              break
          }
          this.db
            .prepare(
              'UPDATE history_type_mark SET position = ? WHERE position < ?'
            )
            .run(reached, reached)
        })
        if (reached === from || (this.historyTypeMark() ?? 0) < reached)
          return false
        if (reached === through) return true
      } finally {
        slice?.end('indexTransaction')
      }
      await backgroundTurn()
    }
  }

  /** Display bytes of a small saved range before fetching its values. */
  displayHistoryBytes(after: number, through: number): number {
    const row = this.db
      .prepare(
        'SELECT coalesce(sum(length(value)), 0) AS bytes FROM history WHERE position > ? AND position <= ?'
      )
      .get(after, through)
    return Number(row?.['bytes'] ?? 0)
  }

  /** Positions in `(after, through]` that carry one of `types`, in log order. */
  historyTypePositions(
    types: readonly string[],
    after: number,
    through: number,
    limit?: number
  ): number[] {
    if (!this.hasHistoryType() || types.length === 0 || after >= through)
      return []
    if (limit !== undefined) {
      // Each type has its own contiguous index range. Read at most a page
      // from each range before merging them in conversation order.
      const read = this.db.prepare(`
        SELECT DISTINCT position FROM history_type
        WHERE type = ? AND position > ? AND position <= ?
        ORDER BY position LIMIT ?
      `)
      const positions = new Set<number>()
      for (const type of types)
        for (const row of read.all(type, after, through, limit))
          positions.add(Number(row['position']))
      return [...positions].sort((a, b) => a - b).slice(0, limit)
    }
    const marks = types.map(() => '?').join(', ')
    return this.db
      .prepare(
        `SELECT DISTINCT position FROM history_type
         WHERE type IN (${marks}) AND position > ? AND position <= ?
         ORDER BY position`
      )
      .all(...types, after, through)
      .map(row => Number(row['position']))
  }

  /**
   * The rows at `positions`, in that order. `bindings` decodes them as a
   * snapshot took them.
   */
  historyAt(
    positions: readonly number[],
    raw: HistoryRaw,
    bindings?: ReturnType<DurableSessionStore<Body>['savedBindings']>
  ): readonly HistoryEntry<Body>[] {
    const entries: HistoryEntry<Body>[] = []
    for (let index = 0; index < positions.length; index += 200) {
      const chunk = positions.slice(index, index + 200)
      const marks = chunk.map(() => '?').join(', ')
      entries.push(
        ...this.unpackHistory(
          this.historyRows(
            raw,
            `WHERE position IN (${marks}) ORDER BY position`
          ).iterate(...chunk),
          bindings,
          raw
        )
      )
    }
    return entries
  }

  private indexType(type: string, position: number, offset: number): void {
    this.insertType ??= this.db.prepare(
      'INSERT OR IGNORE INTO history_type (type, position, offset) VALUES (?, ?, ?)'
    )
    this.insertType.run(type, position, offset)
  }

  /** Advances the contiguous mark when `position` is the next untyped row. */
  private noteTyped(position: number): void {
    if (!this.hasHistoryType()) return
    this.advanceTypeMark ??= this.db.prepare(
      'UPDATE history_type_mark SET position = ? WHERE position = ?'
    )
    this.advanceTypeMark.run(position, position - 1)
  }

  /**
   * Records one slot. Diagnostic raws are candidates for every typed walk.
   * A request for raw entries scans the whole log.
   */
  private indexProjected(
    position: number,
    offset: number,
    projected: ProjectedTypes,
    frame?: unknown
  ): void {
    for (const type of projected.types)
      if (type !== 'raw') this.indexType(type, position, offset)
    if (
      projected.rawApproval ||
      (projected.diagnostic && savedApprovalFact(frame) !== undefined)
    )
      this.indexType('raw-approval', position, offset)
    if (projected.diagnostic)
      this.indexType(historyTypeCandidate, position, offset)
  }

  /**
   * Records the projected types of one committed row. A wrapper is its inner
   * event, plus `notice` when the wrapper generates one. A display event is
   * the type `projectHistory` emits, not the label stored on an event that
   * fails to parse. Raw approval frames use `raw-approval` so session-state
   * reads can find them. Decode failures mark the row as a candidate.
   */
  private rememberTypes(
    position: number,
    parts: {
      display?: readonly { readonly event?: object }[]
      raw?: readonly { readonly frame?: unknown }[]
      starts?: readonly unknown[]
      change?: unknown
      providerId?: string
      decodeIssues?: readonly { readonly raw: unknown }[]
    }
  ): void {
    if (!this.hasHistoryType()) return
    const providerId = parts.providerId ?? this.definition.providerId
    for (const [offset, item] of (parts.display ?? []).entries()) {
      const event = item.event
      if (event === undefined)
        this.indexProjected(position, offset, {
          types: ['raw'],
          diagnostic: true
        })
      else
        this.indexProjected(
          position,
          offset,
          projectedDisplayTypes(event, providerId),
          event
        )
    }
    for (const [offset, frame] of (parts.raw ?? []).entries())
      if (savedApprovalFact(frame.frame) !== undefined)
        this.indexType('raw-approval', position, offset)
    if (parts.change !== undefined)
      this.indexProjected(
        position,
        -1,
        projectedChangeTypes(parts.change as JsonValue),
        parts.change
      )
    for (const offset of (parts.starts ?? []).keys())
      this.indexType('prompt-start', position, offset)
    const issues = parts.decodeIssues ?? []
    if (issues.length === 0) return
    this.indexType(historyTypeCandidate, position, -2)
    if (issues.some(issue => savedApprovalFact(issue.raw) !== undefined))
      this.indexType('raw-approval', position, -2)
  }

  private lookup(
    kind: LookupKind,
    id: string,
    binding: Incarnation,
    position: number,
    offset = -1,
    detail: string | null = null
  ): void {
    this.insertLookup ??= this.db.prepare(
      'INSERT OR IGNORE INTO history_lookup VALUES (?, ?, ?, ?, ?, ?)'
    )
    this.insertLookup.run(kind, id, binding, position, offset, detail)
  }

  private writeHistory(
    source: HistorySource,
    row: StoredHistory<Body>,
    seq: Seq | null,
    messageKey?: string,
    rawBudget?: ReturnType<typeof rawHistoryWriteBudget>,
    timing?: StoreSlice
  ): number {
    const binding = row.incarnation
    let value: LocalHistory<Body>
    let raw: JsonValue | HistoryBatch<Body>['raw'] | undefined
    if (row.type === 'batch') {
      const { raw: frames, ...batch } = row.batch
      if (frames.length > 0) raw = frames
      value = {
        type: 'batch',
        resume: row.resume,
        batch: { ...batch, raw: [] },
        ...(frames.length === 0
          ? {}
          : { rawKeys: frames.map(frame => frame.key) })
      }
    } else if (rawChange(row.change)) {
      raw = row.change
      value = {
        type: 'change',
        resume: row.resume,
        change: { ...fieldsOf(row.change), frame: null } as JsonValue
      }
    } else {
      value = {
        type: 'change',
        resume: row.resume,
        change: row.change
      }
    }

    // A new row's raw companion precedes the history insert. Raw inserted
    // at an existing history position is a rewrite instead.
    const position = this.historyRevision() + 1
    let started = this.writeSample ? performance.now() : 0
    try {
      if (raw !== undefined) {
        const bytes = this.encode(raw)
        const grokToolUpdate =
          (source === 'keeper' || source === 'seed') &&
          row.definition.providerId === grokProviderId &&
          row.type === 'batch' &&
          row.batch.raw.some(({ frame }) => {
            const method = fieldsOf(frame)?.['method']
            if (
              method !== 'session/update' &&
              method !== '_x.ai/session/update' &&
              method !== '_x.ai/session_notification'
            )
              return false
            const params = fieldsOf(fieldsOf(frame)?.['params'])
            return (
              fieldsOf(params?.['update'])?.['sessionUpdate'] ===
              'tool_call_update'
            )
          })
        const manifest = grokToolUpdate
          ? this.rawCodec.encode(bytes, position, rawBudget)
          : undefined
        this.db
          .prepare(
            'INSERT INTO history_raw (position, value, codec) VALUES (?, ?, ?)'
          )
          .run(
            position,
            manifest ?? bytes,
            manifest === undefined ? literalRawHistory : chunkedRawHistory
          )
      }
    } finally {
      if (this.writeSample) {
        const ended = performance.now()
        if (raw !== undefined) this.rawInsertMs += ended - started
        started = ended
      }
    }
    try {
      this.insertHistory ??= this.db.prepare(
        'INSERT INTO history(position, binding, source, seq, value) VALUES (?, ?, ?, ?, ?)'
      )
      this.insertHistory.run(position, binding, source, seq, this.encode(value))
    } finally {
      if (this.writeSample) this.mainInsertMs += performance.now() - started
    }
    timing?.phase('historyRows')

    const lookupDisplay = (
      event: Record<string, unknown> | undefined,
      offset: number
    ) => {
      if (event?.['type'] === 'turn.confirmed') {
        if (typeof event['commandId'] === 'string')
          this.lookup(
            'prompt-confirmed',
            event['commandId'],
            binding,
            position,
            offset
          )
        return
      }
      // Every question with a questionId is indexed here, the only place
      // history rows are saved. Store step 7 relies on it: a session with no
      // question row in history_lookup is not read at all.
      if (event?.['type'] === 'question') {
        if (
          typeof event['questionId'] === 'string' &&
          event['questionId'].length > 0
        )
          this.lookup(
            'question',
            event['questionId'],
            binding,
            position,
            offset
          )
        return
      }
      if (event?.['type'] !== 'usage') return
      const parsed = this.readIndexedEvent(event)
      if (!parsed.success) return
      if (parsed.data.type === 'usage')
        this.lookup('usage', parsed.data.turnId, binding, position, offset)
    }
    if (this.writeSample) started = performance.now()
    try {
      if (row.type === 'batch')
        for (const [offset, event] of row.batch.display.entries())
          lookupDisplay(event.event, offset)
      if (row.type === 'change') {
        const fields = fieldsOf(row.change)
        lookupDisplay(fields, -1)
        const command = commandOf(fields)
        if (command !== null) this.lookup('command', command, binding, position)
        if (typeof fields?.['id'] === 'string')
          this.lookup('event', fields['id'], binding, position)
        if (typeof fields?.['approvalId'] === 'string')
          this.lookup('approval', fields['approvalId'], binding, position)
        if (
          fields?.['type'] === 'turn.completed' &&
          typeof fields['turnId'] === 'string'
        )
          this.lookup('turn-completed', fields['turnId'], binding, position)
      } else if (source === 'keeper') {
        for (const [offset, event] of row.batch.display.entries()) {
          this.lookup(
            'display-key',
            event.key,
            binding,
            position,
            offset,
            event.type === 'final' ? 'final' : null
          )
          if (event.type === 'final')
            this.lookup(
              'final-item',
              event.vendorItemId,
              binding,
              position,
              offset
            )
          if (
            event.event.type === 'turn.completed' &&
            typeof event.event['turnId'] === 'string'
          )
            this.lookup(
              'turn-completed',
              event.event['turnId'],
              binding,
              position
            )
        }
        for (const [offset, entry] of row.batch.raw.entries())
          this.lookup('raw-key', entry.key, binding, position, offset)
        for (const end of row.batch.ends)
          this.lookup('turn-completed', end.turnId, binding, position)
        for (const start of row.batch.starts ?? [])
          if (start.commandId !== undefined)
            this.lookup(
              'prompt-start',
              start.commandId,
              binding,
              position,
              -1,
              start.turnId
            )
        for (const id of row.batch.promptsNotStarted ?? []) {
          const reason = row.batch.promptRejections?.[id]
          this.lookup(
            'prompt-rejection',
            id,
            binding,
            position,
            -1,
            reason === undefined ? null : JSON.stringify(reason)
          )
        }
        for (const [offset, settings] of (row.batch.settings ?? []).entries())
          if (settings.commandId !== undefined)
            this.lookup(
              'settings',
              settings.commandId,
              binding,
              position,
              offset
            )
        for (const [offset, tools] of (row.batch.hostTools ?? []).entries())
          this.lookup('host-tools', tools.commandId, binding, position, offset)
      } else if (messageKey !== undefined) {
        this.lookup('message', messageKey, binding, position)
      }
    } finally {
      if (this.writeSample) this.lookupInsertMs += performance.now() - started
    }
    timing?.phase('historyLookup')
    if (row.type === 'batch')
      this.rememberTypes(position, {
        display: row.batch.display,
        raw: row.batch.raw,
        ...(row.batch.starts === undefined ? {} : { starts: row.batch.starts })
      })
    else this.rememberTypes(position, { change: row.change })
    this.noteTyped(position)
    return position
  }

  appendHistory(
    operationId: string,
    entries: readonly JsonValue[],
    report?: (diagnostic: Diagnostic) => void
  ): void {
    const start = report === undefined ? 0 : performance.now()
    if (report !== undefined) this.sampleWrite()
    try {
      this.transaction(() => {
        const binding = this.definition.incarnation
        const existing = this.db
          .prepare(
            'SELECT first, count FROM append_operations WHERE binding = ? AND id = ?'
          )
          .get(binding, operationId)
        if (existing !== undefined) {
          const first = Number(existing['first'])
          const saved =
            existing['count'] === entries.length
              ? this.historyRange(first - 1, first + entries.length - 1, true)
              : []
          if (
            existing['count'] !== entries.length ||
            !isDeepStrictEqual(
              saved.map(row =>
                row.type === 'change' ? row.change : undefined
              ),
              entries
            )
          )
            throw new Error('History operation ID already has different input.')
          return
        }
        this.db
          .prepare('INSERT INTO append_operations VALUES (?, ?, ?, ?)')
          .run(binding, operationId, this.historyRevision() + 1, entries.length)
        const state = this.snapshotState()
        const added = entries.map(change => {
          const row = {
            type: 'change' as const,
            resume: state.resume,
            definition: this.definition,
            incarnation: binding,
            change
          }
          return {
            ...row,
            cursor: {
              entry: this.writeHistory('local', row, null),
              eventIndex: null
            }
          }
        })
        this.advanceHistory(added.length, added)
      })
    } catch (error) {
      if (this.writeSample) this.writeError = error
      throw error
    } finally {
      if (report !== undefined) {
        this.writeSample = false
        const db = this.db instanceof SessionDatabase ? this.db : undefined
        const syncMs =
          performance.now() - start + (db?.openMs ?? 0) + (db?.pragmaMs ?? 0)
        if (syncMs >= 500) {
          const { sessionId, incarnation } = this.definition
          const endedAt = Date.now()
          try {
            report({
              sessionId,
              message: `Slow store work appendHistory session=${sessionId} incarnation=${incarnation} startedAt=${new Date(endedAt - syncMs).toISOString()} endedAt=${new Date(endedAt).toISOString()} syncMs=${syncMs.toFixed(1)} ${this.writeDiagnostics()}`
            })
          } catch {
            // Diagnostic observers cannot change a store operation's result.
          }
        }
      }
    }
  }

  private recordUserMessage(
    entry: CommandEntry,
    options?: {
      images?: readonly ImageRef[] | undefined
      turnId?: string | undefined
      unconfirmed?: boolean
    }
  ): void {
    const { images, turnId, unconfirmed = false } = options ?? {}
    const { command } = entry
    if (command.type !== 'prompt' && command.type !== 'steer') return
    const state = this.state()
    // Keep the user entry already saved before the vendor rejected this prompt.
    if (state.retriedPrompt === entry.id) return
    const keyFor = (suffix: string): SourceKey =>
      this.messageKey(`${entry.id}${suffix}`)
    const key = keyFor('')
    const unknown: HistoryBatch<Body>['display'] = unconfirmed
      ? [
          {
            type: 'event',
            key: keyFor('/unknown'),
            event: {
              type: 'message.resolved',
              at: Date.now(),
              messageId: entry.messageId ?? entry.id,
              outcome: 'unknown',
              reason:
                'The turn stopped before the provider confirmed this message.'
            }
          }
        ]
      : []
    const row: StoredHistory<Body> = {
      type: 'batch',
      definition: this.definition,
      incarnation: this.definition.incarnation,
      resume: state.resume,
      batch: {
        savedSeq: state.savedSeq ?? -1,
        activeTurnId: state.activeTurnId,
        ends: [],
        raw: [],
        resume: undefined,
        display: [
          {
            type: 'event',
            key,
            event: {
              type: 'message.user',
              at: Date.now(),
              messageId: entry.messageId ?? entry.id,
              text: command.text,
              steer: command.type === 'steer',
              ...(unconfirmed ? { unconfirmed: true } : {}),
              ...(command.metadata === undefined
                ? {}
                : { metadata: command.metadata }),
              ...(command.kind === undefined ? {} : { kind: command.kind }),
              ...((command.images ?? images) === undefined ||
              (command.images ?? images)?.length === 0
                ? {}
                : { images: command.images ?? images }),
              ...((turnId ?? entry.owningTurnId) === null
                ? {}
                : { turnId: turnId ?? entry.owningTurnId })
            }
          },
          ...unknown
        ]
      }
    }
    if (this.userMessage(entry.id) !== undefined) return
    const position = this.writeHistory('local', row, null, key)
    this.advanceHistory(1, [
      { ...row, cursor: { entry: position, eventIndex: null } }
    ])
  }

  private messageKey(id: string, kind = 'message'): SourceKey {
    return `${kind}/${this.definition.incarnation}/${id}` as SourceKey
  }

  userMessage(id: string): HistoryBatch<Body> | undefined {
    const incarnation = this.definition.incarnation
    const row = this.db
      .prepare(`
      SELECT history.position, history.value FROM history_lookup JOIN history USING (position)
      WHERE kind = 'message' AND id = ? AND history_lookup.binding = ? LIMIT 1
    `)
      .get(`message/${incarnation}/${id}`, incarnation)
    return row === undefined
      ? undefined
      : unpackIndexed<Extract<LocalHistory<Body>, { type: 'batch' }>>(row).batch
  }

  confirmedMessage(id: string): boolean {
    const saved = this.userMessage(id)
    if (saved === undefined) return false
    const unconfirmed = saved.display.some(
      item =>
        item.type === 'event' &&
        item.event.type === 'message.user' &&
        item.event['unconfirmed'] === true
    )
    return (
      !unconfirmed ||
      this.db
        .prepare('SELECT 1 FROM append_operations WHERE binding = ? AND id = ?')
        .get(this.definition.incarnation, `steer/delivered/${id}`) !== undefined
    )
  }

  /**
   * The vendor has this message: it was echoed, or it started a turn. The
   * start may belong to an agent that has been restarted since.
   */
  messageArrived(id: string): boolean {
    return (
      this.confirmedMessage(id) ||
      this.db
        .prepare(
          "SELECT 1 FROM history_lookup WHERE kind = 'prompt-start' AND id = ? LIMIT 1"
        )
        .get(id) !== undefined
    )
  }

  recordSteer(id: string, outcome: SteerOutcome): void {
    const commands = table<CommandEntry>(
      this.db,
      'commands',
      this.encode,
      this.write
    )
    const entry = commands.get(id)
    if (entry?.command.type !== 'steer' || entry.result?.steer !== undefined)
      return
    this.writeCommandEntry(id, {
      ...entry,
      result: { delivery: 'written', ...entry.result, steer: outcome }
    })
  }

  acceptedSteerTurn(id: string): string | null | undefined {
    const entry = table<CommandEntry>(
      this.db,
      'commands',
      this.encode,
      this.write
    ).get(id)
    return entry?.command.type === 'steer' && entry.result?.steer === 'accepted'
      ? entry.owningTurnId
      : undefined
  }

  unconfirmedSteer(id: string): HistoryBatch<Body> | undefined {
    if (this.userMessage(id) !== undefined) return undefined
    let saved: HistoryBatch<Body> | undefined
    this.transaction(() => {
      this.recordUnconfirmedSteer(id, true)
      saved = this.userMessage(id)
    })
    return saved
  }

  private recordUnconfirmedSteer(id: string, acceptedOnly = false): void {
    const entry = table<CommandEntry>(
      this.db,
      'commands',
      this.encode,
      this.write
    ).get(id)
    if (
      entry?.command.type !== 'steer' ||
      (acceptedOnly && entry.result?.steer !== 'accepted') ||
      entry.queued !== undefined ||
      this.userMessage(id) !== undefined
    )
      return
    this.recordUserMessage(entry, { unconfirmed: true })
  }

  deliverSteer(
    id: string,
    images?: readonly ImageRef[],
    turnId?: string
  ): HistoryBatch<Body> | undefined {
    const entry = table<CommandEntry>(
      this.db,
      'commands',
      this.encode,
      this.write
    ).get(id)
    if (entry?.command.type !== 'steer') return undefined
    const saved = this.userMessage(id)
    if (saved !== undefined) {
      const event = saved.display.find(
        item => item.type === 'event' && item.event.type === 'message.user'
      )
      if (
        event?.type !== 'event' ||
        event.event.type !== 'message.user' ||
        event.event['unconfirmed'] !== true
      )
        return undefined
      if (this.confirmedMessage(id)) return undefined
      const state = this.state()
      const key = this.messageKey(id, 'steer-delivered')
      const batch: HistoryBatch<Body> = {
        savedSeq: state.savedSeq ?? -1,
        activeTurnId: state.activeTurnId,
        ends: [],
        raw: [],
        resume: undefined,
        display: [
          {
            type: 'event',
            key,
            event: {
              type: 'message.resolved',
              at: Date.now(),
              messageId: entry.messageId ?? id,
              outcome: 'delivered'
            }
          }
        ]
      }
      const row: StoredHistory<Body> = {
        type: 'batch',
        definition: this.definition,
        incarnation: this.definition.incarnation,
        resume: state.resume,
        batch
      }
      this.transaction(() => {
        this.db
          .prepare('INSERT INTO append_operations VALUES (?, ?, ?, ?)')
          .run(
            this.definition.incarnation,
            `steer/delivered/${id}`,
            this.historyRevision() + 1,
            1
          )
        const position = this.writeHistory('local', row, null)
        this.advanceHistory(1, [
          { ...row, cursor: { entry: position, eventIndex: null } }
        ])
      })
      return batch
    }
    this.transaction(() => this.recordUserMessage(entry, { images, turnId }))
    return this.userMessage(id)
  }

  initialBindingId(): Incarnation {
    const row = this.db
      .prepare('SELECT binding FROM history ORDER BY position LIMIT 1')
      .get()
    return (
      (row?.['binding'] as Incarnation | undefined) ??
      this.definition.incarnation
    )
  }

  savedBindings(
    { resume }: { resume: ResumeHandle | undefined } = this.snapshotState()
  ): readonly {
    definition: SessionDefinition
    resume: ResumeHandle | undefined
  }[] {
    return this.db
      .prepare('SELECT id, value, archived_resume FROM bindings ORDER BY rowid')
      .all()
      .map(row => ({
        definition: unpack<SessionDefinition>(row),
        resume:
          row['id'] === this.definition.incarnation
            ? resume
            : row['archived_resume'] === null
              ? undefined
              : unpack<ResumeHandle>({ value: row['archived_resume'] })
      }))
  }

  /** View lookups only need the resume from each binding, in binding order. */
  savedViewBindings(
    { resume }: { resume: ResumeHandle | undefined } = this.snapshotState()
  ): readonly { resume: ResumeHandle | undefined }[] {
    return this.db
      .prepare(
        'SELECT id, archived_resume FROM bindings WHERE id = ? OR archived_resume IS NOT NULL ORDER BY rowid'
      )
      .all(this.definition.incarnation)
      .map(row => ({
        resume:
          row['id'] === this.definition.incarnation
            ? resume
            : unpack<ResumeHandle>({ value: row['archived_resume'] })
      }))
  }

  private historyRows(raw: HistoryRaw, where: string) {
    const releaseSizes =
      raw === 'prepare-slots'
        ? `, length(history_raw.value) AS raw_length, history_raw.codec AS source_codec,
             CASE WHEN history_raw.codec = ${chunkedRawHistory}
                  THEN substr(history_raw.value, 1, 4) END AS source_length_header`
        : ''
    const columns =
      raw === true
        ? ', history_raw.value AS raw, history_raw.codec AS raw_codec'
        : raw === false
          ? ''
          : ', history_raw.position AS raw_position, history_raw_slots.position AS slot_position, history_raw_slots.keys AS raw_keys'
    const joins =
      raw === false
        ? ''
        : raw === true
          ? 'LEFT JOIN history_raw USING (position)'
          : 'LEFT JOIN history_raw USING (position) LEFT JOIN history_raw_slots USING (position)'
    return this.db.prepare(
      `SELECT history.position, history.binding, history.source, history.seq, history.value${columns}${releaseSizes}
       FROM history ${joins} ${where}`
    )
  }

  private get rawCodec(): RawHistoryCodec {
    this.rawHistoryCodec ??= new RawHistoryCodec(this.db)
    return this.rawHistoryCodec
  }

  private decodeRawHistory(bytes: Uint8Array, codec: unknown): Uint8Array {
    return codec === literalRawHistory
      ? bytes
      : this.rawCodec.decode(bytes, codec)
  }

  private unpackRawFrames(
    row: Record<string, unknown>,
    change: boolean,
    onBytes?: (length: number) => void
  ) {
    if (row['raw'] == null) return undefined
    return decodeHistoryBlob<JsonValue | HistoryBatch<Body>['raw']>(
      row['raw'] as Uint8Array,
      'raw',
      value =>
        change
          ? fieldsOf(value)?.['type'] === 'raw'
          : Array.isArray(value) &&
            value.every(frame => {
              const entry = fieldsOf(frame)
              return (
                typeof entry?.['key'] === 'string' &&
                Object.hasOwn(entry, 'frame') &&
                typeof entry['at'] === 'number'
              )
            }),
      bytes => {
        let length = bytes.byteLength
        try {
          const raw = this.decodeRawHistory(bytes, row['raw_codec'])
          length = raw.byteLength
          return raw
        } finally {
          onBytes?.(length)
        }
      }
    )
  }

  private unpackHistory(
    rows: Iterable<Record<string, unknown>>,
    bindings: ReturnType<
      DurableSessionStore<Body>['savedBindings']
    > = this.savedBindings(),
    mode: HistoryRaw = false
  ): HistoryEntry<Body>[] {
    return Array.from(this.iterateHistory(rows, bindings, mode))
  }

  private *iterateHistory(
    rows: Iterable<Record<string, unknown>>,
    bindings: ReturnType<
      DurableSessionStore<Body>['savedBindings']
    > = this.savedBindings(),
    mode: HistoryRaw,
    onBytes?: (length: number) => void,
    maxRawBytes = Infinity
  ): Generator<HistoryEntry<Body>> {
    let readRaw: StatementSync | undefined
    const byBinding = new Map(
      bindings.map(
        binding => [binding.definition.incarnation, binding] as const
      )
    )
    for (const row of rows) {
      const incarnation = row['binding'] as Incarnation
      const binding = byBinding.get(incarnation)
      if (binding === undefined) throw new Error('Missing history binding.')
      const value = row['value'] as Uint8Array
      onBytes?.(value.byteLength)
      const saved = decodeHistoryBlob<
        LocalHistory<Body> & Pick<HistoryEntry<Body>, 'decodeIssues'>
      >(value, 'row', readableHistoryRow)
      let raw = this.unpackRawFrames(
        row,
        saved.value?.type === 'change',
        onBytes
      )
      let keys: readonly SourceKey[] | undefined
      let missingRawSlots: true | undefined
      let decodedRaw = false
      let largeRaw = false
      const header = row['source_length_header']
      const rawBytes =
        row['raw_position'] == null || row['source_codec'] === literalRawHistory
          ? Number(row['raw_length'] ?? 0)
          : header instanceof Uint8Array && header.byteLength === 4
            ? new DataView(header.buffer, header.byteOffset, 4).getUint32(
                0,
                true
              )
            : Number.POSITIVE_INFINITY
      if (row['raw_position'] != null) {
        const isChange = saved.value?.type === 'change'
        const side = row['raw_keys']
        if (side instanceof Uint8Array) {
          keys = readRawKeys(side)
        } else if (
          row['slot_position'] == null &&
          saved.value?.type === 'batch' &&
          readableRawKeys(saved.value.rawKeys)
        ) {
          keys = saved.value.rawKeys
        }
        if (keys === undefined) {
          if (
            saved.value?.type === 'batch' &&
            (row['slot_position'] == null || side !== null)
          )
            missingRawSlots = true
          const mustDecode =
            mode === 'slots' ||
            mode === 'prepare-slots' ||
            isChange ||
            (row['slot_position'] != null && side === null) ||
            saved.issue !== undefined
          if (mustDecode && mode === 'prepare-slots' && rawBytes > maxRawBytes)
            largeRaw = true
          else if (mustDecode) {
            readRaw ??= this.db.prepare(
              'SELECT value AS raw, codec AS raw_codec FROM history_raw WHERE position = ?'
            )
            const selected = readRaw.get(Number(row['position']))
            if (selected !== undefined) {
              decodedRaw = true
              raw = this.unpackRawFrames(selected, isChange, onBytes)
              if (!isChange && Array.isArray(raw?.value))
                keys = (raw.value as unknown as HistoryBatch<Body>['raw']).map(
                  frame => frame.key
                )
            }
          } else missingRawSlots = true
        }
      }
      const decodeIssues = [
        ...(saved.value?.decodeIssues ?? []),
        saved.issue,
        raw?.issue
      ].filter(issue => issue !== undefined)
      const displayBytes =
        value.byteLength +
        (row['raw_keys'] instanceof Uint8Array ? row['raw_keys'].byteLength : 0)
      const releaseBytes =
        mode === 'prepare-slots'
          ? {
              display:
                displayBytes +
                // Legacy raw has to be materialized during replay until keys are saved.
                (row['raw_position'] != null && keys === undefined
                  ? Number.POSITIVE_INFINITY
                  : 0),
              raw: rawBytes,
              decoded: displayBytes + (decodedRaw ? rawBytes : 0),
              ...(largeRaw ? { largeRaw: true as const } : {})
            }
          : undefined
      const head = {
        ...(releaseBytes === undefined ? {} : { releaseBytes }),
        incarnation,
        definition: binding.definition,
        cursor: { entry: Number(row['position']), eventIndex: null },
        resume:
          row['source'] === 'keeper' ? binding.resume : saved.value?.resume,
        ...(decodeIssues.length === 0 ? {} : { decodeIssues }),
        ...(missingRawSlots === undefined ? {} : { missingRawSlots }),
        ...(keys === undefined ? {} : { rawSlots: true as const })
      }
      if (saved.issue !== undefined) {
        yield {
          ...head,
          type: 'batch',
          batch: {
            savedSeq: Number(row['seq'] ?? -1),
            activeTurnId: null,
            resume: undefined,
            display: [],
            raw: [],
            ends: []
          }
        }
        continue
      }
      if (saved.value.type === 'change') {
        yield {
          ...head,
          type: 'change',
          change:
            raw?.value === undefined
              ? saved.value.change
              : (raw.value as JsonValue)
        }
        continue
      }
      yield {
        ...head,
        type: 'batch',
        batch: {
          ...saved.value.batch,
          raw:
            keys === undefined
              ? ((raw?.value ?? []) as HistoryBatch<Body>['raw'])
              : keys.map(key => ({ type: 'raw', key, at: 0, frame: null }))
        }
      }
    }
  }

  /**
   * Return a bounded page from an existing physical pin. The two seek
   * streams contain current rows without preimages and surviving preimages.
   * Tombstones contribute neither to the entries nor to their logical rank.
   */
  retainedHistoryPage(
    pin: string,
    after: number,
    through: number,
    limit: number,
    raw: boolean,
    bindings: ReturnType<DurableSessionStore<Body>['savedBindings']>
  ): readonly HistoryEntry<Body>[] {
    const range = this.db
      .prepare('SELECT first, last FROM retained_pin WHERE id = ?')
      .get(pin)
    if (
      range === undefined ||
      after < Number(range['first']) - 1 ||
      through > Number(range['last']) ||
      !Number.isSafeInteger(limit) ||
      limit < 1
    )
      throw new Error('The read is outside the retained history pin.')

    const positions = this.db
      .prepare(`
      SELECT position, 0 AS saved FROM history
      WHERE position > ? AND position <= ?
        AND NOT EXISTS (SELECT 1 FROM retained_row r WHERE r.pin = ? AND r.position = history.position)
      UNION ALL
      SELECT position, 1 FROM retained_row
      WHERE pin = ? AND position > ? AND position <= ? AND display IS NOT NULL
      ORDER BY position LIMIT ?
    `)
      .all(after, through, pin, pin, after, through, limit)
    const current = this.historyRows(raw, 'WHERE position = ?')
    const saved = this.db.prepare(`
      SELECT position, binding, source, seq, display AS value
        ${raw ? ', raw, codec AS raw_codec' : ''}
      FROM retained_row WHERE pin = ? AND position = ?
    `)
    const rows = positions.map(row => {
      const position = Number(row['position'])
      return Number(row['saved']) === 1
        ? saved.get(pin, position)
        : current.get(position)
    })
    if (rows.some(row => row === undefined))
      throw new Error(
        'A retained history row disappeared while reading the pin.'
      )
    return this.unpackHistory(rows as Record<string, unknown>[], bindings, raw)
  }

  history(raw = true): readonly HistoryEntry<Body>[] {
    return this.unpackHistory(
      this.historyRows(raw, 'ORDER BY position').iterate()
    )
  }

  /** `bindings`: decode with these instead of the bindings saved now, as a snapshot took them. */
  historyRange(
    after: number,
    through: number,
    raw: HistoryRaw,
    bindings?: ReturnType<DurableSessionStore<Body>['savedBindings']>
  ): readonly HistoryEntry<Body>[] {
    const rows = this.historyRows(
      raw,
      'WHERE position > ? AND position <= ? ORDER BY position'
    ).iterate(after, through)
    if (raw !== 'prepare-slots') return this.unpackHistory(rows, bindings, raw)
    const page: HistoryEntry<Body>[] = []
    for (const entry of this.iterateHistory(rows, bindings, raw)) {
      page.push(entry)
      if (entry.missingRawSlots === true) break
    }
    return page
  }

  /** As historyRange, but stops after the row that reaches `maxBytes`. */
  historyPart(
    after: number,
    through: number,
    raw: HistoryRaw,
    maxBytes: number,
    bindings?: ReturnType<DurableSessionStore<Body>['savedBindings']>,
    maxRawBytes?: number,
    onDecoded?: (rows: number, bytes: number) => void
  ): HistoryPart<Body> {
    return this.takeRows(
      this.historyRows(
        raw,
        'WHERE position > ? AND position <= ? ORDER BY position'
      ).iterate(after, through),
      through,
      raw,
      maxBytes,
      bindings,
      maxRawBytes,
      onDecoded
    )
  }

  /** As historyAt, but stops after the row that reaches `maxBytes`. */
  historyPartAt(
    positions: readonly number[],
    raw: HistoryRaw,
    maxBytes: number,
    bindings?: ReturnType<DurableSessionStore<Body>['savedBindings']>
  ): HistoryPart<Body> {
    const marks = positions.map(() => '?').join(', ')
    return this.takeRows(
      this.historyRows(
        raw,
        `WHERE position IN (${marks}) ORDER BY position`
      ).iterate(...positions),
      positions.at(-1),
      raw,
      maxBytes,
      bindings
    )
  }

  /** The statement behind `rows` is closed by the time this returns. */
  private takeRows(
    rows: Iterable<Record<string, unknown>>,
    last: number | undefined,
    raw: HistoryRaw,
    maxBytes: number,
    bindings?: ReturnType<DurableSessionStore<Body>['savedBindings']>,
    maxRawBytes?: number,
    onDecoded?: (rows: number, bytes: number) => void
  ): HistoryPart<Body> {
    const entries: HistoryEntry<Body>[] = []
    let bytes = 0
    const read = this.iterateHistory(
      rows,
      bindings,
      raw,
      length => {
        bytes += length
      },
      maxRawBytes
    )
    try {
      for (const entry of read) {
        entries.push(entry)
        const full = bytes >= maxBytes || entry.releaseBytes?.largeRaw === true
        if (full && entry.cursor.entry !== last) return { entries, more: true }
      }
      return { entries, more: false }
    } finally {
      onDecoded?.(entries.length, bytes)
    }
  }

  /**
   * The fork seed rows whose resume may still be rewritten in place, with the
   * resume saved now, by position. That happens only before a fork's first
   * resume (see commit), so any other store has none to report.
   */
  seedResumes(): Map<number, ResumeHandle | undefined> {
    const resumes = new Map<number, ResumeHandle | undefined>()
    // Every page read asks this of every store. The resume has its own column;
    // the rest of the state can be large, so decode it only when it matters.
    if (this.snapshotState().resume !== undefined) return resumes
    if (this.state().forkBase === undefined) return resumes
    for (const row of this.db
      .prepare(
        "SELECT position, value FROM history WHERE source = 'seed' AND binding = ?"
      )
      .iterate(this.definition.incarnation)) {
      const marker = unpack<LocalHistory<Body>>(row)
      if (marker.type === 'change')
        resumes.set(Number(row['position']), marker.resume)
    }
    return resumes
  }

  historyTail(): HistoryTail {
    return {
      incarnation: this.definition.incarnation,
      position: this.historyRevision()
    }
  }

  historySince(
    from: HistoryTail,
    raw: HistoryRaw = true
  ): readonly HistoryEntry<Body>[] {
    return this.unpackHistory(
      this.historyRows(raw, 'WHERE position > ? ORDER BY position').iterate(
        from.position
      ),
      undefined,
      raw
    )
  }

  commits(after: Seq = -1, raw = true): readonly HistoryBatch<Body>[] {
    const rows = this.historyRows(
      raw,
      "WHERE source = 'keeper' AND binding = ? AND seq > ? ORDER BY seq"
    ).iterate(this.definition.incarnation, after)
    return Array.from(rows, row => ({
      ...unpack<Extract<LocalHistory<Body>, { type: 'batch' }>>(row).batch,
      raw:
        row['raw'] == null
          ? []
          : unpack({
              value: this.decodeRawHistory(
                row['raw'] as Uint8Array,
                row['raw_codec']
              )
            })
    }))
  }

  async commit(
    input: PumpCommit<Body> & {
      readonly unconfirmedSteers?: readonly string[]
    },
    bodyVersion: number = this.definition.bodyVersion,
    withHostTools?: (body: JsonValue, tools: DeclaredToolSet) => JsonValue,
    timing?: StoreWork
  ): Promise<void> {
    const { unconfirmedSteers = [], ...batch } = input
    const slice = timing?.start()
    if (timing !== undefined) this.sampleWrite()
    let began = false
    try {
      const started = this.writeSample ? performance.now() : 0
      try {
        this.db.exec('BEGIN IMMEDIATE')
        began = true
      } finally {
        if (this.writeSample) this.beginMs += performance.now() - started
      }
      slice?.phase('begin')
      const current = this.state()
      if (current.savedSeq !== null && batch.savedSeq <= current.savedSeq)
        throw new Error('Keeper session cursor must advance.')
      if (
        current.forkBase !== undefined &&
        current.resume === undefined &&
        batch.resume !== undefined
      )
        this.recordForkSeedResume(batch.resume)
      const { restart, ...currentState } = current
      const applied = batch.hostTools?.filter(
        result => result.result.kind === 'applied'
      )
      const latestTools = applied?.at(-1)?.tools
      if (latestTools !== undefined && withHostTools === undefined)
        throw new Error('Provider cannot update the saved tool selection.')
      let settled: Boundary<Body>[] = [
        ...current.settled,
        ...batch.ends.map(end => ({ ...end, bodyVersion }))
      ].slice(-2)
      if (latestTools !== undefined && withHostTools !== undefined) {
        settled = settled.map(boundary => ({
          ...boundary,
          replayBody:
            boundary.replayBody === undefined
              ? current.settled.includes(boundary)
                ? (withHostTools(
                    boundary.body,
                    this.definition.declaredTools
                  ) as Body)
                : boundary.body
              : boundary.replayBody,
          body: withHostTools(boundary.body, latestTools) as Body
        }))
      }
      const definition =
        latestTools === undefined
          ? this.definition
          : {
              ...this.definition,
              ...(current.settled.length === 0 &&
              this.definition.launchTools === undefined
                ? { launchTools: this.definition.declaredTools }
                : {}),
              declaredTools: latestTools
            }
      const state: SavedState<Body> = {
        ...currentState,
        ...(restart !== undefined &&
        !(
          restart.step === 'new-spawned' &&
          restart.to === this.definition.incarnation &&
          batch.resumeStatus === 'confirmed'
        )
          ? { restart }
          : {}),
        savedSeq: batch.savedSeq,
        activeTurnId: batch.activeTurnId,
        settled,
        resume: batch.resume ?? current.resume,
        resumeStatus: batch.resumeStatus ?? current.resumeStatus,
        resumeFailure:
          batch.resumeStatus === undefined
            ? current.resumeFailure
            : batch.resumeFailure
      }
      const stored: StoredHistory<Body> = {
        type: 'batch',
        definition,
        incarnation: this.definition.incarnation,
        resume: state.resume,
        batch: {
          ...batch,
          display: batch.display.map(item => {
            const windows = item.event['windows']
            if (item.event.type !== 'limits' || !Array.isArray(windows))
              return item
            return {
              ...item,
              event: {
                ...item.event,
                windows: windows.map((window: unknown) => {
                  if (
                    window === null ||
                    typeof window !== 'object' ||
                    Array.isArray(window)
                  )
                    return window
                  const { label, model, ...rest } = window as Record<
                    string,
                    unknown
                  >
                  return {
                    ...rest,
                    ...(label == null
                      ? {}
                      : {
                          // Older Hyper builds require this legacy field on saved labels.
                          label: { ...(label as object), isPlural: false }
                        }),
                    ...(model == null ? {} : { model })
                  }
                })
              }
            }
          }) as typeof batch.display,
          ends: batch.ends.map(({ body: _body, ...end }) => end)
        }
      }
      slice?.phase('stateAndBatch')
      const position = this.writeHistory(
        'keeper',
        stored,
        batch.savedSeq,
        undefined,
        undefined,
        slice
      )
      slice?.phase('historyTypes')
      for (const report of batch.hostTools ?? []) {
        const row = this.db
          .prepare('SELECT value FROM commands WHERE key = ?')
          .get(report.commandId)
        if (row === undefined) continue
        const entry = unpack<CommandEntry>(row)
        if (entry.command.type !== 'set-host-tools') continue
        const updated: CommandEntry = {
          ...entry,
          result: {
            ...entry.result,
            delivery: entry.result?.delivery ?? 'written',
            hostTools: report.result
          }
        }
        this.db
          .prepare('UPDATE commands SET value = ?, is_open = ? WHERE key = ?')
          .run(
            this.encode(updated),
            Number(commandIsOpen(updated)),
            report.commandId
          )
      }
      if (latestTools !== undefined)
        this.db
          .prepare('UPDATE bindings SET value = ? WHERE id = ?')
          .run(this.encode(definition), definition.incarnation)
      if (batch.starts?.some(start => start.commandId !== undefined)) {
        for (const start of batch.starts)
          if (start.commandId !== undefined)
            this.finishDeferred(start.commandId)
      }
      this.saveState(state)
      if (state.pendingHandoff != null) {
        for (const { event } of batch.display) {
          if (
            event.type !== 'turn.completed' ||
            event['outcome'] !== 'completed' ||
            typeof event['turnId'] !== 'string'
          )
            continue
          const start = this.db
            .prepare(
              "SELECT id FROM history_lookup WHERE binding = ? AND kind = 'prompt-start' AND detail = ? LIMIT 1"
            )
            .get(this.definition.incarnation, event['turnId'])
          if (typeof start?.['id'] !== 'string') continue
          const id = start['id']
          const row = this.db
            .prepare('SELECT value FROM commands WHERE key = ?')
            .get(id)
          if (
            id === state.pendingHandoff.legacyId ||
            (row !== undefined &&
              unpack<CommandEntry>(row).carriesHandoff === true)
          ) {
            this.saveState({ ...state, pendingHandoff: null })
            break
          }
        }
      }
      slice?.phase('commandsAndSettings')
      this.advanceHistory(
        1,
        [{ ...stored, cursor: { entry: position, eventIndex: null } }],
        current.forkBase !== undefined &&
          current.resume === undefined &&
          batch.resume !== undefined
          ? { forkResume: batch.resume }
          : undefined
      )
      for (const id of unconfirmedSteers) this.recordUnconfirmedSteer(id)
      slice?.phase('historyHead')
      this.finishTransaction(
        'COMMIT',
        latestTools === undefined ? undefined : definition
      )
    } catch (error) {
      if (this.writeSample) this.writeError = error
      if (began) this.finishTransaction('ROLLBACK')
      throw error
    } finally {
      if (timing !== undefined) this.writeSample = false
      slice?.end('finishTransaction')
    }
  }

  close(): void {
    releaseSessionStore(this.db)
    this.derived?.close()
    this.db.close()
  }
}
