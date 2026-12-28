import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, inject, test } from 'vitest'
import { createSessionManager } from '../../index.js'
import {
  resolveAfterLinkInputs,
  type SignInLane
} from '../../providers/setup.js'
import { fakeProvider } from '../../test/fake-provider.js'
import { testTempRoot } from '../../test/temp-root.js'

const binary = inject('hyperKeeperBinary')

const lane: SignInLane = {
  id: 'with-code',
  label: 'With a code',
  kind: 'browser',
  steps: [{ kind: 'enter-input', text: 'Enter the code.', input: 'code' }],
  inputs: [
    {
      id: 'code',
      label: 'Code',
      type: 'string',
      required: false,
      secret: false,
      when: 'after-link'
    },
    {
      id: 'email',
      label: 'Email',
      type: 'email',
      required: false,
      secret: false
    }
  ],
  start: { startable: true }
}

test.skipIf(binary === null)(
  'submitSignIn hands the running sign-in its inputs as given',
  async () => {
    if (binary === null) throw new Error('Keeper is unavailable.')
    const dataDirectory = await mkdtemp(
      join(testTempRoot(), 'hyper-submit-sign-in-')
    )
    const received: Record<string, string>[] = []
    const base = fakeProvider()
    const taking = {
      ...base,
      account: {
        ...base.account,
        signIn: {
          start: async () => ({
            url: 'https://example.com',
            finished: Promise.resolve('cancelled' as const)
          }),
          cancel: async () => {},
          submit: async (inputs: Record<string, string>) => {
            received.push(resolveAfterLinkInputs(lane, inputs))
          }
        }
      }
    }
    const refusing = { ...fakeProvider(), id: 'plain' }
    const manager = await createSessionManager({
      dataDirectory,
      keeperBinary: binary,
      providers: [taking, refusing]
    })
    try {
      const inputs = { code: ' 4/0Ab-c d \n' }
      await manager.submitSignIn({ providerId: taking.id, inputs })
      expect(received).toEqual([inputs])
      // Declared, but given at start rather than after the link.
      await expect(
        manager.submitSignIn({
          providerId: taking.id,
          inputs: { email: 'a@b.c' }
        })
      ).rejects.toMatchObject({ kind: 'invalid-request' })
      await expect(
        manager.submitSignIn({ providerId: taking.id, inputs: { other: 'x' } })
      ).rejects.toMatchObject({ kind: 'invalid-request' })
      expect(received).toHaveLength(1)
      await expect(
        manager.submitSignIn({ providerId: refusing.id, inputs: { code: 'x' } })
      ).rejects.toMatchObject({ kind: 'provider-unavailable' })
    } finally {
      await manager.close()
      await rm(dataDirectory, { recursive: true, force: true })
    }
  }
)
