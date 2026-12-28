import { readdir } from 'node:fs/promises'
import type { JsonValue } from '../events/values.js'
import { HyperFailure } from '../failure.js'
import type { KeeperClient } from '../keeper/client.js'
import type { AnyProvider as Provider } from '../providers/contract.js'
import { type HyperVersions, takeoverCompatibility } from '../versions.js'
import type { SessionFiles } from './files/session-files.js'
import { DurableSessionStore } from './session-store.js'

export const versionsInUse = async (input: {
  sessionsRoot: string
  files: SessionFiles
  providers: readonly Provider[]
  connect: (directory: string) => Promise<KeeperClient | null>
}): Promise<HyperVersions> => {
  const { sessionsRoot, files, providers: availableProviders, connect } = input
  const versions = takeoverCompatibility()
  const add = (values: number[], value: number | null | undefined) => {
    if (value != null && !values.includes(value)) values.push(value)
  }
  const providers = new Map(Object.entries(versions.providers))
  const ofProvider = (id: string) => {
    let current = providers.get(id)
    if (current === undefined) {
      current = { takeover: [], body: [] }
      providers.set(id, current)
    }
    return current
  }
  for (const provider of availableProviders) {
    const current = ofProvider(provider.id)
    add(current.takeover, provider.agent.takeoverVersion)
    add(current.body, provider.agent.turnEnd.bodyVersion)
  }
  const folders = await readdir(sessionsRoot, { withFileTypes: true })
  const directories = (
    await Promise.all(
      folders
        .filter(folder => folder.isDirectory())
        .map(folder => files.folders(folder.name))
    )
  ).flat()
  await Promise.all(
    directories.map(async directory => {
      const keeper = await connect(directory)
      if (keeper === null) return
      try {
        const identity = await keeper.identify()
        if (identity.child === null) return
        const store = DurableSessionStore.open<JsonValue>(directory)
        try {
          const { providerId, takeoverVersion, incarnation } = store.definition
          if (
            takeoverVersion === undefined ||
            incarnation !== identity.incarnation
          )
            throw new HyperFailure(
              'hyper-unavailable',
              'The running agent’s takeover version could not be identified.',
              { sessionId: store.definition.sessionId }
            )
          const current = ofProvider(providerId)
          const state = store.state()
          add(versions.keeperProtocol, identity.protocolVersion)
          add(current.takeover, takeoverVersion)
          add(
            current.body,
            state.settled.at(-1)?.bodyVersion ?? state.resumeBase?.bodyVersion
          )
        } finally {
          store.close()
        }
      } finally {
        keeper.close()
      }
    })
  )
  versions.keeperProtocol.sort((a, b) => a - b)
  for (const provider of providers.values()) {
    provider.takeover.sort((a, b) => a - b)
    provider.body.sort((a, b) => a - b)
  }
  return { ...versions, providers: Object.fromEntries(providers) }
}
