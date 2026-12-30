import type { SessionId } from '../events/values.js'
import type { KeeperPort, Lease } from '../keeper/port.js'
import type {
  Entry,
  Stamp,
  WatchItem,
  WriteOutcome,
  WriteReceipt
} from '../keeper/protocol.gen.js'
import {
  MAX_MESSAGE_BYTES,
  PROTOCOL_VERSION,
  RECORD_FORMAT_VERSION
} from '../keeper/protocol.gen.js'
import type { ConnectionId, Incarnation, OpId, Seq } from '../keeper/record.js'
import { KeeperRefusal } from '../keeper/refusal.js'
import type { KeeperIdentity } from '../platform/keeper-process.js'

export const incarnation = 'fake-incarnation' as Incarnation
export const stdioChannel = 'stdio'
export const stdio = 'stdio#0' as ConnectionId
export const stderr = 'stderr#0' as ConnectionId
type Payload = Entry extends infer Item
  ? Item extends Entry
    ? Omit<Item, 'stamp'>
    : never
  : never

type Operation =
  | {
      type: 'write'
      connection: ConnectionId
      bytes: Uint8Array
      receipt: WriteReceipt
      firstSeq: Seq
    }
  | { type: 'note'; bytes: Uint8Array; seq: Seq }

const equal = (a: Uint8Array, b: Uint8Array): boolean =>
  a.length === b.length && a.every((byte, index) => byte === b[index])

const start = { type: 'linux', bootId: 'test', ticks: '1' } as const

export class FakeKeeper {
  readonly record: Entry[] = []
  readonly calls: { type: 'write' | 'note'; opId: OpId }[] = []
  private readonly operations = new Map<OpId, Operation>()
  private readonly listeners = new Set<() => void>()
  private readonly broken = new Set<string>()
  private readonly queues = new Map<string, OpId[]>()
  private stoppedWatch = false
  private exited = false
  private nextSeq = 0
  private firstSeq = 0
  private floor = 0
  private durable: Seq | null = null
  private monoNow = 0
  private readonly cuts: Extract<WatchItem, { type: 'durable' }>[] = [
    { type: 'durable', seq: null, monoNowMs: 0 }
  ]
  private maxEpoch = 0
  private owner: { connection: object; lease: Lease } | undefined

  connect(): KeeperPort {
    const connection = {}
    const requireWriter = (lease: Lease): void => {
      if (
        this.owner?.connection !== connection ||
        this.owner.lease.epoch !== lease.epoch
      ) {
        throw new KeeperRefusal({ code: 'lease-required' })
      }
    }
    let identified = false
    return {
      identify: async () => {
        identified = true
        return this.identity()
      },
      acquire: async (epoch, version) => {
        if (!identified) throw new KeeperRefusal({ code: 'not-identified' })
        if (version !== PROTOCOL_VERSION)
          throw new KeeperRefusal({
            code: 'incompatible-protocol',
            keeper: PROTOCOL_VERSION
          })
        if (!Number.isSafeInteger(epoch) || epoch <= this.maxEpoch)
          throw new KeeperRefusal({
            code: 'stale-epoch',
            maxEpochSeen: this.maxEpoch
          })
        this.maxEpoch = epoch
        const lease = { epoch }
        this.owner = { connection, lease }
        return lease
      },
      watch: from => this.watch(from),
      release: async lease => {
        requireWriter(lease)
        this.owner = undefined
      },
      write: async (lease, input) => {
        requireWriter(lease)
        this.calls.push({ type: 'write', opId: input.opId })
        if (input.bytes.length > MAX_MESSAGE_BYTES)
          throw new KeeperRefusal({
            code: 'message-too-large',
            maxMessageBytes: MAX_MESSAGE_BYTES
          })
        const previous = this.operations.get(input.opId)
        if (previous !== undefined) {
          if (
            previous.type !== 'write' ||
            previous.connection !== input.connection ||
            !equal(previous.bytes, input.bytes)
          ) {
            throw new KeeperRefusal({ code: 'op-id-conflict' })
          }
          if (
            previous.receipt.state.type === 'queued' ||
            previous.receipt.state.outcome !== 'not-written'
          ) {
            return previous.receipt
          }
        }
        if (input.connection !== stdio)
          throw new KeeperRefusal({ code: 'no-such-connection' })
        if (this.broken.has(input.connection))
          throw new KeeperRefusal({ code: 'connection-broken' })
        const seq = this.append({
          kind: 'bytes',
          dir: 'out',
          connection: input.connection,
          opId: input.opId,
          bytes: input.bytes.slice()
        })
        const receipt: WriteReceipt = {
          opId: input.opId,
          seq,
          state: { type: 'queued' }
        }
        this.operations.set(input.opId, {
          type: 'write',
          connection: input.connection,
          bytes: input.bytes.slice(),
          receipt,
          firstSeq: previous?.type === 'write' ? previous.firstSeq : seq
        })
        const queue = this.queues.get(input.connection) ?? []
        queue.push(input.opId)
        this.queues.set(input.connection, queue)
        return receipt
      },
      note: async (lease, input) => {
        requireWriter(lease)
        this.calls.push({ type: 'note', opId: input.opId })
        if (input.bytes.length > MAX_MESSAGE_BYTES)
          throw new KeeperRefusal({
            code: 'message-too-large',
            maxMessageBytes: MAX_MESSAGE_BYTES
          })
        const previous = this.operations.get(input.opId)
        if (previous !== undefined) {
          if (previous.type !== 'note' || !equal(previous.bytes, input.bytes))
            throw new KeeperRefusal({ code: 'op-id-conflict' })
          return { seq: previous.seq }
        }
        const seq = this.append({
          kind: 'note',
          opId: input.opId,
          bytes: input.bytes.slice()
        })
        this.operations.set(input.opId, {
          type: 'note',
          bytes: input.bytes.slice(),
          seq
        })
        return { seq }
      },
      ack: async (lease, { through, opIdFloor }) => {
        requireWriter(lease)
        if (this.durable === null || through > this.durable)
          throw new KeeperRefusal({
            code: 'ack-past-durable',
            durable: this.durable
          })
        const nextFirst = Math.max(this.firstSeq, through + 1)
        if (opIdFloor < this.floor || opIdFloor > nextFirst)
          throw new KeeperRefusal({
            code: 'invalid-op-id-floor',
            minimum: this.floor,
            maximum: nextFirst
          })
        if (
          [...this.operations.values()].some(
            op =>
              op.type === 'write' &&
              op.receipt.state.type === 'queued' &&
              op.firstSeq < opIdFloor
          )
        )
          throw new KeeperRefusal({
            code: 'invalid-op-id-floor',
            minimum: this.floor,
            maximum: nextFirst
          })
        this.floor = opIdFloor
        this.firstSeq = nextFirst
        while ((this.record[0]?.stamp.seq ?? Infinity) < this.firstSeq)
          this.record.shift()
        for (const [id, op] of this.operations) {
          if (
            op.type === 'note'
              ? op.seq < this.floor
              : op.firstSeq < this.floor && op.receipt.state.type === 'done'
          ) {
            this.operations.delete(id)
          }
        }
        this.notify()
      }
    }
  }

  inbound(text: string, sync = true, connection = stdio): Seq {
    return this.append(
      {
        kind: 'bytes',
        dir: 'in',
        connection,
        opId: null,
        bytes: Uint8Array.from(Buffer.from(text))
      },
      sync
    )
  }

  /** The agent's exit. Keeper can still record rows after it. */
  exit(): Seq {
    this.exited = true
    return this.append({ kind: 'exit', code: 0, signal: null })
  }

  closeWatch(): void {
    this.stoppedWatch = true
    this.notify()
  }

  flush(): void {
    this.durable = this.nextSeq === 0 ? null : this.nextSeq - 1
    this.cuts.push({
      type: 'durable',
      seq: this.durable,
      monoNowMs: this.monoNow
    })
    this.notify()
  }

  advance(ms: number): void {
    this.monoNow += ms
    this.flush()
  }

  completeNext(outcome: WriteOutcome, connection = stdio): WriteReceipt {
    const id = this.queues.get(connection)?.shift()
    const operation = id === undefined ? undefined : this.operations.get(id)
    if (id === undefined || operation?.type !== 'write')
      throw new Error('No queued write')
    const previous = operation.receipt
    operation.receipt = { ...previous, state: { type: 'done', outcome } }
    this.append({
      kind: 'write-outcome',
      opId: id,
      attemptSeq: previous.seq,
      outcome
    })
    if (outcome === 'partial') {
      this.broken.add(connection)
      this.append({ kind: 'connection-broken', connection })
      while ((this.queues.get(connection)?.length ?? 0) > 0) {
        this.completeNext('not-written', connection)
      }
    }
    return operation.receipt
  }

  private append(payload: Payload, sync = true): Seq {
    const seq = this.nextSeq++
    const stamp: Stamp = {
      seq,
      formatVersion: RECORD_FORMAT_VERSION,
      wallMs: this.monoNow,
      monoMs: this.monoNow
    }
    this.record.push({ ...payload, stamp })
    if (sync) this.flush()
    else this.notify()
    return seq
  }

  private identity(): KeeperIdentity {
    return {
      protocolVersion: PROTOCOL_VERSION,
      keeperVersion: 'fake',
      incarnation,
      keeper: { pid: 1, startedAt: start },
      child: this.exited ? null : { pid: 2, pgid: 2, startedAt: start },
      clock: 'CLOCK_BOOTTIME',
      firstSeq: this.firstSeq,
      durableSeq: this.durable,
      monoNowMs: this.monoNow,
      maxEpochSeen: this.maxEpoch,
      writerEpoch: this.owner?.lease.epoch ?? null,
      connections: [
        {
          id: stdio,
          state: this.broken.has(stdio) ? 'broken' : 'open',
          queued: this.queues.get(stdio)?.length ?? 0
        },
        { id: stderr, state: 'open', queued: 0 }
      ],
      maxMessageBytes: MAX_MESSAGE_BYTES,
      recordBytes: 0,
      recordCapBytes: null,
      stallReason: null
    }
  }

  private notify(): void {
    for (const listener of [...this.listeners]) listener()
  }

  private watch(from: Seq): AsyncIterable<WatchItem> {
    return {
      [Symbol.asyncIterator]: () => {
        let cursor = from
        const firstCut = this.cuts.findIndex(cut =>
          cut.seq === null ? this.durable === null : cut.seq >= from - 1
        )
        let cutIndex = firstCut < 0 ? this.cuts.length : firstCut
        let stopped = false
        let wake: (() => void) | undefined
        return {
          next: async (): Promise<IteratorResult<WatchItem>> => {
            while (!stopped && !this.stoppedWatch) {
              if (cursor < this.firstSeq) {
                stopped = true
                return {
                  done: false,
                  value: { type: 'gap', firstSeq: this.firstSeq }
                }
              }
              const cut = this.cuts[cutIndex]
              if (cut !== undefined && cursor > (cut.seq ?? -1)) {
                cutIndex += 1
                return { done: false, value: cut }
              }
              const entry = this.record[cursor - this.firstSeq]
              if (entry !== undefined && cut !== undefined) {
                cursor += 1
                return {
                  done: false,
                  value: { type: 'entry', entry: structuredClone(entry) }
                }
              }
              // Keeper closes a watch that has sent all of an ended record.
              if (this.exited) break
              await new Promise<void>(resolve => {
                wake = () => {
                  if (wake !== undefined) this.listeners.delete(wake)
                  wake = undefined
                  resolve()
                }
                this.listeners.add(wake)
              })
            }
            return { done: true, value: undefined }
          },
          return: async () => {
            stopped = true
            wake?.()
            return { done: true, value: undefined }
          }
        }
      }
    }
  }
}

export const sessionId = 'fake-session' as SessionId
