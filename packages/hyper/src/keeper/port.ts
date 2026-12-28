import type { KeeperIdentity } from '../platform/keeper-process.js'
import type { WatchItem, WriteReceipt } from './protocol.gen.js'
import type { ConnectionId, OpId, Seq } from './record.js'

export type { LaunchSpec } from './protocol.gen.js'

export interface Lease {
  readonly epoch: number
}

/** Host control connection. Wire values come from the Rust definitions. */
export interface KeeperPort {
  identify(): Promise<KeeperIdentity>
  acquire(epoch: number, protocolVersion: number): Promise<Lease>
  watch(from: Seq): AsyncIterable<WatchItem>
  write(
    lease: Lease,
    input: { connection: ConnectionId; opId: OpId; bytes: Uint8Array }
  ): Promise<WriteReceipt>
  note(
    lease: Lease,
    input: { opId: OpId; bytes: Uint8Array }
  ): Promise<{ seq: Seq }>
  ack(lease: Lease, input: { through: Seq; opIdFloor: Seq }): Promise<void>
  release(lease: Lease): Promise<void>
}
