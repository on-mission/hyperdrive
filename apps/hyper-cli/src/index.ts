#!/usr/bin/env node

import { describeFailure, HyperFailure } from '@on-mission/hyperdrive'
import { ArgumentError } from './arguments.js'
import { commands } from './commands.js'
import { rootHelp } from './help.js'
import { clean } from './render.js'

const writeFailure = (
  message: string,
  error: Error | undefined,
  verbose: boolean,
  code: number
): never => {
  process.stderr.write(`${message}\n`)
  if (verbose && error !== undefined) {
    const detail = describeFailure(error)
    const failure = error instanceof HyperFailure ? error : null
    process.stderr.write(
      `kind=${failure === null ? '-' : detail.kind} session=${failure?.sessionId ?? '-'} provider=${failure?.provider ?? '-'}\n`
    )
    if (detail.cause !== null) {
      process.stderr.write(`cause: ${detail.cause}\n`)
    }
    if (detail.stack !== null) {
      process.stderr.write(`${detail.stack}\n`)
    }
  }
  return process.exit(code)
}

const report = (error: Error): never => {
  const verbose = process.argv.includes('--verbose')
  if (error instanceof ArgumentError) {
    return writeFailure(error.message, error, verbose, 2)
  }
  if (error instanceof HyperFailure) {
    return writeFailure(clean(error.message), error, verbose, 1)
  }
  return writeFailure(error.message, error, verbose, 1)
}

const main = async (): Promise<void> => {
  const argv = process.argv.slice(2)
  const head = argv[0]
  if (head === undefined) {
    return writeFailure('A command is required.', undefined, false, 2)
  }
  if (head === '--help' || head === '-h') {
    process.stdout.write(
      rootHelp(Object.values(commands).map(command => command.usage))
    )
    return
  }
  if (head.startsWith('-')) {
    return writeFailure('The arguments are not valid.', undefined, false, 2)
  }
  const command = commands[head]
  if (command === undefined) {
    return writeFailure('The command is not recognized.', undefined, false, 2)
  }
  await command.run(argv.slice(1))
}

try {
  await main()
} catch (error) {
  // A thrown value that is not an Error carries nothing to report.
  report(error instanceof Error ? error : new Error('The command failed.'))
}
