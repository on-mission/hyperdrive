import { connectSessionManager } from '@on-mission/hyperdrive'
import { dataDirectoryArg, parseArguments } from './arguments.js'
import { sessionsHelp } from './help.js'

export const runSessions = async (args: readonly string[]): Promise<void> => {
  const { values } = parseArguments({
    args: [...args],
    options: {
      data: { type: 'string' },
      json: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
      verbose: { type: 'boolean' }
    },
    strict: true,
    allowPositionals: false
  })
  if (values.help === true) {
    process.stdout.write(sessionsHelp)
    return
  }
  const manager = await connectSessionManager({
    dataDirectory: dataDirectoryArg(values.data)
  })
  const sessions = await manager.listSessions()
  if (values.json === true) {
    process.stdout.write(`${JSON.stringify(sessions)}\n`)
    return
  }
  if (sessions.length === 0) {
    process.stdout.write('No sessions.\n')
    return
  }
  for (const session of sessions) {
    process.stdout.write(
      session.since === undefined
        ? `${session.sessionId}\t${session.state}\t${session.failure?.message ?? ''}\n`
        : `${session.sessionId}\t${session.state}\t${new Date(session.since).toISOString()}\t${session.provider}\n`
    )
  }
}
