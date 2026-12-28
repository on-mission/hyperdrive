import { StringDecoder } from 'node:string_decoder'
import { z } from 'zod'
import { HyperFailure } from '../../failure.js'
import type { ProviderAccount, SignInOutcome } from '../index.js'
import { signInResult } from '../index.js'
import {
  inputRequired,
  resolveAfterLinkInputs,
  resolveSignInLane,
  type SignInLane
} from '../setup.js'
import { startAntigravityCodeSignIn } from './code-sign-in.js'
import type { AntigravityConnections } from './connection.js'
import { startAntigravityEnterpriseSignIn } from './enterprise-sign-in.js'
import { antigravitySetup } from './setup.js'

const methods = z.object({ authMethods: z.array(z.object({ id: z.string() })) })

type Attempt = {
  controller: AbortController
  done: Promise<void>
  // Set once the code lane is running: what it takes and where it goes.
  code: { lane: SignInLane; write: (code: string) => Promise<void> } | null
}

/** The lane that runs `agy acp --login` and takes the code the user pastes. */
const codeLaneId = 'google-code'
/** The lane that saves a Gemini Enterprise project and region, then runs `agy login --no-browser` with a code. */
const enterpriseLaneId = 'enterprise'

/** Start, cancel and feed one Antigravity sign-in: ACP authentication, `agy acp --login` with a code, or Gemini Enterprise with a code. */
export const createAntigravitySignIn = (input: {
  connections: AntigravityConnections
  executable: () => string
  signedIn: (signal: AbortSignal) => Promise<boolean>
}): NonNullable<ProviderAccount<never>['signIn']> => {
  let active: Attempt | null = null
  const alreadyRunning = () =>
    new HyperFailure(
      'already-running',
      'An Antigravity sign-in is already in progress.'
    )
  return {
    start: async request => {
      const lane = resolveSignInLane(antigravitySetup, request)
      if (active !== null) throw alreadyRunning()
      if (lane.id === codeLaneId || lane.id === enterpriseLaneId) {
        const controller = new AbortController()
        const attempt: Attempt = {
          controller,
          done: Promise.resolve(),
          code: null
        }
        active = attempt
        try {
          const signal = AbortSignal.any([controller.signal, request.signal])
          const started =
            lane.id === enterpriseLaneId
              ? await startAntigravityEnterpriseSignIn({
                  executable: input.executable(),
                  project: request.inputs?.['projectId'] ?? '',
                  location: request.inputs?.['region'] ?? '',
                  signal,
                  signedIn: input.signedIn
                })
              : await startAntigravityCodeSignIn({
                  executable: input.executable(),
                  signal,
                  signedIn: input.signedIn
                })
          attempt.code = { lane, write: started.submit }
          attempt.done = started.finished.then(
            () => undefined,
            () => undefined
          )
          void attempt.done.then(() => {
            if (active === attempt) active = null
          })
          return signInResult({
            url: started.url,
            next: 'open-link',
            lane: request.lane,
            finished: started.finished,
            output: started.output
          })
        } catch (error) {
          if (active === attempt) active = null
          throw error
        }
      }
      const controller = new AbortController()
      const signal = AbortSignal.any([controller.signal, request.signal])
      const link = Promise.withResolvers<string | null>()
      const started = Promise.withResolvers<void>()
      let url: string | undefined
      let stderr = ''
      let published = false
      const decoder = new StringDecoder('utf8')
      const readStderr = (chunk: Buffer) => {
        stderr += decoder.write(chunk)
        if (published) return
        const match = /https?:\/\/[^\s]+(?=\s)/.exec(stderr)
        if (match !== null) {
          published = true
          url = match[0]
          link.resolve(url)
        }
      }
      const finished = (async (): Promise<SignInOutcome> => {
        let connection: Awaited<
          ReturnType<AntigravityConnections['openAuth']>
        > | null = null
        try {
          signal.throwIfAborted()
          connection = await input.connections.openAuth(signal, readStderr)
          const advertised = methods.safeParse(connection.initialization)
          if (
            !advertised.success ||
            !advertised.data.authMethods.some(
              method => method.id === 'oauth-personal'
            )
          )
            throw new HyperFailure(
              'provider-unavailable',
              'Antigravity did not offer Google sign-in.',
              { cause: connection.initialization }
            )
          const authentication = connection.request('authenticate', {
            methodId: 'oauth-personal'
          })
          started.resolve()
          await authentication
          signal.throwIfAborted()
          if (!(await input.signedIn(signal)))
            throw new HyperFailure(
              'provider-unavailable',
              'Antigravity did not confirm sign-in.',
              { cause: stderr }
            )
          return 'signed-in'
        } catch (error) {
          if (signal.aborted) {
            started.reject(
              new HyperFailure('cancelled', 'The sign-in was cancelled.', {
                cause: error
              })
            )
            return 'cancelled'
          }
          const exit =
            connection === null ? null : await connection.exitWithin()
          const failure =
            exit === null
              ? new HyperFailure(
                  'provider-unavailable',
                  [
                    error instanceof Error
                      ? error.message
                      : 'Antigravity sign-in failed.',
                    stderr
                  ]
                    .filter(Boolean)
                    .join('\n'),
                  { cause: error }
                )
              : new HyperFailure(
                  'provider-unavailable',
                  `Antigravity ACP exited (exit ${exit.status}, signal ${exit.signal}).\n${stderr}`,
                  { cause: error }
                )
          started.reject(failure)
          throw failure
        } finally {
          link.resolve(null)
          if (connection !== null) await input.connections.release(connection)
        }
      })()
      const done = finished.then(
        () => undefined,
        () => undefined
      )
      active = { controller, done, code: null }
      void done.then(() => {
        if (active?.controller === controller) active = null
      })
      await started.promise
      return {
        next: 'in-browser',
        ...(url === undefined ? {} : { url }),
        link: link.promise,
        finished
      }
    },
    cancel: async () => {
      const attempt = active
      if (attempt === null) return
      attempt.controller.abort()
      await attempt.done
    },
    submit: async inputs => {
      const code = active?.code ?? null
      if (code === null)
        throw new HyperFailure(
          'invalid-request',
          'No sign-in is waiting for input.'
        )
      const { code: value } = resolveAfterLinkInputs(code.lane, inputs)
      if (value === undefined)
        throw new HyperFailure('invalid-request', inputRequired)
      await code.write(value)
    }
  }
}
