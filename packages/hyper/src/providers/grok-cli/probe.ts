import { tryit } from 'radash'
import { z } from 'zod'
import type { JsonValue } from '../../events/json.js'
import { jsonValueSchema, parseJsonText } from '../../events/json.js'
import { HyperFailure, unreachable } from '../../failure.js'
import type { RunningProcess } from '../../platform/index.js'
import { startAttached, stopProcess } from '../../platform/index.js'

import { drainAfterExit } from '../process-output.js'
import { GrokFailure } from './failure.js'

const rpcErrorBodySchema = z
  .object({
    code: z.number(),
    message: z.string().nullish()
  })
  .catchall(jsonValueSchema)

const rpcResultSchema = z.object({
  id: z.number(),
  result: jsonValueSchema,
  error: z.never().optional()
})

const rpcErrorSchema = z.object({
  id: z.number(),
  error: rpcErrorBodySchema,
  result: z.never().optional()
})

const rpcReplySchema = z.union([rpcResultSchema, rpcErrorSchema])

const notificationSchema = z.object({
  method: z.string().min(1)
})

const numericIdSchema = z.object({
  id: z.number()
})

type RpcWire = z.infer<typeof rpcReplySchema>

export type RpcReply =
  | { kind: 'result'; result: JsonValue }
  | { kind: 'error'; error: z.infer<typeof rpcErrorBodySchema> }

export type ProbeReply = {
  initialize: RpcReply
  /** The answer to the request made after `initialize`. */
  billing: RpcReply | null
}

const toReply = (wire: RpcWire): RpcReply => {
  if (wire.error !== undefined) {
    return {
      kind: 'error',
      error: wire.error
    }
  }
  if (wire.result !== undefined) {
    return { kind: 'result', result: wire.result }
  }
  return unreachable(wire)
}

const grokFailure = GrokFailure.thrown

const takeLines = (
  buffered: string,
  chunk: string
): { lines: string[]; rest: string } => {
  const combined = `${buffered}${chunk}`
  const parts = combined.split('\n')
  const rest = parts.at(-1) ?? ''
  const lines = parts.slice(0, -1).map(line => line.replace(/\r$/, ''))
  return { lines, rest }
}

export const probeGrok = async (input: {
  executable: string
  env: Readonly<Record<string, string>>
  signal: AbortSignal
  onProcess: (running: RunningProcess | null) => void
  /** The request made after `initialize`. Default: the account's billing read. */
  ask?: { method: string; params: Record<string, JsonValue> }
}): Promise<ProbeReply> => {
  input.signal.throwIfAborted()
  const running = await startAttached({
    argv: [input.executable, 'agent', '--no-leader', 'stdio'],
    env: input.env
  })
  input.onProcess(running)
  const gate: { error: HyperFailure | null } = { error: null }
  const buffer = { text: '' }
  const control: { fail: (error: HyperFailure) => void } = {
    fail: () => undefined
  }
  running.stdin.on('error', () => undefined)
  running.stderr.on('error', () => undefined)
  const stderr = { text: '' }
  running.stderr.setEncoding('utf8')
  running.stderr.on('data', (chunk: Buffer | string) => {
    const piece = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
    stderr.text += piece
  })
  running.stdout.on('error', () => undefined)
  const exchange = new Promise<ProbeReply>((resolve, reject) => {
    const settled = { done: false }
    const fail = (error: HyperFailure): void => {
      if (settled.done) return
      settled.done = true
      reject(error)
    }
    const succeed = (value: ProbeReply): void => {
      if (settled.done) return
      settled.done = true
      resolve(value)
    }
    control.fail = fail
    const waiters = new Map<number, (message: RpcReply) => void>()
    const send = (body: {
      id: number
      method: string
      params: Record<string, JsonValue>
    }): void => {
      try {
        running.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...body })}\n`)
      } catch (error) {
        fail(
          grokFailure(
            'provider-unavailable',
            'Grok stopped before it reported its account.',
            error
          )
        )
      }
    }
    const waitFor = (id: number): Promise<RpcReply> =>
      new Promise(resolveMessage => {
        waiters.set(id, resolveMessage)
      })
    const handleLine = (line: string): void => {
      if (line.trim().length === 0) return
      const [parseError, parsedText] = tryit(() => parseJsonText(line))()
      if (parseError !== undefined || parsedText === undefined) {
        fail(
          grokFailure(
            'provider-unavailable',
            'Grok sent a response that could not be read.',
            line
          )
        )
        return
      }
      const parsedJson = jsonValueSchema.safeParse(parsedText)
      if (!parsedJson.success) {
        fail(
          grokFailure(
            'provider-unavailable',
            'Grok sent a response that could not be read.'
          )
        )
        return
      }
      if (notificationSchema.safeParse(parsedJson.data).success) return
      const reply = rpcReplySchema.safeParse(parsedJson.data)
      if (!reply.success) {
        if (!numericIdSchema.safeParse(parsedJson.data).success) return
        fail(
          grokFailure(
            'provider-unavailable',
            'Grok sent a response that could not be read.',
            parsedJson.data
          )
        )
        return
      }
      const waiter = waiters.get(reply.data.id)
      if (waiter !== undefined) waiter(toReply(reply.data))
    }
    running.stdout.on('data', (chunk: Buffer | string) => {
      try {
        const piece = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
        const taken = takeLines(buffer.text, piece)
        buffer.text = taken.rest
        for (const line of taken.lines) handleLine(line)
      } catch (cause) {
        fail(
          grokFailure(
            'provider-unavailable',
            cause instanceof RangeError
              ? `Grok probe response exceeded runtime capacity: ${cause.message}`
              : 'Grok sent a response that could not be read.',
            cause
          )
        )
      }
    })
    running.stdout.on('end', () => {
      if (buffer.text.trim().length > 0) handleLine(buffer.text)
    })
    void (async () => {
      const initializedWait = waitFor(1)
      send({
        id: 1,
        method: 'initialize',
        params: { protocolVersion: 1, clientCapabilities: {} }
      })
      const initialized = await initializedWait
      if (initialized.kind === 'error') {
        succeed({ initialize: initialized, billing: null })
        return
      }
      const billingWait = waitFor(2)
      send({ id: 2, ...(input.ask ?? { method: '_x.ai/billing', params: {} }) })
      const billing = await billingWait
      succeed({ initialize: initialized, billing })
    })().catch(error => {
      fail(
        error instanceof HyperFailure
          ? error
          : grokFailure(
              'provider-unavailable',
              'Grok stopped before it reported its account.',
              error
            )
      )
    })
  })
  const stopped: { error: HyperFailure | null } = { error: null }
  const held: { value: ProbeReply | null } = { value: null }
  const replied = exchange.then(
    value => ({ kind: 'value' as const, value }),
    error => ({ kind: 'error' as const, error })
  )
  const exited = drainAfterExit(running).then(exit => ({
    kind: 'exit' as const,
    exit
  }))
  const cancel = Promise.withResolvers<{ kind: 'cancelled' }>()
  const onAbort = () => cancel.resolve({ kind: 'cancelled' })
  if (input.signal.aborted) onAbort()
  else input.signal.addEventListener('abort', onAbort, { once: true })
  try {
    const outcome = await Promise.race([replied, exited, cancel.promise])
    if (outcome.kind === 'cancelled')
      throw grokFailure('cancelled', 'The command was cancelled.')
    if (outcome.kind === 'exit') {
      throw grokFailure(
        'provider-unavailable',
        `Grok stopped before it reported its account. (code ${outcome.exit.status}, signal ${outcome.exit.signal})\n${stderr.text}`,
        {
          status: outcome.exit.status,
          signal: outcome.exit.signal,
          stderr: stderr.text
        }
      )
    }
    if (outcome.kind === 'error') {
      throw outcome.error instanceof HyperFailure
        ? outcome.error
        : grokFailure(
            'provider-unavailable',
            'Grok stopped before it reported its account.',
            outcome.error
          )
    }
    held.value = outcome.value
  } catch (error) {
    const failure =
      error instanceof HyperFailure
        ? error
        : grokFailure(
            'provider-unavailable',
            'Grok stopped before it reported its account.',
            error
          )
    gate.error = failure
    throw failure
  } finally {
    input.signal.removeEventListener('abort', onAbort)
    control.fail(
      grokFailure(
        'provider-unavailable',
        'Grok stopped before it reported its account.'
      )
    )
    const [stopError] = await tryit(() =>
      stopProcess({ pid: running.pid, start: null, exited: running.exited })
    )()
    input.onProcess(null)
    if (stopError !== undefined && gate.error === null) {
      stopped.error =
        stopError instanceof HyperFailure
          ? stopError
          : grokFailure(
              'provider-unavailable',
              'Grok stopped before it reported its account.',
              stopError
            )
    }
  }
  if (stopped.error !== null) throw stopped.error
  const value = held.value
  if (value === null) {
    throw grokFailure(
      'provider-unavailable',
      'Grok stopped before it reported its account.'
    )
  }
  return value
}
