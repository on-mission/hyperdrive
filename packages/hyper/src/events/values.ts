import type { FailureData } from '../failure.js'

/** Hyper’s event fields before adding the record envelope. */
export type SessionEventInput = {
  readonly type: string
  readonly at?: number
  readonly [field: string]: unknown
}
/** Any JSON value. */
export type JsonValue =
  | null
  | boolean
  | number
  | string
  | JsonValue[]
  | { [key: string]: JsonValue }
/** A Hyper session id. */
export type SessionId = string & { readonly __brand: 'SessionId' }
/**
 * An opaque token for a session's history as a read saw it. It changes with
 * every change to what a read returns: appends, rewrites, replacements and
 * store migrations. Compare two for equality only.
 */
export type HistoryVersion = string & { readonly __brand: 'HistoryVersion' }
export type ProviderId = string
/** Resolved session settings, including model, folder, prompts and MCP. */
export type SessionSettings = { readonly [field: string]: unknown }
/** Failure data passed across the provider contract. */
export type Failure = {
  readonly [Field in Exclude<keyof FailureData, 'message'>]?: Exclude<
    FailureData[Field],
    undefined
  >
} & {
  readonly code: string
  readonly message: string
  readonly detail?: JsonValue
}

/** The app's tools a session has, as the provider hands them to the harness. */
export type DeclaredToolSet = {
  /** The consumer’s server name when the harness uses MCP. */
  readonly name?: string
  readonly tools: readonly {
    readonly id?: string
    readonly name: string
    readonly schemaVersion: number
    readonly description: string
    readonly inputSchema: JsonValue
    /** `'allow'`: the harness runs it without asking. Absent: the harness decides. */
    readonly permission?: 'allow' | 'harness'
  }[]
  readonly hash: string
}
