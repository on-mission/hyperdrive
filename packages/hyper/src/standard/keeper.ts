import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { keeperBinaryName } from '../platform/host.js'

/** The Keeper the standard runs use: HYPER_KEEPER_BINARY, else this checkout's cargo build. */
export const standardKeeper = (): { keeperBinary?: string } => {
  const configured = process.env['HYPER_KEEPER_BINARY']
  if (configured !== undefined) return { keeperBinary: configured }
  const built = ['release', 'debug']
    .map(profile =>
      fileURLToPath(
        new URL(
          `../../../../keeper/target/${profile}/${keeperBinaryName()}`,
          import.meta.url
        )
      )
    )
    .find(existsSync)
  return built === undefined ? {} : { keeperBinary: built }
}
