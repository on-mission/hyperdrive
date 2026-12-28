import type { GoalResult } from '../events/schema.js'
import type { Failure } from '../events/values.js'
import type { RequestId } from '../keeper/record.js'
import type {
  EncodedAction,
  HostToolResult,
  HostToolsResult,
  OpenRequest,
  ReplyDisposition,
  SteerOutcome
} from '../providers/contract.js'
import type { HostCommand } from './commands.js'

export type ToolEntry = {
  readonly request: RequestId
  readonly what: Extract<OpenRequest, { kind: 'tool-call' }>
  readonly state: 'admitted' | 'dispatched' | 'finished' | 'unknown'
  readonly result?: HostToolResult
}
export type CommandDelivery =
  | 'queued'
  | 'written'
  | 'not-written'
  | 'partial'
  | 'unknown'
export type CommandResult = {
  readonly delivery: CommandDelivery
  readonly disposition?: ReplyDisposition
  readonly steer?: SteerOutcome
  readonly resumeMissing?: true
  readonly promptRejected?: true
  readonly refused?: Failure
  readonly hostTools?: HostToolsResult
  /** A goal command's answer from the harness. */
  readonly goal?: GoalResult
}
export type CommandEntry = {
  readonly id: string
  readonly messageId?: string
  readonly command: HostCommand
  readonly owningTurnId: string | null
  readonly queued?: true
  readonly carriesHandoff?: true
  readonly confirmsAnswers?: true
  readonly unsubmitted?: true
  readonly writes: readonly EncodedAction[]
  readonly result?: CommandResult
}
/** Implementations must persist each operation before its promise resolves. */
export interface SessionLedger {
  readTool(request: RequestId): Promise<ToolEntry | null>
  admitTool(entry: ToolEntry): Promise<boolean>
  dispatchTool(request: RequestId): Promise<void>
  finishTool(request: RequestId, result: HostToolResult): Promise<void>
  markToolUnknown(request: RequestId): Promise<void>
  getCommand(id: string): Promise<CommandEntry | null>
  saveCommand(entry: CommandEntry): Promise<CommandEntry>
  commands(): Promise<readonly CommandEntry[]>
  commandsForRequest(request: RequestId): Promise<readonly CommandEntry[]>
  interruptsForTurn(turn: string): Promise<readonly CommandEntry[]>
  markCommandSubmitted(id: string): Promise<void>
  recordCommandResult(id: string, result: CommandResult): Promise<void>
}
type LedgerTable<Key, Entry> = {
  get(key: Key): Entry | undefined
  set(key: Key, entry: Entry): void
  values(): Iterable<Entry>
}

export const commandIsOpen = ({ command, result }: CommandEntry): boolean =>
  (command.type === 'set-host-tools' &&
    result?.hostTools === undefined &&
    result?.refused === undefined) ||
  result === undefined ||
  result.delivery === 'queued' ||
  (command.type !== 'prompt-batch' &&
    result.delivery === 'not-written' &&
    result.refused === undefined)

type CommandTable = LedgerTable<string, CommandEntry> & {
  openValues(): Iterable<CommandEntry>
}

export class TableSessionLedger implements SessionLedger {
  private readonly tools: LedgerTable<RequestId, ToolEntry>
  private readonly saved: CommandTable

  constructor(tools: LedgerTable<RequestId, ToolEntry>, saved: CommandTable) {
    this.tools = tools
    this.saved = saved
  }

  async readTool(id: RequestId): Promise<ToolEntry | null> {
    return structuredClone(this.tools.get(id) ?? null)
  }
  async admitTool(entry: ToolEntry): Promise<boolean> {
    if (this.tools.get(entry.request) !== undefined) return false
    this.tools.set(entry.request, structuredClone(entry))
    return true
  }
  async dispatchTool(id: RequestId): Promise<void> {
    const entry = this.tools.get(id)
    if (
      entry === undefined ||
      (entry.state !== 'admitted' && entry.state !== 'dispatched')
    )
      throw new Error('Tool is not admitted.')
    this.tools.set(id, { ...entry, state: 'dispatched' })
  }
  async finishTool(id: RequestId, result: HostToolResult): Promise<void> {
    const entry = this.tools.get(id)
    if (entry?.state !== 'dispatched')
      throw new Error('Tool is not dispatched.')
    this.tools.set(id, {
      ...entry,
      state: 'finished',
      result: structuredClone(result)
    })
  }
  async markToolUnknown(id: RequestId): Promise<void> {
    const entry = this.tools.get(id)
    if (entry?.state !== 'admitted' && entry?.state !== 'dispatched')
      throw new Error('Tool is not awaiting an answer.')
    this.tools.set(id, { ...entry, state: 'unknown' })
  }
  async getCommand(id: string): Promise<CommandEntry | null> {
    return structuredClone(this.saved.get(id) ?? null)
  }
  async saveCommand(entry: CommandEntry): Promise<CommandEntry> {
    const current = this.saved.get(entry.id)
    if (current !== undefined) {
      if (
        JSON.stringify(current.command) !== JSON.stringify(entry.command) ||
        current.owningTurnId !== entry.owningTurnId ||
        (current.messageId ?? current.id) !== (entry.messageId ?? entry.id) ||
        current.queued !== entry.queued
      )
        throw new Error('Command id conflict.')
      return structuredClone(current)
    }
    this.saved.set(entry.id, structuredClone(entry))
    return structuredClone(entry)
  }
  async commands(): Promise<readonly CommandEntry[]> {
    return structuredClone([...this.saved.openValues()])
  }
  async commandsForRequest(
    request: RequestId
  ): Promise<readonly CommandEntry[]> {
    return structuredClone(
      [...this.saved.values()].filter(
        ({ command }) =>
          (command.type === 'answer' ||
            command.type === 'reply' ||
            command.type === 'tool-result') &&
          command.request === request
      )
    )
  }
  async interruptsForTurn(turn: string): Promise<readonly CommandEntry[]> {
    return structuredClone(
      [...this.saved.values()].filter(
        entry =>
          entry.owningTurnId === turn && entry.command.type === 'interrupt'
      )
    )
  }
  async markCommandSubmitted(id: string): Promise<void> {
    const entry = this.saved.get(id)
    if (entry === undefined) return
    if (entry.unsubmitted !== true && entry.result?.delivery !== 'not-written')
      return
    const { unsubmitted: _unsubmitted, result, ...attempted } = entry
    this.saved.set(
      id,
      result === undefined || result.delivery === 'not-written'
        ? attempted
        : { ...attempted, result }
    )
  }
  async recordCommandResult(id: string, result: CommandResult): Promise<void> {
    const entry = this.saved.get(id)
    if (entry === undefined) throw new Error('Command is not saved.')
    this.saved.set(id, {
      ...entry,
      result: { ...entry.result, ...structuredClone(result) }
    })
  }
}

/** Isolated ledger for tests and fixtures. */
export class MemorySessionLedger extends TableSessionLedger {
  constructor() {
    const commands = new Map<string, CommandEntry>()
    super(new Map(), {
      get: id => commands.get(id),
      set: (id, entry) => {
        commands.set(id, entry)
      },
      values: () => commands.values(),
      *openValues() {
        for (const entry of commands.values())
          if (commandIsOpen(entry)) yield entry
      }
    })
  }
}
