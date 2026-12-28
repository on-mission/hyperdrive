import type { z } from 'zod'
import { everyHost } from '../../platform/index.js'
import {
  describeUnavailableLanes,
  type installMethodSchema,
  neverAcceptsSecret,
  notYet,
  type ProviderSetup,
  providerSetupSchema,
  type signInInputSchema,
  type stepSchema
} from '../setup.js'
import { sdkVersion } from './sdk-install.js'
import { supportedClaudeRange } from './version.js'

const source = 'https://code.claude.com/docs/en/setup'

const command = 'curl -fsSL https://claude.ai/install.sh | bash'

const changes = [
  '~/.local/bin/claude',
  'versions in ~/.local/share/claude',
  `Hyper provider data: claude/sdk/${sdkVersion}`
]

const windowsSource = 'https://claude.ai/install.ps1'

const windowsCommand = `irm ${windowsSource} | iex`

const windowsChanges = [
  '%USERPROFILE%\\.local\\bin\\claude.exe',
  `Hyper provider data: claude/sdk/${sdkVersion}`
]

const method = {
  command,
  changes,
  rerunsUpgrade: true,
  source
} satisfies z.input<typeof installMethodSchema>

const email = {
  id: 'email',
  label: 'Email',
  type: 'email',
  required: false,
  secret: false
} satisfies z.input<typeof signInInputSchema>

const apiKeyNotUsable =
  'ANTHROPIC_API_KEY and ANTHROPIC_AUTH_TOKEN are removed before Claude runs. An API key is not usable through Hyper.'

const cloudNotUsable =
  'Bedrock, Vertex and Foundry selectors (CLAUDE_CODE_USE_BEDROCK, CLAUDE_CODE_USE_VERTEX, CLAUDE_CODE_USE_FOUNDRY and the related keys) are removed before Claude runs, so a cloud provider is not usable through Hyper.'

const code = {
  id: 'code',
  label: 'Code from the sign-in page',
  type: 'string',
  required: false,
  secret: false,
  when: 'after-link'
} satisfies z.input<typeof signInInputSchema>

const browserSteps = (where: string) =>
  [
    {
      kind: 'open-link',
      text: `Open the link and sign in ${where}. Type a one-time code on the page if Claude asks. Hyper does not relay that code.`
    }
  ] satisfies z.input<typeof stepSchema>[]

/** The lanes Hyper can start for Claude, each with a launch below. */
export const claudeStartableLaneIds = ['subscription'] as const

export type ClaudeStartableLaneId = (typeof claudeStartableLaneIds)[number]

/** The `claude auth login` arguments for each startable lane. */
export const claudeLaunch: Record<ClaudeStartableLaneId, readonly string[]> = {
  subscription: ['--claudeai']
}

const claudeRecipe = {
  docsUrl: source,
  install: {
    // Anthropic setup docs: macOS, Linux (glibc, and musl on Alpine 3.19+) and
    // Windows, on x64 and arm64. https://code.claude.com/docs/en/setup
    hosts: [...everyHost],
    executable: 'claude',
    supported: supportedClaudeRange,
    methods: {
      macos: method,
      linux: method,
      windows: {
        command: windowsCommand,
        changes: windowsChanges,
        rerunsUpgrade: true,
        source: windowsSource
      }
    }
  },
  signIn: {
    defaultLane: 'subscription',
    lanes: [
      {
        id: claudeStartableLaneIds[0],
        label: 'Claude subscription',
        kind: 'browser',
        steps: [
          {
            kind: 'open-link',
            text: 'Open the link and sign in to claude.ai.'
          },
          {
            kind: 'enter-input',
            text: 'If the page shows a code, enter it here.',
            input: 'code'
          }
        ],
        inputs: [code],
        start: { startable: true }
      },
      {
        id: 'console',
        label: 'Anthropic Console',
        kind: 'browser',
        steps: browserSteps('at the Anthropic Console'),
        inputs: [email],
        start: { startable: false, reason: notYet }
      },
      {
        id: 'sso',
        label: 'Company SSO',
        kind: 'enterprise',
        steps: browserSteps("through your organisation's SSO"),
        inputs: [email],
        start: { startable: false, reason: notYet }
      },
      {
        id: 'api-key',
        label: 'API key',
        kind: 'api-key',
        steps: [
          {
            kind: 'configure',
            text: `Set ANTHROPIC_API_KEY yourself. ${apiKeyNotUsable}`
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
      },
      {
        id: 'cloud',
        label: 'Cloud provider',
        kind: 'preconfigured',
        steps: [
          {
            kind: 'configure',
            text: `Configure Bedrock, Vertex or Foundry outside Hyper. ${cloudNotUsable}`
          }
        ],
        inputs: [],
        start: { startable: false, reason: cloudNotUsable }
      }
    ]
  }
} satisfies z.input<typeof providerSetupSchema>

export const claudeSetup: ProviderSetup = describeUnavailableLanes(
  providerSetupSchema.parse(claudeRecipe)
)
