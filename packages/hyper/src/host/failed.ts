import type { Failure } from '../events/values.js'

export type Failed = {
  failure: Failure
  options: readonly 'restart-agent'[]
}
export type AgentResult =
  /** `startedWith`: the agent was started with this goal call's command id. */
  | { ok: true; startedWith?: string }
  | { refused: Failure; resumeMissing?: true }

export const failure = (
  code: string,
  message: string,
  context: Omit<Failure, 'code' | 'message'> = {}
): Failed => ({
  failure: { code, message, ...context },
  options: ['restart-agent']
})
