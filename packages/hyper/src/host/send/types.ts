import type { SessionId } from '../../events/values.js'
import type { SettingsResult } from '../../providers/contract.js'
import type { LiveAgent } from '../agent/live.js'
import type { HostCommand } from '../commands.js'
import type { CommandResult } from '../ledger.js'

export type SendInput = {
  sessionId: SessionId
  id: string
  messageId?: string
  command: HostCommand
  owningTurnId?: string | null
  queued?: true
  idleOnly?: boolean
  failOnRequest?: boolean
  stopRequested?: () => boolean
}
export type SendResult = CommandResult & {
  turnId?: string
  settings?: SettingsResult
}
/** One admitted command and the agent it goes to. */
export type Attempt = {
  readonly input: SendInput
  readonly live: LiveAgent
  readonly signal: AbortSignal
  /** Where the record stood before sending. Only what follows is evidence. */
  readonly from: number
}
