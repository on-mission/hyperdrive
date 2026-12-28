import { usage } from './help.js'
import {
  runInstall,
  runLogin,
  runModels,
  runSetup,
  runStatus
} from './provider-commands.js'
import { runServe } from './serve-command.js'
import {
  runApprove,
  runAttach,
  runHistory,
  runSend,
  runStart,
  runStop
} from './session-commands.js'
import { runSessions } from './sessions-command.js'
import { runUsage } from './usage-command.js'

type Command = {
  run: (args: readonly string[]) => Promise<void>
  usage: readonly string[]
}

// Add a command by adding an entry here and its usage in help.ts. The root
// help's usage block is built from this table.
export const commands: Record<string, Command> = {
  serve: { run: runServe, usage: usage.serve },
  start: { run: runStart, usage: usage.start },
  send: { run: runSend, usage: usage.send },
  stop: { run: runStop, usage: usage.stop },
  approve: { run: runApprove, usage: usage.approve },
  attach: { run: runAttach, usage: usage.attach },
  history: { run: runHistory, usage: usage.history },
  sessions: { run: runSessions, usage: usage.sessions },
  usage: { run: runUsage, usage: usage.usage },
  status: { run: runStatus, usage: usage.status },
  setup: { run: runSetup, usage: usage.setup },
  install: { run: runInstall, usage: usage.install },
  login: { run: runLogin, usage: usage.login },
  models: { run: runModels, usage: usage.models }
}
