import type { z } from 'zod'
import type { HostTarget } from '../../platform/index.js'
import {
  describeUnavailableLanes,
  type installMethodSchema,
  neverAcceptsSecret,
  type ProviderSetup,
  providerSetupSchema
} from '../setup.js'
import { supportedAntigravityRange } from './version.js'

const source = 'https://antigravity.google/docs/install/'

const command = 'curl -fsSL https://antigravity.google/cli/install.sh | bash'

const changes = [
  '~/.local/bin/agy',
  'appends PATH lines to ~/.zshrc and ~/.zprofile'
]

const method = {
  command,
  changes,
  rerunsUpgrade: false,
  source
} satisfies z.input<typeof installMethodSchema>

const apiKeyNotUsable =
  'GEMINI_API_KEY and GOOGLE_* never reach agy. The vendor also requires its own modelProvider setting, so an API key is not usable through Hyper.'

// The installer refuses musl. The vendor ships Windows x64 and arm64; Windows
// is left out until it is qualified there.
const antigravityHosts: HostTarget[] = [
  { os: 'macos', arch: 'x64' },
  { os: 'macos', arch: 'arm64' },
  { os: 'linux', arch: 'x64', libc: 'glibc' },
  { os: 'linux', arch: 'arm64', libc: 'glibc' }
]

const antigravityRecipe = {
  docsUrl: source,
  notes: [
    'Hyper uses your own Antigravity profile (one active account, reused from the Antigravity app; nothing to enter).',
    "Several Antigravity accounts side by side, or a profile private to Hyper, aren't supported (on agy 1.5 a separate profile folder doesn't separate the sign-in, and Hyper won't fake a remote session to force it).",
    'The agent runs with your own Antigravity settings, rules and connected tools.',
    'Conversations Hyper starts are saved in your own Antigravity profile.',
    "Hyper offers no sign-out (the vendor's sign-out would also sign you out of the app).",
    "The app's tools reach agy through a relay command: on macOS `/bin/sh` running `/usr/bin/nc -U` on the socket, on Linux and Windows the Node executable Hyper uses, run with `-e`. A Gemini Enterprise allow-list must allow that command."
  ],
  install: {
    hosts: antigravityHosts,
    executable: 'agy',
    supported: supportedAntigravityRange,
    methods: {
      macos: method,
      linux: method,
      windows: {
        command: 'irm https://antigravity.google/cli/install.ps1 | iex',
        changes,
        rerunsUpgrade: false,
        source
      }
    }
  },
  signIn: {
    defaultLane: 'google',
    lanes: [
      {
        id: 'google',
        label: 'Google',
        kind: 'browser',
        steps: [
          {
            kind: 'open-link',
            text: "Antigravity opens Google's page. Sign in, then choose your plan."
          }
        ],
        inputs: [],
        start: { startable: true }
      },
      {
        id: 'google-code',
        label: 'Google, with a code',
        kind: 'browser',
        steps: [
          {
            kind: 'open-link',
            text: 'Open the link and sign in with Google.'
          },
          {
            kind: 'enter-input',
            text: 'Enter the code, or the full address of the page you land on.',
            input: 'code'
          }
        ],
        inputs: [
          {
            id: 'code',
            label: 'Code or landing page address',
            type: 'string',
            required: true,
            secret: false,
            when: 'after-link'
          }
        ],
        start: { startable: true }
      },
      {
        id: 'app',
        label: 'Antigravity app',
        kind: 'vendor-app',
        steps: [
          {
            kind: 'sign-in-to-app',
            text: 'Sign in to the Antigravity app. Hyper then finds you signed in. Nothing to enter here.'
          }
        ],
        inputs: [],
        start: { startable: false, reason: 'Nothing to start here.' }
      },
      {
        id: 'enterprise',
        label: 'Gemini Enterprise',
        kind: 'enterprise',
        steps: [
          {
            kind: 'open-link',
            text: 'Open the link and sign in with your Gemini Enterprise Google account.'
          },
          {
            kind: 'enter-input',
            text: 'Enter the code, or the full address of the page you land on.',
            input: 'code'
          }
        ],
        inputs: [
          {
            id: 'projectId',
            label: 'Google Cloud project ID',
            type: 'string',
            required: true,
            secret: false
          },
          {
            id: 'region',
            label: 'Region',
            type: 'string',
            required: true,
            secret: false,
            choices: ['us', 'global', 'eu']
          },
          {
            id: 'code',
            label: 'Code or landing page address',
            type: 'string',
            required: true,
            secret: false,
            when: 'after-link'
          }
        ],
        start: { startable: true }
      },
      {
        id: 'api-key',
        label: 'API key',
        kind: 'api-key',
        steps: [
          {
            kind: 'configure',
            text: `Set GEMINI_API_KEY and the provider setting yourself. ${apiKeyNotUsable}`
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

export const antigravitySetup: ProviderSetup = describeUnavailableLanes(
  providerSetupSchema.parse(antigravityRecipe)
)
