import { dataFolder } from '../../platform/data-folder.js'
import type { Catalogue } from '../catalogue.js'
import type { BuiltInProvider, ProviderAgent } from '../contract.js'
import type { ProviderOptions } from '../index.js'
import { providerReport } from '../report.js'
import type { SignInRequest } from '../setup.js'
import { createDriver } from './driver.js'
import { endRunningWork } from './end-work.js'
import { createFold } from './fold.js'
import { cursorHistory } from './history.js'
import {
  launchWithCatalogue,
  registerCursorKeeperLaunch,
  workerLaunch
} from './launch.js'
import type { SdkModel } from './model-id.js'
import { CursorModelId, toSdkSelection } from './model-id.js'
import { cursorProviderId } from './provider-id.js'
import {
  createCursorServices,
  cursorInstallOffer,
  cursorSupport
} from './services.js'
import type { Body, State } from './state.js'

const versions = { takeover: 1, body: 1 } as const

const createAgent = (
  launchSpec: ProviderAgent<State, Body>['launchSpec'],
  sdkModels: () => readonly SdkModel[]
): ProviderAgent<State, Body> => ({
  checkSettings: ({ model, settings }) => {
    toSdkSelection({ id: model, displayName: model }, settings)
  },
  launchSpec,
  takeoverVersion: versions.takeover,
  hostToolChanges: () => 'next-message',
  endRunningWork,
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
  driver: createDriver(sdkModels),
  fold: createFold()
})

type CursorServices = ReturnType<typeof createCursorServices>

/** Configure the Cursor harness and its optional setup and account services. */
export const cursor = (
  options: ProviderOptions
): BuiltInProvider<State, Body> => {
  const reports = providerReport(cursorProviderId)
  let services: CursorServices | undefined
  let nodeBinary: string | undefined
  let cachedCatalogue: Catalogue | undefined
  let catalogueGeneration = 0
  const dropCachedCatalogue = (): void => {
    cachedCatalogue = undefined
    catalogueGeneration++
  }
  const ensureServices = (): CursorServices => {
    if (services === undefined) {
      // Standalone providers, such as the CLI install command, use their Node.
      services = createCursorServices(
        options,
        nodeBinary ?? process.execPath,
        reports.line
      )
    }
    return services
  }
  const fetchCatalogue = (signal: AbortSignal): Promise<Catalogue> => {
    const loaded = ensureServices()
    const generation = ++catalogueGeneration
    return loaded.models.catalogue({ signal }).then(catalogue => {
      if (generation === catalogueGeneration) cachedCatalogue = catalogue
      return catalogue
    })
  }
  const catalogue = async (input: {
    refresh?: boolean
    signal: AbortSignal
  }): Promise<Catalogue> => {
    if (input.refresh === true) catalogueGeneration++
    if (input?.refresh !== true && cachedCatalogue !== undefined)
      return cachedCatalogue
    return fetchCatalogue(input.signal)
  }
  const sdkRows = (): readonly SdkModel[] => services?.sdkModels() ?? []
  const directory =
    options.dataDirectory === undefined
      ? null
      : dataFolder.provider(options.dataDirectory, cursorProviderId)
  const provider: BuiltInProvider<State, Body> = {
    id: cursorProviderId,
    displayName: 'Cursor',
    company: 'Anysphere',
    support: cursorSupport,
    // Cursor's service SDK worker may start before an agent StartInput exists.
    configure: ({ nodeBinary: configuredNodeBinary, report }) => {
      reports.use(report)
      nodeBinary = configuredNodeBinary
      services?.setNodeBinary(configuredNodeBinary)
    },
    agent: createAgent(input => {
      return launchWithCatalogue(input, provider, sdkRows)
    }, sdkRows),
    setup: {
      read: () => ensureServices().settleSetup(),
      install: input => ensureServices().install(input),
      cancelInstall: input => ensureServices().cancelInstall(input)
    },
    get account() {
      const inner = ensureServices().account
      return {
        ...inner,
        signIn: {
          start: async (
            signInOptions: SignInRequest & { signal: AbortSignal }
          ) => {
            const signIn = await inner.signIn.start(signInOptions)
            void signIn.finished.then(
              outcome => {
                if (outcome === 'signed-in') dropCachedCatalogue()
              },
              () => undefined
            )
            return signIn
          },
          cancel: () => inner.signIn.cancel()
        }
      }
    },
    models: {
      catalogue,
      parseModelId: CursorModelId.parse
    },
    deleteScratch: input => ensureServices().deleteScratch(input),
    usageHistory: () => cursorHistory({}),
    async close() {
      const current = services
      services = undefined
      dropCachedCatalogue()
      await current?.close()
    }
  }
  if (directory !== null) {
    registerCursorKeeperLaunch(provider, () => workerLaunch(directory))
  }
  return provider
}

export const cursorProvider = {
  versions,
  id: cursorProviderId,
  displayName: 'Cursor',
  company: 'Anysphere',
  support: cursorSupport,
  parseModelId: CursorModelId.parse,
  get setup() {
    return cursorInstallOffer()
  },
  create: cursor
}
