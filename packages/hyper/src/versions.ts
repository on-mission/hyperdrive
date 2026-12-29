import { z } from 'zod'
import { sessionStoreVersion } from './host/session-store.js'
import { PROTOCOL_VERSION } from './keeper/protocol.gen.js'
import { builtInProviders } from './providers/registry.js'

const version = z.number().int().positive()
export const hyperVersionsSchema = z.object({
  store: version,
  keeperProtocol: z.array(version),
  providers: z.record(
    z.string(),
    z.object({
      takeover: z.array(version),
      body: z.array(version)
    })
  )
})

/**
 * The store, Keeper and provider versions in use.
 *
 * @useDeclaredType
 */
export type HyperVersions = z.infer<typeof hyperVersionsSchema>

/** Versions this release can take over, for writing into a release manifest. */
export const takeoverCompatibility = (): HyperVersions => ({
  store: sessionStoreVersion,
  keeperProtocol: [PROTOCOL_VERSION],
  providers: Object.fromEntries(
    builtInProviders.map(({ id, versions }) => [
      id,
      { takeover: [versions.takeover], body: [versions.body] }
    ])
  )
})
