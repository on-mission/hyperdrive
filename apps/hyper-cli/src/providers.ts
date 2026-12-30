import {
  builtInProviders,
  type ProviderEntry,
  type ProviderOptions
} from '@on-mission/hyperdrive/providers'
import { ArgumentError, absolutePath } from './arguments.js'

export { builtInProviders }
export type { ProviderEntry }

/** The app Hyper names to every vendor. */
const clientName = 'Hyper'

/** Providers that take no home folder; Antigravity refuses a provider home override. */
export const providersWithoutHome = new Set(['antigravity'])

export const providerList = (): string =>
  builtInProviders.map(entry => entry.id).join(', ')

export const requireProvider = (id: string): ProviderEntry => {
  const entry = builtInProviders.find(item => item.id === id)
  if (entry === undefined) {
    throw new ArgumentError(
      `The provider is not recognized. Known providers: ${providerList()}.`
    )
  }
  return entry
}

/** The CLI is the app, so what Hyper reports goes to its own stderr. */
export const printReport = ({ message }: { message: string }): void => {
  process.stderr.write(`${message}\n`)
}

/** Opens a provider with the CLI's client name and its path arguments expanded. */
export const openProvider = (
  entry: ProviderEntry,
  options: Omit<ProviderOptions, 'clientName'>
): ReturnType<ProviderEntry['create']> => {
  const provider = entry.create({
    clientName,
    ...(options.executable === undefined
      ? {}
      : { executable: absolutePath(options.executable) }),
    ...(options.home === undefined ? {} : { home: absolutePath(options.home) }),
    ...(options.dataDirectory === undefined
      ? {}
      : { dataDirectory: absolutePath(options.dataDirectory) })
  })
  provider.configure?.({ nodeBinary: process.execPath, report: printReport })
  return provider
}

export const providerHelp = (): readonly string[] => [
  'Providers:',
  ...builtInProviders.map(entry => `  ${entry.id}  ${entry.displayName}`)
]
