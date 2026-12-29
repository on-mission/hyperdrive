import { z } from 'zod'
import { instantSchema } from '../events/instant.js'
import { HyperFailure } from '../failure.js'
import {
  currentHost,
  type HostOperatingSystem,
  hostIn,
  hostTargetSchema,
  installMethodFor,
  installPlatformSchema
} from '../platform/index.js'

/** A lane that takes a secret must say this, and may say more after it. */
export const neverAcceptsSecret =
  "Hyper never accepts a secret. Use the vendor's own tool."

export const apiKeysComingSoon =
  'Hyper supports subscriptions only for now. API keys are coming soon.'

export const inputNotAccepted = 'That input is not accepted.'
export const inputRequired = 'That input is required.'
export const laneNotRecognized = 'That sign-in lane is not recognized.'
export const notYet = 'Not supported by Hyper yet.'

export const explicitExecutableReason =
  'Hyper was given a specific executable; install the vendor CLI yourself'

export const noHostMethodReason = 'Not available on this system yet.'

export const notOnThisHostReason = 'This provider does not run on this system.'

export const installMethodSchema = z.object({
  kind: z.enum(['shell', 'in-process']).optional(),
  command: z.string().min(1),
  env: z.record(z.string(), z.string()).optional(),
  changes: z.array(z.string().min(1)),
  rerunsUpgrade: z.boolean(),
  source: z.string().min(1)
})

export type InstallMethod = z.infer<typeof installMethodSchema>

export const installOfferSchema = z.discriminatedUnion('offered', [
  z.object({
    offered: z.literal(true),
    platform: installPlatformSchema,
    method: installMethodSchema
  }),
  z.object({ offered: z.literal(false), reason: z.string().min(1) })
])

export type InstallOffer = z.infer<typeof installOfferSchema>

export const stepSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('open-link'),
    text: z.string().min(1),
    url: z.string().min(1).optional()
  }),
  z.object({ kind: z.literal('show-code'), text: z.string().min(1) }),
  z.object({
    kind: z.literal('run-command'),
    text: z.string().min(1),
    command: z.string().min(1)
  }),
  z.object({
    kind: z.literal('sign-in-to-app'),
    text: z.string().min(1),
    url: z.string().min(1).optional()
  }),
  z.object({ kind: z.literal('configure'), text: z.string().min(1) }),
  z.object({
    kind: z.literal('enter-input'),
    text: z.string().min(1),
    input: z.string().min(1)
  })
])

export const signInInputSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  type: z.enum(['string', 'email', 'url']),
  required: z.boolean(),
  secret: z.boolean(),
  /** Absent: given with `startSignIn`. `after-link`: asked by the vendor once the user has opened the link. */
  when: z.literal('after-link').optional(),
  /** The only values the input takes, when it is one of a fixed few. */
  choices: z.array(z.string().min(1)).nonempty().optional()
})

const laneStartSchema = z.discriminatedUnion('startable', [
  z.object({ startable: z.literal(true) }),
  z.object({ startable: z.literal(false), reason: z.string().min(1) })
])

export const signInLaneSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  kind: z.enum([
    'browser',
    'device-code',
    'enterprise',
    'api-key',
    'vendor-app',
    'preconfigured'
  ]),
  steps: z.array(stepSchema),
  inputs: z.array(signInInputSchema),
  start: laneStartSchema
})

export type SignInLane = z.infer<typeof signInLaneSchema>

/**
 * What a provider needs before it is ready, as data. Every provider runs
 * under the user's own vendor profile: one account per provider on a
 * machine. Several accounts of one provider side by side, or a profile
 * private to Hyper, are not supported (vendor terms; on agy 1.5 a separate
 * profile folder doesn't even separate the sign-in).
 */
export const providerSetupSchema = z
  .object({
    docsUrl: z.string().min(1),
    notes: z.array(z.string().min(1)).optional(),
    offer: installOfferSchema.optional(),
    install: z.object({
      /**
       * The hosts this provider runs on: normally what the vendor ships for.
       * A host the vendor ships but this provider can't run on yet is left out.
       */
      hosts: z.array(hostTargetSchema).min(1),
      executable: z.string().min(1),
      supported: z.string().min(1),
      methods: z.partialRecord(installPlatformSchema, installMethodSchema),
      notOffered: z.string().min(1).optional()
    }),
    signIn: z.object({
      lanes: z.array(signInLaneSchema).min(1),
      defaultLane: z.string().min(1)
    })
  })
  .superRefine((value, ctx) => {
    const ids = new Set<string>()
    for (const [index, lane] of value.signIn.lanes.entries()) {
      if (ids.has(lane.id)) {
        ctx.addIssue({
          code: 'custom',
          message: 'A sign-in lane id is repeated.',
          path: ['signIn', 'lanes', index, 'id']
        })
      }
      ids.add(lane.id)
      for (const [stepIndex, step] of lane.steps.entries()) {
        if (step.kind !== 'enter-input') continue
        const named = lane.inputs.find(input => input.id === step.input)
        if (named?.when !== 'after-link') {
          ctx.addIssue({
            code: 'custom',
            message: 'An enter-input step must name an after-link input.',
            path: ['signIn', 'lanes', index, 'steps', stepIndex, 'input']
          })
        }
      }
      const secret = lane.inputs.some(input => input.secret)
      if (secret && lane.start.startable) {
        ctx.addIssue({
          code: 'custom',
          message: neverAcceptsSecret,
          path: ['signIn', 'lanes', index, 'start']
        })
      }
      if (
        secret &&
        !lane.start.startable &&
        !lane.start.reason.includes(neverAcceptsSecret)
      ) {
        ctx.addIssue({
          code: 'custom',
          message: neverAcceptsSecret,
          path: ['signIn', 'lanes', index, 'start', 'reason']
        })
      }
    }
    const named = value.signIn.lanes.find(
      lane => lane.id === value.signIn.defaultLane
    )
    if (named === undefined) {
      ctx.addIssue({
        code: 'custom',
        message: 'defaultLane does not name a lane.',
        path: ['signIn', 'defaultLane']
      })
      return
    }
    const anyStartable = value.signIn.lanes.some(lane => lane.start.startable)
    if (anyStartable && !named.start.startable) {
      ctx.addIssue({
        code: 'custom',
        message: 'defaultLane must name a startable lane.',
        path: ['signIn', 'defaultLane']
      })
    }
  })

/**
 * How to install a harness and sign in to it.
 *
 * @useDeclaredType
 */
export type ProviderSetup = z.infer<typeof providerSetupSchema>

/** Present unavailable built-in lanes without steps that Hyper cannot run. */
export const describeUnavailableLanes = (
  setup: ProviderSetup
): ProviderSetup => ({
  ...setup,
  signIn: {
    ...setup.signIn,
    lanes: setup.signIn.lanes.map(lane => {
      if (lane.start.startable) return lane
      const reason = lane.kind === 'api-key' ? apiKeysComingSoon : notYet
      return {
        ...lane,
        steps: [{ kind: 'configure', text: reason }],
        inputs: [],
        start: { startable: false, reason }
      }
    })
  }
})

export const resolvedProviderSetupSchema = providerSetupSchema.safeExtend({
  offer: installOfferSchema
})

/**
 * A provider's setup, with the install offer for this machine.
 *
 * @useDeclaredType
 */
export type ResolvedProviderSetup = z.infer<typeof resolvedProviderSetupSchema>

export const installEventSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('snapshot'),
    startedAt: instantSchema,
    output: z.array(z.string())
  }),
  z.object({
    type: z.literal('output'),
    stream: z.enum(['stdout', 'stderr']),
    text: z.string()
  }),
  z.object({ type: z.literal('checking') })
])

/**
 * Progress of an install.
 *
 * @useDeclaredType
 */
export type InstallEvent = z.infer<typeof installEventSchema>

export const installResultSchema = z.union([
  z.object({
    outcome: z.literal('installed')
  }),
  z.object({
    outcome: z.literal('failed'),
    reason: z.literal('exit'),
    exitCode: z.number(),
    tail: z.array(z.string())
  }),
  z.object({
    outcome: z.literal('failed'),
    reason: z.literal('not-found-after'),
    exitCode: z.literal(0),
    tail: z.array(z.string())
  }),
  z.object({
    outcome: z.literal('failed'),
    reason: z.literal('timeout'),
    tail: z.array(z.string()).optional()
  }),
  z.object({
    outcome: z.literal('failed'),
    reason: z.literal('spawn'),
    tail: z.array(z.string()).optional()
  }),
  z.object({
    outcome: z.literal('failed'),
    reason: z.literal('stop-failed'),
    message: z.string()
  }),
  z.object({
    outcome: z.literal('failed'),
    reason: z.literal('status-check'),
    message: z.string()
  }),
  z.object({ outcome: z.literal('cancelled') })
])

/**
 * How an install ended.
 *
 * @useDeclaredType
 */
export type InstallResult = z.infer<typeof installResultSchema>

export const immediateInstallSchema = z.union([
  z.object({
    outcome: z.literal('not-needed')
  }),
  z.object({
    outcome: z.literal('not-offered'),
    reason: z.string().min(1)
  })
])

export type ImmediateInstall = z.infer<typeof immediateInstallSchema>

export type { InstallRun, InstallStart } from './install.js'

/** Which sign-in lane to start, and its inputs. */
export type SignInRequest = {
  lane?: string
  inputs?: Record<string, string>
}

/** The lane a sign-in will run. Refuses anything Hyper must not start. */
export const resolveSignInLane = (
  setup: ProviderSetup,
  options?: SignInRequest
): SignInLane => {
  const id = options?.lane ?? setup.signIn.defaultLane
  const lane = setup.signIn.lanes.find(item => item.id === id)
  if (lane === undefined) {
    throw new HyperFailure('invalid-request', laneNotRecognized)
  }
  if (!lane.start.startable) {
    throw new HyperFailure('invalid-request', lane.start.reason)
  }
  const inputs = options?.inputs ?? {}
  for (const key of Object.keys(inputs)) {
    const field = lane.inputs.find(item => item.id === key)
    if (field === undefined || field.secret || field.when === 'after-link') {
      throw new HyperFailure('invalid-request', inputNotAccepted)
    }
    const value = inputs[key]
    const valid =
      value !== undefined &&
      !value.startsWith('-') &&
      (field.type === 'email'
        ? z.email().safeParse(value).success
        : field.type === 'url'
          ? z.url({ protocol: /^https$/ }).safeParse(value).success
          : value.length > 0) &&
      (field.choices === undefined || field.choices.includes(value))
    if (!valid) throw new HyperFailure('invalid-request', inputNotAccepted)
  }
  for (const field of lane.inputs) {
    if (!field.required || field.secret || field.when === 'after-link') continue
    const value = inputs[field.id]
    if (value === undefined || value.length === 0) {
      throw new HyperFailure('invalid-request', inputRequired)
    }
  }
  return lane
}

/** The after-link inputs a running lane takes. Refuses an id the lane does not declare after-link. No shape check. */
export const resolveAfterLinkInputs = (
  lane: SignInLane,
  inputs: Record<string, string>
): Record<string, string> => {
  for (const key of Object.keys(inputs)) {
    const field = lane.inputs.find(item => item.id === key)
    if (field === undefined || field.when !== 'after-link') {
      throw new HyperFailure('invalid-request', inputNotAccepted)
    }
  }
  return inputs
}

/**
 * The lane a sign-in will run, as one of the ids the provider launches. A
 * startable lane the provider has no launch for is a Hyper defect: it is
 * refused, never sent down another lane.
 */
export const resolveLaunchLane = <Id extends string>(
  setup: ProviderSetup,
  launchable: readonly Id[],
  options?: SignInRequest
): Id => {
  const lane = resolveSignInLane(setup, options)
  const id = launchable.find(item => item === lane.id)
  if (id === undefined)
    throw new HyperFailure('other', 'That sign-in lane has no launch.')
  return id
}

/**
 * The offer a recipe makes on this host, or as if on `platform`. A setup
 * read calls it at read time; `install()` calls it again when it runs, on the
 * recipe it picks then. A setup's offer is a prediction: the started run's
 * `InstallRun.command` is what runs.
 */
export const installOffer = (
  setup: ProviderSetup,
  input: {
    explicitExecutable: boolean
    /** Decide as if the host were this OS. Absent means this host. */
    platform?: HostOperatingSystem
  }
): InstallOffer => {
  const host = currentHost()
  if (host !== null && !hostIn(setup.install.hosts, host))
    return { offered: false, reason: notOnThisHostReason }
  if (setup.install.notOffered !== undefined)
    return { offered: false, reason: setup.install.notOffered }
  if (input.explicitExecutable)
    return { offered: false, reason: explicitExecutableReason }
  const found = installMethodFor(setup.install.methods, input.platform)
  if (found === null) return { offered: false, reason: noHostMethodReason }
  return {
    offered: true,
    platform: found.platform,
    method: structuredClone(found.method)
  }
}
