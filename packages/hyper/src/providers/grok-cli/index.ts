import type { BuiltInProvider, ProviderAgent } from '../contract.js'
import type { ProviderOptions, ProviderSupport } from '../index.js'
import { providerReport } from '../report.js'
import { ToolSocket } from '../tool-socket.js'
import { GrokCatalog } from './catalog.js'
import { createDriver } from './driver.js'
import { createFold, grokHostRelay } from './fold.js'
import { createLaunchSpec, launchArgs } from './launch.js'
import { GrokModelId } from './model-id.js'
import { grokProviderId } from './provider-id.js'
import { createGrokServices, grokInstallOffer } from './services.js'
import type { Body, State } from './state.js'

const versions = { takeover: 2, body: 1 } as const

const support = {
  images: { steer: false },
  // Grok gives its model an MCP image as a `data:` URL line of text (1.0.116).
  toolImages: { hostTools: false },
  toolUi: { readResource: true, callTool: true },
  handoff: { deliver: true, inlineContext: false },
  // `_x.ai/session/fork` copies the open session, or stops after the prompt
  // number Grok echoed for a turn. Grok does not fork ephemerally.
  fork: { latest: true, throughTurn: true, ephemeral: false },
  changeModel: true,
  hostTools: 'changeable',
  vendorTurns: true,
  // Held work: background commands, monitors and helpers (listed by
  // `_x.ai/task/list`, ended by `task/kill` / `subagent/cancel`), and
  // schedules (announced only; ended by `scheduler/delete`). Grok re-arms a
  // session's schedules when it is reopened, and fires an overdue one.
  // Its own prompt queue isn't reachable over ACP.
  work: {
    kinds: ['task', 'schedule'],
    list: ['task'],
    cancel: ['task', 'schedule'],
    cancelAll: false,
    readOutput: true,
    queuedControls: [],
    survivesRestart: ['schedule'],
    resumesOnReopen: true
  },
  turnDiff: false,
  continueTurn: false,
  limitReset: 'none',
  questions: {
    multiple: true,
    multiSelect: true,
    descriptions: true,
    text: true
  },
  approvalNotes: true,
  messageRoles: ['user'],
  compaction: { instructions: true, whileTurnRuns: 'joins' },
  goals: {
    setStartsTurn: true,
    acrossTurns: false,
    state: true,
    pause: false,
    tokenBudget: false
  },
  commandsFromText: true,
  commands: { withoutSession: true },
  vendorTools: {
    changeable: true,
    helpers: ['leave'],
    questions: ['leave', 'off'],
    memory: ['leave', 'off']
  }
} satisfies ProviderSupport

const createAgent = (options: {
  clientName: string
  executable?: string
  home?: string
}): ProviderAgent<State, Body> => ({
  checkSettings: ({ model, settings }) => {
    launchArgs({ model, settings }, true)
  },
  launchSpec: createLaunchSpec(options),
  forkRunsIn: 'source',
  asksCommands: 'always',
  takeoverVersion: versions.takeover,
  hostToolChanges: ({ state, takeoverVersion }) =>
    takeoverVersion === versions.takeover &&
    state?.liveTools === true &&
    grokHostRelay(state)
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
  driver: createDriver(),
  fold: createFold(options)
})

/** Grok over ACP on stdio: one `grok agent --no-leader stdio` process. */
export const grok = (
  options: ProviderOptions
): BuiltInProvider<State, Body> => {
  const reports = providerReport(grokProviderId)
  const opened = createGrokServices(options, reports.line)
  let services: typeof opened | undefined = opened
  const current = () => {
    services ??= createGrokServices(options, reports.line)
    return services
  }
  return {
    id: grokProviderId,
    displayName: opened.displayName,
    company: opened.company,
    support,
    queuedPromptFormat: 'content-blocks',
    // Grok runs a command from the first text block when it begins with "/".
    startsCommand: text => text.startsWith('/'),
    configure: ({ report }) => reports.use(report),
    agent: createAgent(options),
    commands: { list: input => current().commands.list(input) },
    get setup() {
      const provider = current()
      return {
        read: () => provider.setup,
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
        // Offer every permission Grok can use with its approval callbacks.
        catalogue: (input: { refresh?: boolean; signal: AbortSignal }) =>
          provider.models.catalogue(input).then(GrokCatalog.stdioPermissions),
        parseModelId: GrokModelId.parse
      }
    },
    deleteScratch: input => current().deleteScratch(input),
    usageHistory: () => current().usageHistory(),
    async close() {
      const retired = services
      services = undefined
      if (retired !== undefined) await retired.stopEverything()
    }
  }
}

export const grokProvider = {
  versions,
  id: grokProviderId,
  displayName: 'Grok CLI',
  company: 'xAI',
  support,
  parseModelId: GrokModelId.parse,
  get setup() {
    return grokInstallOffer()
  },
  create: grok
}
