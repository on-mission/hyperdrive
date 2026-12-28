/**
 * Which saved rows a typed read decodes, and which projected entries it
 * delivers.
 *
 * The delivered entries are the full read filtered to the asked types. The
 * projection still has to see the rows that decide other entries: an open
 * approval holds the log, a quit sets `cutOffAt`, a turn end can finish a
 * compaction, and a switch or restore becomes a handoff on the next turn.
 * Those rows are decoded with the asked ones and then left out of the result.
 */

/** Index types that are not a delivered entry. A caller cannot ask for them. */
export const historyTypeCarriers = [
  'quit-turn',
  'prompt-start',
  'raw-approval'
] as const

/**
 * A saved row whose projected type is a diagnostic raw. The label on the row
 * is not a type the projection emits, so every typed walk decodes the row
 * and delivery still follows the asked types.
 */
export const historyTypeCandidate = 'history-type-candidate'

/**
 * Saved entry types the projection reads in order to decide entries of other
 * types. A typed walk always decodes these too.
 */
export const projectionCarrierTypes = [
  'turn.started',
  'turn.completed',
  'approval.requested',
  'approval.resolved',
  'question',
  'question.answered',
  'compaction.started',
  'compaction.finished',
  'session.forked',
  'session.restored',
  'session.compacted',
  'session.switched',
  'session.rebound',
  'quit-turn',
  'prompt-start'
] as const

/** The index types to walk for a typed read of `types`. */
export const walkTypes = (types: readonly string[]): string[] => {
  const walk = new Set<string>([
    historyTypeCandidate,
    ...projectionCarrierTypes,
    ...types
  ])
  // A raw frame that is an approval fact can change `session.state`.
  if (types.includes('session.state')) walk.add('raw-approval')
  // The start identifies Hyper's synthetic stop, which suppresses a late
  // vendor completion for the same tool call.
  if (types.includes('tool.completed')) walk.add('tool.started')
  return [...walk]
}

/**
 * The raw rule, then the type list. `issue` keeps a raw frame when the read
 * is not raw, as a full read does, and the type list may still drop it.
 */
export const deliversEntry = (
  entry: { readonly type: string; readonly issue?: string | undefined },
  options: { readonly raw?: boolean; readonly types?: readonly string[] }
): boolean => {
  if (options.raw !== true && entry.type === 'raw' && entry.issue === undefined)
    return false
  return options.types === undefined || options.types.includes(entry.type)
}
