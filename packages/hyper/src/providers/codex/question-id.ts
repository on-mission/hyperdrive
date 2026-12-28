import type { CodexRequestId } from './protocol.js'

/**
 * The id of a question Hyper shows for Codex. A requestUserInput can ask
 * several questions; each is `request:<requestId>/<position>`, counted from
 * 1. A question Codex asks in an agent message, outside any request, is
 * `async:<itemId>`. The prefixes keep the two shapes apart even when a
 * request id is a string.
 */
export type CodexQuestionId = `request:${string}/${number}` | `async:${string}`

export type ParsedCodexQuestionId =
  | { kind: 'request'; requestId: string; position: number }
  | { kind: 'async'; itemId: string }

const requestPattern = /^request:(.+)\/([1-9][0-9]*)$/u
const asyncPattern = /^async:(.+)$/u

export const CodexQuestionId = {
  /** The question at `index` (from 0) of a requestUserInput. */
  request: (requestId: CodexRequestId, index: number): CodexQuestionId =>
    `request:${requestId}/${index + 1}`,
  async: (itemId: string): CodexQuestionId => `async:${itemId}`,
  parse: (raw: string): ParsedCodexQuestionId | null => {
    const request = requestPattern.exec(raw)
    const requestId = request?.[1]
    const position = request?.[2]
    if (requestId !== undefined && position !== undefined) {
      return { kind: 'request', requestId, position: Number(position) }
    }
    const itemId = asyncPattern.exec(raw)?.[1]
    return itemId === undefined ? null : { kind: 'async', itemId }
  }
}
