import { reportedForkEphemeral } from '../../conversation/history.js'
import type { BuiltInProvider, ProviderAgent } from '../contract.js'
import type { ProviderOptions } from '../index.js'
import { providerReport } from '../report.js'
import { ToolSocket } from '../tool-socket.js'
import { codexApplied } from './catalogue.js'
import { createDriver } from './driver.js'
import { createFold } from './fold.js'
import { codexLaunch, createLaunchSpec } from './launch.js'
import { CodexModelId } from './model-id.js'
import {
  codexInstallOffer,
  codexSupport,
  createCodexServices
} from './services.js'
import type { Body, State } from './state.js'

const versions = { takeover: 2, body: 1 } as const

const createAgent = (
  launchSpec: ProviderAgent<State, Body>['launchSpec'],
  clientName: string
): ProviderAgent<State, Body> => ({
  checkSettings: ({ model, settings }) => {
    codexApplied(settings)
  },
  forkRunsIn: 'candidate',
  isProcessLocalResume: resume => reportedForkEphemeral(resume) === true,
  // Codex takes a goal pause or clear for a thread it has not loaded.
  beforeResume: ['pause-goal', 'clear-goal'],
  steerMayStaySilent: true,
  launchSpec: createLaunchSpec(launchSpec),
  takeoverVersion: versions.takeover,
  hostToolChanges: ({ state, takeoverVersion }) =>
    takeoverVersion === 2 &&
    state?.liveTools &&
    state.socket.listChanged === true &&
    state.socketServer.length > 0
      ? 'live-now'
      : 'restart',
  turnEnd: {
    withHostTools: ToolSocket.withHostTools,
    bodyVersion: versions.body,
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
  recoveredPromptStarts: state =>
    Object.entries(state.promptTurns).map(([turnId, commandId]) => ({
      commandId,
      turnId
    })),
  driver: createDriver(),
  fold: createFold(clientName)
})

/** Configure the Codex harness and its optional setup and account services. */
export const codex = (
  options: ProviderOptions
): BuiltInProvider<State, Body> => {
  const reports = providerReport('codex')
  const metadata = createCodexServices(options, reports.line)
  let services: typeof metadata | undefined = metadata
  const current = () => {
    services ??= createCodexServices(options, reports.line)
    return services
  }
  return {
    id: metadata.id,
    displayName: metadata.displayName,
    company: metadata.company,
    support: codexSupport,
    queuedPromptFormat: 'content-blocks',
    configure: ({ report }) => reports.use(report),
    agent: createAgent(async input => {
      const launch = await current().launch()
      return codexLaunch({
        settings: { ...input.settings, ...launch },
        folder: input.folder
      })
    }, options.clientName),
    get setup() {
      const provider = current()
      return {
        read: () => provider.settleSetup(),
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
        parseModelId: CodexModelId.parse
      }
    },
    commands: { list: input => current().commands.list(input) },
    async close() {
      const retired = services
      services = undefined
      if (retired !== undefined) await retired.close()
    },
    usageHistory: metadata.usageHistory,
    deleteScratch: input => current().deleteScratch(input)
  }
}

export const codexProvider = {
  versions,
  id: 'codex',
  displayName: 'Codex',
  company: 'OpenAI',
  support: codexSupport,
  parseModelId: CodexModelId.parse,
  get setup() {
    return codexInstallOffer()
  },
  create: codex
}
