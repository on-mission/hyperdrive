import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { z } from 'zod'
import type { ImageInput } from '../events/outgoing-text.js'
import type { DeclaredToolSet, JsonValue } from '../events/values.js'
import { HyperFailure } from '../failure.js'
import type { KeeperHostOptions } from '../host/host.js'
import { imageMediaType } from '../providers/image.js'
import type { Diagnostic } from './public.js'

/** One tool an app gives the models. `name` and `description` reach the model as given. */
export type HostTool = {
  /** App-facing identifier; defaults to name. */
  id?: string
  name: string
  description: string
  input: z.ZodObject
  /**
   * Who decides whether a call runs. `'harness'` (the default): the tool
   * follows the harness's own permissions, like any of its tools. `'allow'`:
   * the harness runs it without asking, at every permission level, through
   * the harness's own allow configuration. Hyper never answers an approval
   * itself, and a person's own rules in the harness still apply as the
   * harness ranks them. `docs/providers.md` says where a harness can't
   * honour a value.
   */
  permission?: 'allow' | 'harness'
}

/** Who made a call: the agent, the vendor's own helper, or not said by the vendor. */
export type HostToolCaller =
  | { kind: 'agent' }
  | { kind: 'helper'; helperId: string }
  | { kind: 'unknown' }

/** One call to an app's tool. */
export type HostToolCall = {
  sessionId: string
  turnId: string | null
  callId: string
  caller: HostToolCaller
  /** The app-facing tool ID, or its name when no ID was declared. */
  tool: string
  input: Record<string, unknown>
  signal: AbortSignal
}

/**
 * What a host tool returns. `images` reach the harness after the text, as
 * images, in order: each a `path` (read when the tool returns) or base64
 * `data`, as `send()` takes them.
 */
export type HostToolResult =
  | { text: string; images?: readonly ImageInput[]; error?: never }
  | { error: string; text?: never; images?: never }

/** The call a handler gets: a union over the tools, so `tool` narrows `input`. */
export type HostToolCallOf<Tools extends readonly HostTool[]> = {
  [Index in keyof Tools]: Omit<HostToolCall, 'tool' | 'input'> & {
    tool: Tools[Index] extends { id: infer Id extends string }
      ? Id
      : 'id' extends keyof Tools[Index]
        ? string
        : Tools[Index]['name']
    input: z.output<Tools[Index]['input']>
  }
}[number]

export const hostToolCutoffSchema = z.enum([
  'timeout',
  'stop',
  'turn-ended',
  'shutdown'
])

/** Why a running call was answered before its handler settled. */
export type HostToolCutoff = z.infer<typeof hostToolCutoffSchema>

/**
 * The model-facing messages Hyper sends on tool failures and cutoffs:
 * `thrown` when a handler throws, and for each cutoff one message for a
 * call whose handler ran and one for a call that was never run.
 */
export type ResolvedHostToolMessages = {
  readonly thrown: string
  readonly cutoff: Readonly<
    Record<HostToolCutoff, { readonly ran: string; readonly unrun: string }>
  >
}

/** Optional overrides for any of `ResolvedHostToolMessages`. */
export type HostToolMessages = {
  thrown?: string
  cutoff?: {
    [K in HostToolCutoff]?: Partial<ResolvedHostToolMessages['cutoff'][K]>
  }
}

/** Frozen at every level: changing it would change every later manager. */
export const defaultHostToolMessages: ResolvedHostToolMessages = Object.freeze({
  thrown: 'The tool failed. It may still have taken effect.',
  cutoff: Object.freeze({
    timeout: Object.freeze({
      ran: 'The tool did not finish in time. It may still have taken effect.',
      unrun: 'The tool could not start in time. It was not run.'
    }),
    stop: Object.freeze({
      ran: 'The tool was stopped before it finished. It may still have taken effect.',
      unrun: 'The turn was stopped. The tool was not run.'
    }),
    'turn-ended': Object.freeze({
      ran: 'The turn ended before the tool finished. It may still have taken effect.',
      unrun: 'That turn is not running. The tool was not run.'
    }),
    shutdown: Object.freeze({
      ran: 'The tool was stopped before it finished. It may still have taken effect.',
      unrun: 'Shutting down. The tool was not run.'
    })
  })
})

/**
 * An app's tools and the one function that answers them. Tools declared
 * apart from this object need `as const`, or `tool` is a plain string and
 * no longer narrows `input`.
 */
export type HostTools<Tools extends readonly HostTool[]> = {
  name: string
  tools: Tools
  call: (call: HostToolCallOf<Tools>) => Promise<HostToolResult>
  /** What a vendor's own helper gets: the tools, or this text. */
  helpers: 'allow' | { refuse: string }
  timeoutMs?: number
  /** Overrides the host deadline for tool IDs. */
  toolTimeoutsMs?: Readonly<Record<string, number>> | undefined
  /** `undefined` is the same as leaving it out: every default applies. */
  messages?: HostToolMessages | undefined
}

/**
 * Any app's tools, inside Hyper. `call` is a method here and a property
 * above: a method's parameter is bivariant, so every `HostTools` fits this
 * type, while an app's own handler is still checked strictly.
 */
export type AnyHostTools = Omit<HostTools<readonly HostTool[]>, 'call'> & {
  call(call: HostToolCall): Promise<HostToolResult>
}

export const selectTools = (
  all: DeclaredToolSet,
  names?: readonly string[]
): DeclaredToolSet => {
  const ids = names ?? all.tools.map(tool => tool.id ?? tool.name)
  if (new Set(ids).size !== ids.length)
    throw new HyperFailure(
      'invalid-request',
      'A host tool was asked for twice.'
    )
  const tools = ids.map(id => {
    const tool = all.tools.find(tool => (tool.id ?? tool.name) === id)
    if (tool === undefined)
      throw new HyperFailure(
        'invalid-request',
        `There is no host tool with id ${id}.`
      )
    return tool
  })
  if (new Set(tools.map(tool => tool.name)).size !== tools.length)
    throw new HyperFailure(
      'invalid-request',
      'Two selected host tools have the same name.'
    )
  return {
    ...(all.name === undefined ? {} : { name: all.name }),
    tools,
    hash: createHash('sha256')
      .update(JSON.stringify({ name: all.name, tools }))
      .digest('hex')
  }
}

export const configureTools = (
  options: AnyHostTools,
  report?: (diagnostic: Diagnostic) => void,
  isStopping: (sessionId: string) => boolean = () => false
) => {
  const byId = new Map(options.tools.map(tool => [tool.id ?? tool.name, tool]))
  if (byId.size !== options.tools.length)
    throw new HyperFailure(
      'invalid-request',
      'Two host tools have the same id.'
    )
  const tools = options.tools.map(tool => ({
    ...(tool.id === undefined ? {} : { id: tool.id }),
    name: tool.name,
    description: tool.description,
    schemaVersion: 1,
    inputSchema: z.toJSONSchema(tool.input.strict(), {
      io: 'input'
    }) as JsonValue,
    // Only 'allow' is carried: the default needs nothing, so a tool that
    // leaves it out, or says 'harness', keeps the same declaration and hash.
    ...(tool.permission === 'allow' ? { permission: 'allow' as const } : {})
  }))
  const declarations: DeclaredToolSet = {
    name: options.name,
    tools,
    hash: createHash('sha256')
      .update(JSON.stringify({ name: options.name, tools }))
      .digest('hex')
  }
  const run: NonNullable<KeeperHostOptions['runTool']> = async (
    sessionId,
    _request,
    what,
    stopped
  ) => {
    const failed = (text: string) => ({ text, failed: true })
    const tool = byId.get(what.toolId ?? what.tool)
    if (tool === undefined || tool.name !== what.tool)
      return failed('The app does not provide this host tool.')
    const turnId = what.origin.owningTurnId ?? what.origin.turnId
    if (what.origin.helperId !== null && options.helpers !== 'allow')
      return failed(options.helpers.refuse)
    const input = tool.input.strict().safeParse(what.input)
    if (!input.success) return failed(input.error.message)
    if (stopped.aborted)
      return failed(defaultHostToolMessages.cutoff.stop.unrun)
    const caller =
      what.origin.helperId !== null
        ? { kind: 'helper' as const, helperId: what.origin.helperId }
        : what.origin.caller === null
          ? { kind: 'unknown' as const }
          : { kind: 'agent' as const }
    let waitingSince: number | undefined
    let active = true
    const emit = (message: string) => {
      try {
        report?.({ sessionId, message })
      } catch {
        // Reporting is an observer.
      }
    }
    const onStop = () => {
      if (!active || !isStopping(sessionId)) return
      waitingSince = performance.now()
      emit(
        `Stop is waiting for host tool ${what.tool} to finish (callId=${what.callId})`
      )
    }
    const invoke = async (signal: AbortSignal) => {
      stopped.addEventListener('abort', onStop, { once: true })
      try {
        const result = await options.call({
          sessionId,
          turnId,
          callId: what.callId,
          caller,
          tool: tool.id ?? tool.name,
          input: input.data,
          signal
        })
        if ('error' in result && result.error !== undefined)
          return failed(result.error)
        const images = await Promise.all(
          (result.images ?? []).map(async image => ({
            data:
              'data' in image
                ? image.data
                : (await readFile(image.path)).toString('base64'),
            mediaType: imageMediaType(image)
          }))
        )
        return {
          text: result.text,
          failed: false,
          ...(images.length === 0 ? {} : { images })
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : error
        return failed(
          (typeof message === 'string' && message !== ''
            ? message
            : undefined) ??
            options.messages?.thrown ??
            defaultHostToolMessages.thrown
        )
      } finally {
        stopped.removeEventListener('abort', onStop)
        if (waitingSince !== undefined)
          emit(
            `Host tool ${what.tool} settled after Stop (callId=${what.callId}, elapsedMs=${Math.round(performance.now() - waitingSince)})`
          )
      }
    }
    const deadline =
      options.toolTimeoutsMs?.[tool.id ?? tool.name] ?? options.timeoutMs
    if (deadline === undefined) return invoke(stopped)

    const controller = new AbortController()
    const expired = Promise.withResolvers<ReturnType<typeof failed>>()
    const expiry = setTimeout(() => {
      const message =
        options.messages?.cutoff?.timeout?.ran ??
        defaultHostToolMessages.cutoff.timeout.ran
      expired.resolve(failed(message))
      controller.abort('timeout')
    }, deadline)
    try {
      return await Promise.race([
        invoke(AbortSignal.any([controller.signal, stopped])),
        expired.promise
      ])
    } finally {
      active = false
      stopped.removeEventListener('abort', onStop)
      clearTimeout(expiry)
    }
  }
  return { declarations, run }
}
