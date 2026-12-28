import { describe, expect, it, vi } from 'vitest'
import { serveResponseSchemas } from '../../endpoint/wire.js'
import { currentHost, everyHost, hostIn } from '../../platform/index.js'
import { claudeSetup } from '../claude/setup.js'
import {
  ProviderStatus,
  statusFromEvidence,
  type VersionIssue
} from '../options.js'
import { readProviderStatus } from '../read-account.js'

describe('provider status', () => {
  it('keeps install and sign-in precedence and serializes update issues', () => {
    const issues: readonly [VersionIssue, ...VersionIssue[]] = [
      {
        component: 'SDK',
        feature: 'edits',
        requiredVersion: '2',
        currentVersion: '1'
      }
    ]
    const methods: Record<'key', 'unsupported'> = { key: 'unsupported' }
    expect(statusFromEvidence({ kind: 'missing' }, methods, 'test')).toEqual({
      status: 'not-installed'
    })
    expect(
      statusFromEvidence(
        { kind: 'installed', issues, signIn: { kind: 'signed-out' } },
        methods,
        'test'
      ).status
    ).toBe('not-signed-in')
    expect(
      statusFromEvidence(
        {
          kind: 'installed',
          issues,
          signIn: {
            kind: 'signed-in',
            method: 'key',
            account: { plan: null, email: null }
          }
        },
        methods,
        'test'
      ).status
    ).toBe('not-signed-in')
    const status = statusFromEvidence(
      {
        kind: 'installed',
        issues,
        signIn: {
          kind: 'signed-in',
          method: null,
          account: { plan: null, email: null }
        }
      },
      methods,
      'test'
    )
    expect(ProviderStatus.isSignedIn(status)).toBe(true)
    expect(
      serveResponseSchemas.status.parse(JSON.parse(JSON.stringify(status)))
    ).toEqual(status)
    expect(
      serveResponseSchemas.status.safeParse({ ...status, issues: [] }).success
    ).toBe(false)
  })

  it('reports a provider that does not run on this host without reading its account', async () => {
    const host = currentHost()
    if (host === null) throw new Error('This test runs on a known host.')
    const hosts = everyHost.filter(item => !hostIn([item], host))
    const read = vi.fn()
    const status = await readProviderStatus(
      {
        id: 'fake',
        account: {
          methods: {},
          read,
          checkForUpdate: vi.fn(),
          signIn: null,
          limits: null
        },
        setup: {
          read: () => ({
            ...claudeSetup,
            offer: { offered: false, reason: 'Unused.' },
            install: { ...claudeSetup.install, hosts }
          })
        }
      },
      new AbortController().signal
    )
    expect(status).toEqual({
      status: 'unsupported-host',
      host,
      supported: hosts
    })
    expect(read).not.toHaveBeenCalled()
  })
})
