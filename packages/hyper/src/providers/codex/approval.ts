import type { JsonObject } from '../../events/json.js'
import type { JsonValue } from '../../events/values.js'

const isObject = (value: unknown): value is JsonObject =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

/** Map a request to public choices and the exact corresponding JSON-RPC results. */
export function approval(method: string, params: Record<string, unknown>) {
  let results: JsonValue[] = []
  let contentSchema: JsonObject | undefined
  if (method === 'item/commandExecution/requestApproval') {
    const decisions = Array.isArray(params['availableDecisions'])
      ? params['availableDecisions']
      : ['accept', 'acceptForSession', 'decline', 'cancel']
    results = decisions.map(decision => ({ decision: decision as JsonValue }))
  } else if (method === 'item/fileChange/requestApproval') {
    results = ['accept', 'acceptForSession', 'decline', 'cancel'].map(
      decision => ({ decision })
    )
  } else if (method === 'item/permissions/requestApproval') {
    const permissions = (params['permissions'] ?? {}) as JsonValue
    results = [
      { permissions, scope: 'turn' },
      { permissions, scope: 'session' },
      { permissions: {}, scope: 'turn' }
    ]
  } else if (method === 'mcpServer/elicitation/request') {
    const schema = params['requestedSchema']
    const form = params['mode'] === 'form' && isObject(schema) ? schema : null
    const fields = form?.['properties']
    if (form !== null && isObject(fields) && Object.keys(fields).length > 0)
      contentSchema = form
    const acceptsWithoutFields =
      params['mode'] === 'url' ||
      (form !== null && Object.keys(fields ?? {}).length === 0)
    results = [
      ...(acceptsWithoutFields ? [{ action: 'accept' }] : []),
      { action: 'decline' },
      { action: 'cancel' }
    ]
  } else if (Array.isArray(params['availableDecisions'])) {
    results = params['availableDecisions'].map(decision => ({
      decision: decision as JsonValue
    }))
  }
  const choices = results.map((result, index) => {
    const obj = result as Record<string, JsonValue>
    const decision = obj['decision'] ?? obj['action']
    const network =
      decision !== null &&
      typeof decision === 'object' &&
      !Array.isArray(decision)
        ? decision['applyNetworkPolicyAmendment']
        : null
    const policy =
      network !== null && typeof network === 'object' && !Array.isArray(network)
        ? network['network_policy_amendment']
        : null
    const deniedNetwork =
      policy !== null &&
      typeof policy === 'object' &&
      !Array.isArray(policy) &&
      policy['action'] === 'deny'
    const effect =
      decision === 'cancel'
        ? 'cancel'
        : decision === 'decline' ||
            deniedNetwork ||
            (method === 'item/permissions/requestApproval' && index === 2)
          ? 'decline'
          : 'approve'
    const known =
      typeof decision === 'string' &&
      ['accept', 'acceptForSession', 'decline', 'cancel'].includes(decision)
    const amendment =
      decision !== null &&
      typeof decision === 'object' &&
      !Array.isArray(decision) &&
      ('acceptWithExecpolicyAmendment' in decision ||
        'applyNetworkPolicyAmendment' in decision)
    const session =
      decision === 'acceptForSession' ||
      (method === 'item/permissions/requestApproval' &&
        obj['scope'] === 'session')
    const unknown =
      decision !== undefined &&
      !known &&
      !amendment &&
      method !== 'mcpServer/elicitation/request'
    const scope = session
      ? 'session'
      : amendment
        ? 'saved'
        : unknown
          ? 'vendor'
          : 'once'
    return {
      id: `decision-${index + 1}`,
      origin: 'request',
      effect,
      scope,
      ...(scope === 'once'
        ? {}
        : {
            remembers: JSON.stringify(
              session && decision === 'acceptForSession'
                ? { decision, command: params['command'], cwd: params['cwd'] }
                : (decision ?? result)
            )
          })
    }
  })
  const replies = Object.fromEntries(
    results.map((result, index) => [`decision-${index + 1}`, result])
  )
  // A new id keeps the decline and cancel ids of an already recorded form.
  if (contentSchema !== undefined)
    return {
      choices: [
        {
          id: 'accept',
          origin: 'request',
          effect: 'approve',
          scope: 'once',
          contentSchema
        },
        ...choices
      ],
      results: { ...replies, accept: { action: 'accept' } }
    }
  return { choices, results: replies }
}
