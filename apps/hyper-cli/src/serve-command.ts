import {
  createSessionManager,
  serveSessionManager
} from '@on-mission/hyperdrive'
import { ArgumentError, dataDirectoryArg, parseArguments } from './arguments.js'
import { serveHelp } from './help.js'
import {
  builtInProviders,
  openProvider,
  printReport,
  requireProvider
} from './providers.js'

const stopOnSignal = (stop: () => Promise<void>): Promise<void> =>
  new Promise((resolve, reject) => {
    const state = { stopping: false }
    const shutdown = (): void => {
      if (state.stopping) return
      state.stopping = true
      process.off('SIGINT', shutdown)
      process.off('SIGTERM', shutdown)
      void stop().then(resolve, reject)
    }
    process.on('SIGINT', shutdown)
    process.on('SIGTERM', shutdown)
  })

const parseBinding = (
  raw: string,
  label: string
): { id: string; value: string } => {
  const splitAt = raw.indexOf('=')
  if (splitAt <= 0 || splitAt === raw.length - 1) {
    throw new ArgumentError(`The ${label} is not valid.`)
  }
  return { id: raw.slice(0, splitAt), value: raw.slice(splitAt + 1) }
}

const bindingMap = (
  values: readonly string[] | undefined,
  label: string
): ReadonlyMap<string, string> => {
  const bindings = new Map<string, string>()
  if (values === undefined) return bindings
  for (const raw of values) {
    const binding = parseBinding(raw, label)
    requireProvider(binding.id)
    if (bindings.has(binding.id)) {
      throw new ArgumentError(`The ${label} was given twice.`)
    }
    bindings.set(binding.id, binding.value)
  }
  return bindings
}

export const runServe = async (args: readonly string[]): Promise<void> => {
  const { values } = parseArguments({
    args: [...args],
    options: {
      data: { type: 'string' },
      executable: { type: 'string', multiple: true },
      home: { type: 'string', multiple: true },
      keeper: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
      verbose: { type: 'boolean' }
    },
    strict: true,
    allowPositionals: false
  })
  if (values.help === true) {
    process.stdout.write(serveHelp)
    return
  }
  const executables = bindingMap(values.executable, 'executable')
  const homes = bindingMap(values.home, 'home folder')
  const dataDirectory = dataDirectoryArg(values.data)
  const manager = await createSessionManager({
    dataDirectory,
    report: printReport,
    ...(values.keeper === undefined ? {} : { keeperBinary: values.keeper }),
    providers: builtInProviders.map(entry => {
      const executable = executables.get(entry.id)
      const home = homes.get(entry.id)
      return openProvider(entry, {
        dataDirectory,
        ...(executable === undefined ? {} : { executable }),
        ...(home === undefined ? {} : { home })
      })
    })
  })
  const served = await serveSessionManager(manager, {
    report: printReport
  }).catch(async (error: Error) => {
    await manager.close()
    throw error
  })
  process.stdout.write(`Listening on 127.0.0.1:${served.port}\n`)
  await stopOnSignal(async () => {
    // Stop first so attached clients still receive the stopped turns, then
    // close the endpoint, then release the data folder.
    await manager.stopEverything()
    await served.close()
    await manager.close()
  })
}
