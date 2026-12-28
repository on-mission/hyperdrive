import type { SpawnOptions } from '@anthropic-ai/claude-agent-sdk'
import {
  type RecordedProcess,
  type RunningProcess,
  startAttached
} from '../../platform/index.js'
import { ClaudeEnvironment } from './environment.js'

/**
 * Starts the Claude process the SDK asks for in `spawnClaudeCodeProcess`:
 * its command, arguments and working folder, with stdin, stdout and stderr
 * piped as the SDK pipes them, and the SDK's environment as Hyper gives it
 * to Claude (`ClaudeEnvironment.forSpawn`). Only the start: what is done
 * with the process is the caller's.
 *
 * A session's Claude (`recordStart`) leads its own process group, which
 * Hyper tracks and stops, and its start time is read so it can be recorded.
 * An account probe's Claude (`detached: false`) stays in Hyper's process
 * group, as the SDK's own spawn leaves it, so a terminal's Ctrl-C reaches it.
 */
export function startClaude(
  options: SpawnOptions,
  sessionEnv: Record<string, string>,
  start: { recordStart: true }
): Promise<RecordedProcess>
export function startClaude(
  options: SpawnOptions,
  sessionEnv: Record<string, string>,
  start: { detached: false }
): Promise<RunningProcess>
export function startClaude(
  options: SpawnOptions,
  sessionEnv: Record<string, string>,
  start: { recordStart: true } | { detached: false }
): Promise<RunningProcess | RecordedProcess> {
  const input = {
    argv: [options.command, ...options.args],
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    env: ClaudeEnvironment.forSpawn(options.env, sessionEnv)
  }
  return 'recordStart' in start
    ? startAttached({ ...input, recordStart: true })
    : startAttached({ ...input, detached: false })
}
