import type { z } from 'zod'
import type { HostTarget } from '../../platform/index.js'
import {
  describeUnavailableLanes,
  type installMethodSchema,
  neverAcceptsSecret,
  notYet,
  type ProviderSetup,
  providerSetupSchema
} from '../setup.js'
import { grokXaiKeyEnvironment } from './environment.js'
import { pinnedGrokVersion, supportedGrokRange } from './version.js'

// https://docs.grok.com/build/overview: Linux needs glibc 2.28+, and musl
// is not supported.
const grokHosts: HostTarget[] = [
  { os: 'macos', arch: 'x64' },
  { os: 'macos', arch: 'arm64' },
  { os: 'linux', arch: 'x64', libc: 'glibc' },
  { os: 'linux', arch: 'arm64', libc: 'glibc' },
  { os: 'windows', arch: 'x64' },
  { os: 'windows', arch: 'arm64' }
]

const docsUrl = 'https://docs.grok.com/build/overview'

const source = 'https://x.ai/cli/install.sh'

const command = `curl -fsSL ${source} | bash -s ${pinnedGrokVersion}`

const changes = ['puts grok on PATH; the vendor does not document which files']

const method = {
  command,
  changes,
  rerunsUpgrade: false,
  source
} satisfies z.input<typeof installMethodSchema>

// The 1.x script reads the version from GROK_VERSION: the same pin as the bash
// recipe, so macOS, Linux and Windows stay on one version.
const windowsSource = 'https://x.ai/cli/install.ps1'

const windowsMethod = {
  command: `irm ${windowsSource} | iex`,
  env: { GROK_VERSION: pinnedGrokVersion },
  changes: [
    '%USERPROFILE%\\.grok\\bin\\grok.exe and grok-thin.exe',
    'Windows User PATH'
  ],
  rerunsUpgrade: false,
  source: windowsSource
} satisfies z.input<typeof installMethodSchema>

const apiKeyNotUsable = `${grokXaiKeyEnvironment.join(' and ')} are removed before Grok runs. Hyper only treats the grok.com or cursor.com sign-in line as ready, and it does not read a key stored in the vendor config, so an API key is not usable through Hyper.`

/** The lanes Hyper can start for Grok, each with a launch below. */
export const grokStartableLaneIds = ['device'] as const

export type GrokStartableLaneId = (typeof grokStartableLaneIds)[number]

/** The `grok login` launch for each startable lane. */
export const grokLaunch: Record<
  GrokStartableLaneId,
  { flag: string; env: Record<string, string> }
> = {
  device: { flag: '--device-auth', env: {} }
}

const grokRecipe = {
  docsUrl,
  install: {
    hosts: grokHosts,
    executable: 'grok',
    supported: supportedGrokRange,
    methods: {
      macos: method,
      linux: method,
      windows: windowsMethod
    }
  },
  signIn: {
    defaultLane: 'device',
    lanes: [
      {
        id: grokStartableLaneIds[0],
        label: 'Browser or code',
        kind: 'device-code',
        steps: [
          {
            kind: 'show-code',
            text: 'Grok drives this sign-in. It may open a browser, or it may show a link and a code. Use the result, which says which one happened.'
          }
        ],
        inputs: [],
        start: { startable: true }
      },
      {
        id: 'browser',
        label: 'Browser',
        kind: 'browser',
        steps: [{ kind: 'open-link', text: 'Open the link and sign in.' }],
        inputs: [],
        start: { startable: false, reason: notYet }
      },
      {
        id: 'enterprise',
        label: 'Company SSO',
        kind: 'enterprise',
        steps: [
          {
            kind: 'configure',
            text: 'An admin sets the OIDC issuer and client id. Hyper passes them to this sign-in only and does not store them.'
          },
          {
            kind: 'open-link',
            text: 'Open the link and sign in through your company.'
          }
        ],
        inputs: [
          {
            id: 'issuer',
            label: 'OIDC issuer',
            type: 'url',
            required: true,
            secret: false
          },
          {
            id: 'client-id',
            label: 'Client id',
            type: 'string',
            required: true,
            secret: false
          }
        ],
        start: { startable: false, reason: notYet }
      },
      {
        id: 'api-key',
        label: 'API key',
        kind: 'api-key',
        steps: [
          {
            kind: 'configure',
            text: `Set XAI_API_KEY yourself. ${apiKeyNotUsable}`
          }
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
          reason: `${neverAcceptsSecret} ${apiKeyNotUsable}`
        }
      }
    ]
  }
} satisfies z.input<typeof providerSetupSchema>

export const grokSetup: ProviderSetup = describeUnavailableLanes(
  providerSetupSchema.parse(grokRecipe)
)
