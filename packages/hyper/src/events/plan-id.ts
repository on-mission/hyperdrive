import { listify } from 'radash'

/**
 * The prefix of each minted plan id. The prefix carries the plan's role;
 * `acp` is spelled `plan` on the wire.
 */
const prefix = {
  steps: 'hyper:steps:',
  todos: 'hyper:todos:',
  prose: 'hyper:prose:',
  acp: 'hyper:plan:'
} as const

type Prefix = typeof prefix

/** A minted plan's kind: its prefix, and the `role` a plan event carries. */
export type PlanKind = keyof Prefix

/**
 * Codex `turn/plan/updated`, one per thread: the root's is
 * `hyper:steps:${sessionId}`, a sub-agent's is
 * `hyper:steps:${helperId}:${sessionId}`.
 */
export type StepsPlanId = `${Prefix['steps']}${string}`

/** A checklist (`TodoWrite`, Grok todos), one per helper per session. */
export type TodosPlanId = `${Prefix['todos']}${string}:${string}`

/**
 * A prose plan (`ExitPlanMode`, Grok plan text, Codex plan item), one role
 * per helper per session: `hyper:prose:${helperId ?? 'root'}:${sessionId}`,
 * plus `#${vendor}` when it wraps a Codex plan `item.id`.
 */
export type ProsePlanId = `${Prefix['prose']}${string}:${string}`

/**
 * An ACP plan, one role per thread: the root's is
 * `hyper:plan:${sessionId}`, a helper's is
 * `hyper:plan:${helperId}:${sessionId}`, plus `#${vendor}` when it wraps
 * an ACP `planId`.
 */
export type AcpPlanId = `${Prefix['acp']}${string}`

/** A plan id Hyper mints. The prefix carries the plan's role. */
export type MintedPlanId = StepsPlanId | TodosPlanId | ProsePlanId | AcpPlanId

/**
 * The key the plan projection groups plans by. A new plan supersedes the
 * previous plan with the same role in the session.
 */
export type PlanRole = `${PlanKind}:${string}` | `id:${string}`

/**
 * A plan id read back. `scope` is the role scope after the prefix, without
 * any vendor part, so two helpers never share a role, and a helper never
 * shares the root's: a session id has no `:`, so a root scope has none
 * and a helper scope does. An id Hyper did not mint is `foreign`.
 */
export type ParsedPlanId =
  | { kind: PlanKind; scope: string }
  | { kind: 'foreign'; id: string }

const prefixes = listify(prefix, (kind, text) => ({ kind, text }))

/** Every plan kind, from the prefixes: the values a plan's `role` takes. */
export const planKinds: readonly PlanKind[] = prefixes.map(each => each.kind)

/**
 * The vendor part follows the role scope after `#`. Every scope ends with
 * a session id, which has neither `#` nor `:` (`identifierSchema`), and
 * the escaped vendor id has neither, so the last `#` starts a vendor part
 * exactly when no `:` follows it, whatever a helper id contains.
 */
const vendorSeparator = '#'

const escapeVendor = (vendorId: string): string =>
  vendorId
    .replaceAll('%', '%25')
    .replaceAll(':', '%3A')
    .replaceAll(vendorSeparator, '%23')

const withVendor = (base: string, vendorId: string | undefined): string =>
  vendorId === undefined
    ? base
    : `${base}${vendorSeparator}${escapeVendor(vendorId)}`

const stripVendor = (rest: string): string => {
  const at = rest.lastIndexOf(vendorSeparator)
  if (at === -1 || rest.includes(':', at)) return rest
  return rest.slice(0, at)
}

/**
 * The plan id: the one place that mints plan ids and reads their role.
 * Every mapper mints through it, so two lanes never disagree about a role.
 * A vendor plan id is wrapped, not copied: `vendorId` makes the id
 * distinct per vendor plan while the role stays the thread's, so a new
 * vendor plan supersedes the previous one of that role.
 */
export const PlanId = {
  roleOf: (planId: string): PlanKind | undefined => {
    const parsed = PlanId.parse(planId)
    return parsed.kind === 'foreign' ? undefined : parsed.kind
  },
  steps: (sessionId: string, helperId: string | null): StepsPlanId =>
    helperId === null
      ? `${prefix.steps}${sessionId}`
      : `${prefix.steps}${helperId}:${sessionId}`,
  todos: (sessionId: string, helperId: string | null): TodosPlanId =>
    `${prefix.todos}${helperId ?? 'root'}:${sessionId}`,
  prose: (
    sessionId: string,
    helperId: string | null,
    vendorId?: string
  ): ProsePlanId =>
    `${prefix.prose}${helperId ?? 'root'}:${withVendor(sessionId, vendorId)}`,
  acp: (
    sessionId: string,
    helperId: string | null,
    vendorId?: string
  ): AcpPlanId =>
    helperId === null
      ? `${prefix.acp}${withVendor(sessionId, vendorId)}`
      : `${prefix.acp}${helperId}:${withVendor(sessionId, vendorId)}`,

  parse: (raw: string): ParsedPlanId => {
    const match = prefixes.find(({ text }) => raw.startsWith(text))
    if (match === undefined) return { kind: 'foreign', id: raw }
    return {
      kind: match.kind,
      scope: stripVendor(raw.slice(match.text.length))
    }
  },

  /**
   * The role of a plan id: a minted id's prefix plus its scope, ignoring
   * any vendor part. Any other id stands alone.
   */
  role: (planId: string): PlanRole => {
    const parsed = PlanId.parse(planId)
    return parsed.kind === 'foreign'
      ? `id:${parsed.id}`
      : `${parsed.kind}:${parsed.scope}`
  }
}
