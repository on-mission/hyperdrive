import { setTimeout as delay } from 'node:timers/promises'
import type { Failed } from '../failed.js'
import type { LiveAgent } from './live.js'

/** Wait for this agent to end, or for its next polling interval. */
export const endedOrWait = (
  live: LiveAgent
): Promise<Failed | null | 'waiting'> =>
  Promise.race([live.result, delay(20, 'waiting' as const)])
