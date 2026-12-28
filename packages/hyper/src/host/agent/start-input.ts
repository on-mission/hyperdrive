import type {
  DeclaredToolSet,
  Failure,
  JsonValue,
  SessionId,
  SessionSettings
} from '../../events/values.js'
import { HyperFailure } from '../../failure.js'
import type { LaunchSpec } from '../../keeper/protocol.gen.js'
import type { Incarnation } from '../../keeper/record.js'
import type {
  ForkSupport,
  AnyProvider as Provider,
  StartInput
} from '../../providers/contract.js'
import { type Failed, failure } from '../failed.js'
import type {
  DurableSessionStore,
  SessionDefinition
} from '../session-store.js'

export const definitionFor = (
  provider: Provider,
  sessionId: SessionId,
  incarnation: Incarnation,
  settings: SessionSettings,
  declaredTools: DeclaredToolSet
): SessionDefinition => ({
  sessionId,
  incarnation,
  settings,
  declaredTools,
  providerId: provider.id,
  bodyVersion: provider.agent.turnEnd.bodyVersion
})

export const workingFolder = (settings: SessionSettings): string => {
  const folder = settings['folder']
  if (typeof folder !== 'string' || folder.length === 0)
    throw new HyperFailure(
      'invalid-request',
      'The session needs a working folder.'
    )
  return folder
}

export const launchProvider = async (
  provider: Provider,
  input: StartInput<JsonValue>
): Promise<LaunchSpec> => {
  if (typeof provider.agent?.launchSpec !== 'function')
    throw new HyperFailure(
      'provider-unavailable',
      'The provider cannot launch an agent.',
      { provider: provider.id }
    )
  try {
    return await provider.agent.launchSpec(input)
  } catch (cause) {
    if (cause instanceof HyperFailure) throw cause
    throw new HyperFailure(
      'provider-unavailable',
      cause instanceof Error ? cause.message : String(cause),
      { provider: provider.id, cause }
    )
  }
}

export const forkSupportFor = (provider: Provider): ForkSupport => ({
  ...provider.support.fork,
  runsIn: provider.agent.forkRunsIn ?? 'source'
})

export const startInput = ({
  provider,
  store,
  socketRoot,
  nodeBinary
}: {
  provider: Provider
  store: DurableSessionStore<JsonValue>
  socketRoot: string
  nodeBinary: string
}): StartInput<JsonValue> | Failed => {
  const { agent } = provider
  const definition = store.definition
  const saved = store.state()
  const boundary = saved.settled.at(-1)
  const resumeBase = saved.resumeBase
  const bodyVersion = boundary?.bodyVersion ?? resumeBase?.bodyVersion
  let migrated: JsonValue = null
  if (bodyVersion !== undefined && bodyVersion !== null) {
    const body = agent.turnEnd.migrate({
      fromVersion: bodyVersion,
      body:
        boundary === undefined
          ? (resumeBase?.body ?? null)
          : boundary.replayBody === undefined
            ? boundary.body
            : boundary.replayBody
    })
    if (typeof body === 'object' && body !== null && 'refused' in body)
      return {
        failure: body.refused as Failure,
        options: ['restart-agent']
      }
    migrated = body
  }
  const base = {
    sessionId: definition.sessionId,
    socketRoot,
    nodeBinary,
    incarnation: definition.incarnation,
    settings: definition.settings,
    tools:
      boundary === undefined
        ? (definition.launchTools ?? definition.declaredTools)
        : definition.declaredTools,
    folder: workingFolder(definition.settings)
  }
  const start: StartInput<JsonValue> =
    boundary !== undefined
      ? { ...base, mode: 'continue', body: migrated }
      : saved.forkBase !== undefined
        ? { ...base, mode: 'fork', ...saved.forkBase }
        : resumeBase === undefined
          ? { ...base, mode: 'new' }
          : {
              ...base,
              mode: 'resume',
              resume: resumeBase.resume,
              body: migrated,
              ...(resumeBase.beforeResume === undefined
                ? {}
                : { beforeResume: resumeBase.beforeResume })
            }
  if (start.mode === 'fork' && agent.forkRunsIn !== 'candidate')
    return failure(
      'fork-unsupported',
      'The provider does not support candidate forks.'
    )
  return start
}
