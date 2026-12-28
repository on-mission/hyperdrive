import type { z } from 'zod'
import { everyHost } from '../../platform/index.js'
import {
  describeUnavailableLanes,
  type installMethodSchema,
  neverAcceptsSecret,
  notYet,
  type ProviderSetup,
  providerSetupSchema
} from '../setup.js'
import { codexCredentialEnvironmentNames } from './environment.js'
import { supportedCodexRange } from './version.js'

const source = 'https://developers.openai.com/codex/cli'

const command = 'curl -fsSL https://chatgpt.com/codex/install.sh | sh'

const unixChanges = [
  '~/.local/bin/codex',
  'metadata under ~/.codex/packages/standalone',
  'may update a shell profile to add ~/.local/bin to PATH'
]

const windowsSource = 'https://chatgpt.com/codex/install.ps1'

const windowsChanges = [
  '%LOCALAPPDATA%\\Programs\\OpenAI\\Codex\\bin\\codex.exe',
  'Windows User PATH'
]

const method = {
  changes: unixChanges,
  rerunsUpgrade: true,
  source,
  env: { CODEX_NON_INTERACTIVE: '1' }
} satisfies Omit<z.input<typeof installMethodSchema>, 'command'>

const [openaiApiKey, codexApiKey, codexAccessToken] =
  codexCredentialEnvironmentNames

const notUsable = `An ${openaiApiKey}, ${codexApiKey} or ${codexAccessToken} in the environment is removed before Codex runs, so an API key or access token is not usable through Hyper.`

/** The lanes Hyper can start for Codex, each with a launch below. */
export const codexStartableLaneIds = [
  'chatgpt-browser',
  'chatgpt-device'
] as const

export type CodexStartableLaneId = (typeof codexStartableLaneIds)[number]

/** The app-server login type for each startable lane. */
export const codexLaunch: Record<
  CodexStartableLaneId,
  'chatgpt' | 'chatgptDeviceCode'
> = {
  'chatgpt-browser': 'chatgpt',
  'chatgpt-device': 'chatgptDeviceCode'
}

const codexRecipe = {
  docsUrl: source,
  install: {
    // OpenAI's installer selects musl builds for both Linux arches, and ships
    // Windows x64 and arm64. https://developers.openai.com/codex/cli
    hosts: [...everyHost],
    executable: 'codex',
    supported: supportedCodexRange,
    methods: {
      macos: { ...method, command },
      linux: { ...method, command },
      windows: {
        command: `irm ${windowsSource} | iex`,
        changes: windowsChanges,
        rerunsUpgrade: true,
        source: windowsSource,
        env: { CODEX_NON_INTERACTIVE: '1' }
      }
    }
  },
  signIn: {
    defaultLane: 'chatgpt-browser',
    lanes: [
      {
        id: codexStartableLaneIds[0],
        label: 'ChatGPT in the browser',
        kind: 'browser',
        steps: [
          {
            kind: 'open-link',
            text: 'Open the link, sign in to ChatGPT, and pick the workspace.'
          }
        ],
        inputs: [],
        start: { startable: true }
      },
      {
        id: codexStartableLaneIds[1],
        label: 'ChatGPT with a device code',
        kind: 'device-code',
        steps: [
          {
            kind: 'show-code',
            text: 'Open the link on any device and type the code.'
          }
        ],
        inputs: [],
        start: { startable: true }
      },
      {
        id: 'api-key',
        label: 'API key',
        kind: 'api-key',
        steps: [
          {
            kind: 'run-command',
            text: 'Run this yourself. The key is not usable through Hyper.',
            command: 'codex login --with-api-key'
          },
          { kind: 'configure', text: notUsable }
        ],
        inputs: [
          {
            id: 'key',
            label: 'API key',
            type: 'string',
            required: true,
            secret: true
          }
        ],
        start: {
          startable: false,
          reason: `${neverAcceptsSecret} ${notUsable}`
        }
      },
      {
        id: 'preconfigured',
        label: 'Preconfigured',
        kind: 'preconfigured',
        steps: [
          {
            kind: 'configure',
            text: `An admin sets up an access token or workload identity outside Hyper. ${notUsable} Workload identity that is not one of those variables is outside Hyper.`
          }
        ],
        inputs: [],
        start: {
          startable: false,
          reason: `Set up outside Hyper. ${notUsable} Workload identity that is not one of those variables is outside Hyper.`
        }
      }
    ]
  }
} satisfies z.input<typeof providerSetupSchema>

export const codexSetup: ProviderSetup = describeUnavailableLanes(
  providerSetupSchema.parse(codexRecipe)
)
