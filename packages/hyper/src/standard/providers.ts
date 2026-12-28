import { chmodSync, writeFileSync } from 'node:fs'
import { access, mkdir, readFile, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  antigravity,
  claude,
  codex,
  cursor,
  grok,
  type AnyProvider as Provider
} from '../index.js'
import { dataFolder } from '../platform/data-folder.js'
import { cursorProviderId } from '../providers/cursor/provider-id.js'
import {
  installSdk,
  sdkDirectory,
  sdkInstalled
} from '../providers/cursor/sdk-install.js'

/**
 * Antigravity runs against the offline stand-in when HYPER_ANTIGRAVITY_STAND_IN
 * is 1: a labelled offline run, not a live one. Otherwise it is the real agy.
 */
const standInAgy = (dataDirectory: string): string => {
  const script = fileURLToPath(
    new URL(
      '../../src/providers/antigravity/test/stand-in-agy.cjs',
      import.meta.url
    )
  )
  const path = `${dataDirectory}/agy-stand-in`
  writeFileSync(
    path,
    `#!/bin/sh\nexec '${process.execPath}' '${script}' "$@"\n`
  )
  chmodSync(path, 0o755)
  return path
}

type Entry = {
  create(dataDirectory: string): Provider
  model: string | RegExp
  /** Catalogue effort sent on a standard start, instead of the model default. */
  effort?: string
  standIn?: boolean
  /** Provider does not support sub-agents. */
  noHelpers?: boolean
  /** The harness's command list says nothing about where an entry comes from. */
  noCommandSources?: true
  /** The harness does not announce a skill written while a session runs. */
  noCommandChanges?: true
  /**
   * The name the provider's vendor allows for the host-tool server. Defaults to
   * `standard_host`; a vendor with an allowlist names the server it allows.
   */
  hostServer?: string
  /** Helper threads are only present as raw harness frames. */
  rawHelperActivity?: boolean
  helperModel?: string
  /** A command the harness runs from a message's text, cheap and with no side effect. */
  command?: string
  prepare?(dataDirectory: string): Promise<void>
}

const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}

// A directory symlink needs privileges on Windows; a junction does not (absolute targets only).
const folderLink = process.platform === 'win32' ? 'junction' : 'dir'

const sharedCursorProviderDir = (): string =>
  join(tmpdir(), 'hyper-standard-cursor-sdk', 'providers', cursorProviderId)

let sharedCursorSdk: Promise<string> | undefined

const ensureSharedCursorSdk = async (): Promise<string> => {
  sharedCursorSdk ??= (async () => {
    const providerDirectory = sharedCursorProviderDir()
    if (!sdkInstalled(providerDirectory)) {
      await mkdir(providerDirectory, { recursive: true })
      await installSdk(providerDirectory)({
        signal: AbortSignal.timeout(600_000),
        progress: () => {}
      })
    }
    return sdkDirectory(providerDirectory)
  })()
  return sharedCursorSdk
}

export const providers: Readonly<Record<string, Entry>> = {
  codex: {
    create: dataDirectory =>
      codex({ clientName: 'Hyper standard', dataDirectory }),
    model: 'gpt-6.1-terra'
  },
  cursor: {
    helperModel: 'composer-2.5',
    create(dataDirectory) {
      const provider = cursor({ clientName: 'Hyper standard', dataDirectory })
      const initial = provider.agent.fold.initial
      // Personal skills, rules, hooks and MCP servers stay out of the runs.
      provider.agent.fold.initial = input => {
        const all = record(input.settings['harnessOptions'])
        const own = record(all[cursorProviderId])
        return initial({
          ...input,
          settings: {
            ...input.settings,
            harnessOptions: {
              ...all,
              [cursorProviderId]: {
                ...own,
                local: { settingSources: [], ...record(own['local']) }
              }
            }
          }
        })
      }
      return provider
    },
    model: process.env['HYPER_STANDARD_CURSOR_MODEL'] ?? 'grok-4.7',
    async prepare(dataDirectory) {
      const shared = await ensureSharedCursorSdk()
      // The same version folder under this data folder's Cursor SDK root, not yet linked on fresh data.
      const linked = join(
        dataFolder.provider(dataDirectory, cursorProviderId),
        'sdk',
        basename(shared)
      )
      await mkdir(dirname(linked), { recursive: true })
      try {
        await access(linked)
      } catch {
        await symlink(shared, linked, folderLink)
      }
    }
  },
  antigravity: {
    noHelpers: true,
    noCommandSources: true,
    noCommandChanges: true,
    create: dataDirectory =>
      antigravity({
        clientName: 'Hyper standard',
        ...(process.env['HYPER_ANTIGRAVITY_STAND_IN'] === '1'
          ? { executable: standInAgy(dataDirectory) }
          : {})
      }),
    command: '/plan',
    model: 'gemini-4-hydrogen',
    hostServer: 'hyper_host_tools',
    standIn: process.env['HYPER_ANTIGRAVITY_STAND_IN'] === '1'
  },
  claude: {
    create(dataDirectory) {
      const provider = claude({ clientName: 'Hyper standard', dataDirectory })
      const initial = provider.agent.fold.initial
      // Personal permission hooks would otherwise answer the test's approvals.
      provider.agent.fold.initial = input =>
        initial({
          ...input,
          settings: {
            ...input.settings,
            // The commands case reads the test project's own skills.
            settingSources:
              process.env['HYPER_STANDARD_CLAUDE_SOURCES'] === 'project'
                ? ['project']
                : []
          }
        })
      return provider
    },
    command: '/context',
    model: process.env['HYPER_STANDARD_CLAUDE_MODEL'] ?? /haiku/i,
    async prepare(dataDirectory) {
      const sdk = dirname(
        createRequire(import.meta.url).resolve('@anthropic-ai/claude-agent-sdk')
      )
      const { version } = JSON.parse(
        await readFile(join(sdk, 'package.json'), 'utf8')
      )
      const installed = join(
        dataDirectory,
        'providers',
        'claude',
        'sdk',
        version
      )
      const scope = join(installed, 'node_modules', '@anthropic-ai')
      await mkdir(scope, { recursive: true })
      await symlink(sdk, join(scope, 'claude-agent-sdk'), folderLink)
      await writeFile(join(installed, 'complete'), version)
    }
  },
  'grok-cli': {
    create: dataDirectory =>
      grok({ clientName: 'Hyper standard', dataDirectory }),
    command: '/context',
    model: process.env['HYPER_STANDARD_GROK_MODEL'] ?? 'grok-4.7-build',
    // Five approval runs at low all asked once and removed the file.
    // grok-4.7 at medium was 4 of 5; one run asked twice and sat on the second.
    effort: 'low'
  }
}
