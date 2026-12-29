import { Catalogue } from '../catalogue.js'
import type { BuiltInProvider, ProviderAgent } from '../contract.js'
import type { ProviderOptions } from '../index.js'
import { providerReport } from '../report.js'
import { ClaudeCatalogue } from './catalogue.js'
import { createDriver } from './driver.js'
import { createFold } from './fold.js'
import { claudeLaunch } from './launch.js'
import { claudeProviderId } from './provider-id.js'
import { claudeMetadata, createClaudeServices } from './services.js'
import type { Body, State } from './state.js'

const versions = { takeover: 2, body: 1 } as const

const createAgent = (
  launchSpec: ProviderAgent<State, Body>['launchSpec']
): ProviderAgent<State, Body> => ({
  checkSettings: ({ model, settings }) => {
    ClaudeCatalogue.startFields(Catalogue.storedSelection({ model, settings }))
  },
  forkRunsIn: 'source',
  launchSpec,
  takeoverVersion: versions.takeover,
  asksCommands: 'when-running',
  hostToolChanges: ({ takeoverVersion }) =>
    takeoverVersion === versions.takeover ? 'live-now' : 'restart',
  turnEnd: {
    bodyVersion: versions.body,
    withHostTools: (body, tools) =>
      body !== null && typeof body === 'object' && !Array.isArray(body)
        ? { ...body, tools: tools.tools.map(tool => ({ ...tool })) }
        : body,
    migrate: ({ fromVersion, body }) =>
      fromVersion === 1
        ? (body as Body)
        : {
            refused: {
              code: 'unsupported-turn-body',
              message: 'Unknown turn state version.'
            }
          }
  },
  driver: createDriver(),
  fold: createFold()
})

/** Configure the Claude harness and its optional setup and account services. */
export const claude = (
  options: ProviderOptions
): BuiltInProvider<State, Body> => {
  const reports = providerReport(claudeProviderId)
  const metadata = createClaudeServices(options, reports.line)
  let services: typeof metadata | undefined = metadata
  const current = () => {
    services ??= createClaudeServices(options, reports.line)
    return services
  }
  return {
    id: metadata.id,
    displayName: metadata.displayName,
    company: metadata.company,
    support: metadata.support,
    queuedPromptFormat: 'content-blocks',
    // Claude Code runs a command or skill from text that begins with "/".
    startsCommand: text => text.startsWith('/'),
    configure: ({ report }) => reports.use(report),
    agent: createAgent(async input => {
      const launch = await current().launch(input.nodeBinary)
      return claudeLaunch({
        settings: { ...input.settings, ...launch },
        folder: input.folder,
        tools: input.tools
      })
    }),
    get setup() {
      const provider = current()
      return {
        read: () => provider.settleSetup?.() ?? provider.setup,
        install: provider.install,
        cancelInstall: provider.cancelInstall
      }
    },
    get account() {
      return current().account
    },
    get models() {
      const provider = current()
      return {
        ...provider.models,
        ...(provider.parseModelId === undefined
          ? {}
          : { parseModelId: provider.parseModelId })
      }
    },
    commands: { list: input => current().commands.list(input) },
    async close() {
      const retired = services
      services = undefined
      if (retired !== undefined) await retired.close()
    },
    deleteScratch: input => current().deleteScratch(input),
    ...(metadata.usageHistory === undefined
      ? {}
      : { usageHistory: metadata.usageHistory })
  }
}

export const claudeProvider = {
  versions,
  ...claudeMetadata,
  get setup() {
    return claudeMetadata.setup
  },
  create: claude
}
