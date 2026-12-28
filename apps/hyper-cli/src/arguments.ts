import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { type ParseArgsConfig, parseArgs } from 'node:util'
import { defaultDataDirectory } from '@on-mission/hyperdrive'

export class ArgumentError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ArgumentError'
  }
}

type ParseArgsError = NodeJS.ErrnoException & { code: string }

// Node marks every argument it refuses with an ERR_PARSE_ARGS_* code.
const isParseArgsError = (error: Error): error is ParseArgsError =>
  'code' in error &&
  typeof error.code === 'string' &&
  error.code.startsWith('ERR_PARSE_ARGS')

/** `parseArgs`, with a refused argument reported as an `ArgumentError`. */
export const parseArguments = <Config extends ParseArgsConfig>(
  config: Config
): ReturnType<typeof parseArgs<Config>> => {
  try {
    return parseArgs(config)
  } catch (error) {
    if (error instanceof Error && isParseArgsError(error)) {
      throw new ArgumentError('The arguments are not valid.')
    }
    throw error
  }
}

/** A leading `~` in a path argument, as a shell would expand it. */
export const expandHome = (path: string): string => {
  if (path === '~') return homedir()
  if (path.startsWith('~/')) return join(homedir(), path.slice(2))
  return path
}

/** A path argument the CLI hands to Hyper: home expanded, made absolute. */
export const absolutePath = (path: string): string => resolve(expandHome(path))

export const dataDirectoryArg = (value: string | undefined): string => {
  if (value === undefined) return defaultDataDirectory()
  if (value.length === 0) {
    throw new ArgumentError('The data folder is not valid.')
  }
  return expandHome(value)
}
