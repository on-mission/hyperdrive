// THE RECORD
// One ordered stream per agent process, written to disk by the keeper:
//   - bytes the agent sent us            (dir 'in')
//   - bytes we sent the agent            (dir 'out', logged + synced before the write)
//   - how each of our writes went        (write-outcome)
//   - NOTES: our own decisions, written by the host, saved by the keeper,
//     never delivered to the agent (timer fired, approval expired,
//     outcome unknown...). D21.
// Because our decisions sit in the same total order as the agent's bytes,
// the fold is a pure function of ONE stream. Replay sees exactly what the
// live run saw, in the same order.

/** Position in a record. Monotonic for one agent process (incarnation). Never reused. */
import type { Seq } from './protocol.gen.js'

/** One agent process. A new process is a new incarnation; its record starts at seq 0. */
export type Incarnation = string & { readonly __brand: 'Incarnation' }

/**
 * A configured channel: `stdio`, or a socket name such as `tools`.
 * A socket can have several connections over time (an MCP client may
 * reconnect), so bytes on a socket also carry a ConnectionId (r3, D36).
 */
export type ChannelId = string & { readonly __brand: 'ChannelId' }

/** `<channel>#<n>`, assigned by the keeper per accepted connection. stdio is always `stdio#0`. */
export type ConnectionId = string & { readonly __brand: 'ConnectionId' }

/**
 * Identifies one write or note. Always DERIVED, never random (D34).
 * Each kind has its own domain prefix and a fixed shape, so two different
 * intents can never produce the same opId (r4, arch/Claude/Opus r3):
 *   send/<incarnation>/<actionId>                 fold-declared protocol step
 *   command/<incarnation>/<commandId>/<i>         write i of a saved command
 *   note/<incarnation>/<kind>/<noteId>            host decision
 * A timer's note id is its timerId plus the anchor of the entry that
 * armed it, so a recurring timer (coalescer, quiet period) gets a new
 * opId every time it is armed (r4, Opus R2).
 * After any crash the next host computes the same opId for the same
 * intent, and the keeper's write-once check decides. No "already sent" list.
 */
export type OpId = string & { readonly __brand: 'OpId' }

type NoteKind =
  | 'timer'
  | 'settings'
  | 'outcome-unknown'
  | 'expiry'
  | 'admission'
  | 'command'
  | 'interrupt-intent'
  | 'prompt-wait-cancelled'
const part = (value: string): string => encodeURIComponent(value)

export const opId = {
  send: (incarnation: Incarnation, actionId: string): OpId =>
    `send/${part(incarnation)}/${part(actionId)}` as OpId,
  command: (incarnation: Incarnation, commandId: string, index: number): OpId =>
    `command/${part(incarnation)}/${part(commandId)}/${index}` as OpId,
  note: (incarnation: Incarnation, kind: NoteKind, noteId: string): OpId =>
    `note/${part(incarnation)}/${kind}/${part(noteId)}` as OpId
}

const anchorFields = (anchor: MessageAnchor) =>
  [
    anchor.incarnation,
    anchor.connection,
    anchor.dir,
    anchor.seq,
    anchor.byteOffset
  ] as const

/** Each arming of a recurring timer gets a distinct note identity. */
export const timerNoteId = (timerId: string, armedAt: MessageAnchor): string =>
  JSON.stringify([timerId, ...anchorFields(armedAt)])

export type { Entry as RecordEntry, Seq } from './protocol.gen.js'
export { RECORD_FORMAT_VERSION } from './protocol.gen.js'

/**
 * Where a message or note begins. A chunk can hold several messages, so
 * the seq alone is not enough. `byteOffset` is ABSOLUTE within the entry's
 * bytes, even when replay starts partway into that entry, so anchors never
 * move between attaches (r4; real Codex read: messages at 0 and 1098).
 * Notes can be anchors too.
 */
export interface MessageAnchor {
  readonly incarnation: Incarnation
  readonly connection: ConnectionId | 'note'
  readonly dir: 'in' | 'out' | 'note'
  readonly seq: Seq
  readonly byteOffset: number
}

/** Stable display identity: only prevents showing the same thing twice in a turn. */
export type SourceKey = string & { readonly __brand: 'SourceKey' }

/** Builds an event's identity from the position of the message it came from. */
export const sourceKey = (input: {
  anchor: MessageAnchor
  kind: string
  vendorId?: string
  ordinal?: number
}): SourceKey =>
  JSON.stringify([
    ...anchorFields(input.anchor),
    input.kind,
    input.vendorId ?? null,
    input.ordinal ?? null
  ]) as SourceKey

export const sourceKeyPosition = (
  key: string | undefined
): { seq: number; offset: number } | null => {
  if (key === undefined || !key.startsWith('[')) return null
  try {
    const parsed: unknown = JSON.parse(key)
    if (!Array.isArray(parsed)) return null
    const [, , , seq, offset] = parsed
    return typeof seq === 'number' && typeof offset === 'number'
      ? { seq, offset }
      : null
  } catch {
    return null
  }
}

/**
 * Identity of something the agent asked us for (approval, question, tool
 * call), stable across bundle versions: the vendor's own request id
 * (TYPED: JSON-RPC 1 and "1" differ, and replies must echo the exact type),
 * the connection, and where it was first seen. The effect ledger is keyed
 * by this, never by a display key (D25).
 * SDK workers: the SDK doesn't expose the CLI's control-request id to hook
 * or MCP handlers, so the worker mints ONE id per pending callback, once,
 * and puts it on every frame about that callback. That id survives replay
 * and is distinct from the tool's own call id (r4, Claude lane r3).
 */
export type RequestId = string & { readonly __brand: 'RequestId' }

/** Builds the identity of something the agent asked for. */
export const requestId = (input: {
  incarnation: Incarnation
  connection: ConnectionId
  vendorRequestId: string | number
  firstSeen: MessageAnchor
}): RequestId =>
  JSON.stringify([
    input.incarnation,
    input.connection,
    input.vendorRequestId,
    ...anchorFields(input.firstSeen)
  ]) as RequestId
