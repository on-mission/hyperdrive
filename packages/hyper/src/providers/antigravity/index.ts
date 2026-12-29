import { acpCommandList } from '../acp-commands.js'
import type { Catalogue } from '../catalogue.js'
import type { BuiltInProvider, ProviderAgent } from '../contract.js'
import type { ProviderOptions, ProviderSupport } from '../index.js'
import { providerReport } from '../report.js'
import { antigravityStartsCommand } from './commands.js'
import { createDriver } from './driver.js'
import { createFold } from './fold.js'
import { createLaunchSpec } from './launch.js'
import { antigravityProviderId } from './provider-id.js'
import { antigravityMetadata, createAntigravityServices } from './services.js'
import { startPlanOf } from './settings.js'
import type { Body, State } from './state.js'

const versions = { takeover: 2, body: 1 } as const

export type AntigravityOptions = ProviderOptions

const support = {
  images: { steer: true },
  // A host tool's image is on its call's completion, and agy 1.6.4 gives it
  // to the model as an image. agy's own tools send no image content.
  toolImages: { hostTools: true },
  toolUi: false,
  handoff: { deliver: true, inlineContext: false },
  // session/fork can only fork from the latest point, and not ephemerally.
  fork: { latest: true, throughTurn: false, ephemeral: false },
  changeModel: true,
  // Capability only. A down socket fails the start, and does not flip this.
  hostTools: 'changeable',
  vendorTurns: true,
  // Held work from ACP only: daemon timers, crons and commands that outlive
  // their turn. agy has no list (listWork reads the record), no per-item
  // cancel, and its work ends with its process.
  work: {
    kinds: ['task', 'schedule'],
    list: [],
    cancel: [],
    cancelAll: true,
    readOutput: false,
    queuedControls: [],
    survivesRestart: [],
    resumesOnReopen: false
  },
  turnDiff: false,
  continueTurn: false,
  limitReset: 'derived',
  questions: {
    multiple: true,
    multiSelect: true,
    descriptions: false,
    text: true
  },
  approvalNotes: false,
  messageRoles: ['user'],
  compaction: false,
  goals: false,
  commandsFromText: true,
  commands: { withoutSession: false },
  vendorTools: { changeable: true, helpers: ['leave'], questions: ['leave'] }
} satisfies ProviderSupport

const createAgent = (
  options: AntigravityOptions
): ProviderAgent<State, Body> => ({
  checkSettings: ({ model, settings }) => {
    startPlanOf({
      selection: { model, settings },
      appendSystemPrompt: null,
      publicMcpServers: []
    })
  },
  launchSpec: createLaunchSpec(options),
  driver: createDriver(),
  forkRunsIn: 'candidate',
  announcedCommands: state =>
    state.commands !== null
      ? acpCommandList(state.commands)
      : state.commandsComing
        ? 'pending'
        : null,
  takeoverVersion: versions.takeover,
  hostToolChanges: ({ takeoverVersion }) =>
    takeoverVersion === versions.takeover ? 'next-message' : 'restart',
  turnEnd: {
    bodyVersion: versions.body,
    withHostTools: (body, tools) =>
      body !== null && typeof body === 'object' && !Array.isArray(body)
        ? {
            ...body,
            tools: { ...tools, tools: tools.tools.map(tool => ({ ...tool })) }
          }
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
  fold: createFold(options)
})

/** Enable the interaction mode agy confirms at session start. */
const offerPlan = (catalogue: Catalogue): Catalogue => ({
  ...catalogue,
  models: catalogue.models.map(model => ({
    ...model,
    options: model.options.map(option =>
      option.kind === 'select' && option.id === 'interaction'
        ? {
            ...option,
            choices: option.choices.map(choice =>
              choice.id === 'plan'
                ? { id: choice.id, label: choice.label }
                : choice
            )
          }
        : option
    )
  }))
})

/** Configure the Antigravity harness and its services. */
export const antigravity = (
  options: AntigravityOptions
): BuiltInProvider<State, Body> => {
  const reports = providerReport(antigravityProviderId)
  let services: ReturnType<typeof createAntigravityServices> | undefined
  const current = () => {
    services ??= createAntigravityServices(options, reports.line)
    return services
  }
  return {
    id: antigravityProviderId,
    displayName: antigravityMetadata.displayName,
    company: 'Google',
    support,
    queuedPromptFormat: 'content-blocks',
    startsCommand: antigravityStartsCommand,
    configure: ({ report }) => reports.use(report),
    agent: createAgent(options),
    setup: {
      read: () => current().setup,
      install: request => current().install(request),
      cancelInstall: input => current().cancelInstall(input)
    },
    get account() {
      return current().account
    },
    get models() {
      const provider = current()
      return {
        ...provider.models,
        catalogue: async (input: { refresh?: boolean; signal: AbortSignal }) =>
          offerPlan(await provider.models.catalogue(input)),
        parseModelId: antigravityMetadata.parseModelId
      }
    },
    deleteScratch: input => current().deleteScratch(input),
    usageHistory: () => current().usageHistory(),
    async close() {
      const retired = services
      services = undefined
      await retired?.close()
    }
  }
}

export const antigravityProvider = {
  versions,
  id: antigravityMetadata.id,
  displayName: antigravityMetadata.displayName,
  company: antigravityMetadata.company,
  parseModelId: antigravityMetadata.parseModelId,
  support,
  get setup() {
    return antigravityMetadata.setup
  },
  create: antigravity
}

export type { Body } from './state.js'
