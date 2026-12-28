import type { HostTarget } from '../../platform/index.js'
import {
  describeUnavailableLanes,
  neverAcceptsSecret,
  providerSetupSchema
} from '../setup.js'
import { sdkVersion } from './sdk-install.js'

const source = 'https://cursor.com/docs/sdk'
// npm publishes no @cursor/sdk-win32-arm64, the Linux natives link glibc,
// and there is no musl package.
const cursorHosts: HostTarget[] = [
  { os: 'macos', arch: 'x64' },
  { os: 'macos', arch: 'arm64' },
  { os: 'linux', arch: 'x64', libc: 'glibc' },
  { os: 'linux', arch: 'arm64', libc: 'glibc' },
  { os: 'windows', arch: 'x64' }
]

const method = {
  kind: 'in-process' as const,
  command: 'Install Cursor SDK',
  changes: [`Hyper provider data: cursor/sdk/${sdkVersion}`],
  rerunsUpgrade: true,
  source
}

export const cursorSetup = describeUnavailableLanes(
  providerSetupSchema.parse({
    docsUrl: source,
    install: {
      hosts: cursorHosts,
      executable: '@cursor/sdk',
      supported: sdkVersion,
      methods: { macos: method, linux: method, windows: method }
    },
    signIn: {
      defaultLane: 'cursor-browser',
      lanes: [
        {
          id: 'cursor-browser',
          label: 'Cursor in the browser',
          kind: 'browser',
          steps: [
            { kind: 'open-link', text: 'Open the link and sign in to Cursor.' }
          ],
          inputs: [],
          start: { startable: true }
        },
        {
          id: 'api-key',
          label: 'API key',
          kind: 'api-key',
          steps: [{ kind: 'configure', text: neverAcceptsSecret }],
          inputs: [
            {
              id: 'key',
              label: 'API key',
              type: 'string',
              required: true,
              secret: true
            }
          ],
          start: { startable: false, reason: neverAcceptsSecret }
        }
      ]
    }
  })
)
