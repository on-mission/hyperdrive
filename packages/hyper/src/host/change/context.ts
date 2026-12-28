import type { AnyProvider as Provider } from '../../providers/contract.js'
import type { AgentRunner, HostHooks, LiveAgent } from '../agent/live.js'
import type { KeeperProcesses } from '../agent/process.js'
import type { SessionFiles } from '../files/session-files.js'
import type { SessionHistory } from '../files/session-history.js'
import type { Gates } from '../gates.js'
import type { Lifecycle } from '../lifecycle.js'
import type { Roster } from '../roster.js'
import type { StopSignals } from '../stop-signals.js'

/** What changing an agent may use. Each part picks only what it needs. */
export type ChangeContext = {
  directory: string
  socketRoot: string
  nodeBinary: string
  hooks: HostHooks
  providerFor: (id: string) => Provider | undefined
  files: SessionFiles
  history: SessionHistory
  processes: KeeperProcesses
  roster: Roster<LiveAgent>
  gates: Gates
  lifecycle: Lifecycle
  runner: AgentRunner
  stopSignals: StopSignals
}
