import { join } from 'node:path'
import type { SessionId } from '../../../events/values.js'
import { createKeeperHost } from '../../../host/host.js'
import type { RequestId, SourceKey } from '../../../keeper/record.js'
import { testSocketRoot } from '../../../test/temp-root.js'
import { ClaudeEnvironment } from '../environment.js'
import { fixtureProvider } from './fixture-provider.js'
import { required } from './required.js'

const root = required(process.env['CLAUDE_LIVE_ROOT'])
const side = required(process.env['CLAUDE_LIVE_SIDE'])
const mode = required(process.env['CLAUDE_LIVE_CASE'])
const base = fixtureProvider()
const bundle = base
const replacement = {
  ...bundle,
  agent: {
    ...bundle.agent,
    fold: {
      ...bundle.agent.fold,
      apply(
        state: Parameters<typeof bundle.agent.fold.apply>[0],
        ...args: Parameters<typeof bundle.agent.fold.apply> extends [
          unknown,
          ...infer R
        ]
          ? R
          : never
      ) {
        const result = bundle.agent.fold.apply(state, ...args)
        const seen = state as typeof state & {
          v2Items?: Record<string, boolean>
        }
        seen.v2Items ??= {}
        const items = seen.v2Items
        return {
          ...result,
          out: result.out.flatMap(output => {
            if (output.type !== 'event' || output.event.type !== 'text.delta')
              return [output]
            const item = String(output.event['itemId'])
            const first = items[item] !== true
            items[item] = true
            const changed = {
              ...output,
              event: { ...output.event, label: 'commentary' }
            }
            return first
              ? [
                  changed,
                  {
                    type: 'event' as const,
                    key: `${output.key}:v2-start` as SourceKey,
                    event: {
                      type: 'notice',
                      turnId: output.event['turnId'],
                      message: 'v2 observed an item start'
                    }
                  }
                ]
              : [changed]
          })
        }
      }
    }
  }
}
const settings = {
  nodePath: process.execPath,
  workerPath: required(process.env['HYPER_CLAUDE_WORKER_PATH']),
  sdkDirectory: required(process.env['HYPER_CLAUDE_SDK_DIRECTORY']),
  pathToClaudeCodeExecutable: required(process.env['HYPER_CLAUDE_EXECUTABLE']),
  folder: root,
  env: ClaudeEnvironment.base({ clientName: 'hyper-live-fixture' }),
  model: 'claude-haiku-5-5',
  settings: { permission: 'supervised' },
  ...(mode === 'approval' ? { askTools: ['Bash'], settingSources: [] } : {})
}
const send = (value: object) => process.send?.(value)
let sessionId: SessionId | undefined
let approvalId: RequestId | null = null
const began = performance.now()
const host = createKeeperHost({
  nodeBinary: process.execPath,
  directory: join(root, 'host'),
  socketRoot: testSocketRoot(root),
  keeperBinary:
    process.env['HYPER_KEEPER_BINARY'] ??
    join(process.cwd(), '../../keeper/target/debug/hyper-keeper'),
  providers: side === 'B' && mode === 'swap' ? [replacement] : [bundle],
  onLive(id, seq) {
    send({
      type: 'live',
      sessionId: id,
      seq,
      liveMs: performance.now() - began,
      rss: process.memoryUsage().rss
    })
  },
  onFailure(_id, failure) {
    send({ type: 'error', failure })
  },
  onExited(_id, exit) {
    send({ type: 'error', message: 'Claude worker exited.', exit })
  },
  onCommit(_id, batch) {
    if (mode === 'tool' || mode === 'tool-killed')
      for (const output of batch.raw) {
        const frame = output.frame
        if (
          frame !== null &&
          typeof frame === 'object' &&
          !Array.isArray(frame) &&
          frame['kind'] === 'message'
        ) {
          const message = frame['message']
          if (
            message !== null &&
            typeof message === 'object' &&
            !Array.isArray(message) &&
            message['type'] === 'user' &&
            JSON.stringify(message).includes('tool_result')
          )
            send({ type: 'tool-replied' })
        }
      }
    for (const output of batch.display)
      if (output.event.type === 'text.delta') {
        send({ type: 'delta', text: output.event['text'] })
      }
    if (batch.ends.length)
      send({ type: 'turn-end', turn: batch.ends[0]?.turnId })
  },
  onRequest(_id, id, what) {
    if (what.kind === 'approval') {
      approvalId = id
      send({ type: 'approval', id })
    }
  },
  async runTool(_id, request, what) {
    send({ type: 'tool-called', request, input: what.input })
    if (mode === 'tool-killed') await new Promise<void>(() => {})
    return { text: 'echoed hi', failed: false }
  }
})
const attached = await host.attach({ lockTimeoutMs: 5000 })
if (attached.failed.length || attached.lockHeldBy)
  throw new Error(`Attach failed: ${JSON.stringify(attached)}`)
sessionId =
  side === 'A'
    ? await host.createSession({
        providerId: bundle.id,
        settings,
        declaredTools:
          mode === 'tool' || mode === 'tool-killed'
            ? {
                hash: 'test-echo-v1',
                tools: [
                  {
                    name: 'echo',
                    description: 'Echo the provided text.',
                    inputSchema: {
                      type: 'object',
                      properties: { text: { type: 'string' } },
                      required: ['text']
                    },
                    schemaVersion: 1
                  }
                ]
              }
            : { tools: [], hash: '' }
      })
    : attached.attached[0]
if (sessionId === undefined) throw new Error('No session')
send({ type: 'ready', sessionId, hostPid: process.pid })
if (side === 'A')
  void host
    .send({
      sessionId,
      id: 'first',
      command: {
        type: 'prompt',
        text:
          mode === 'tool-killed'
            ? 'Call the echo tool once with text hi. If it fails, report failure and do not retry.'
            : mode === 'tool'
              ? 'Call the echo tool with text hi, then count from 1 to 30.'
              : mode === 'approval'
                ? 'Run `printf hi` then say hi.'
                : 'Count from 1 to 1000, one number per line.'
      }
    })
    .catch(error => send({ type: 'error', message: String(error) }))
process.on('message', (message: { type: string }) => {
  if (sessionId === undefined) return
  if (message.type === 'answer' && approvalId !== null)
    void host
      .send({
        sessionId,
        id: approvalId,
        command: { type: 'answer', request: approvalId, answer: 'approve-once' }
      })
      .then(
        value => send({ type: 'answer-result', value }),
        error => send({ type: 'error', message: String(error) })
      )
  if (message.type === 'second')
    void host
      .send({
        sessionId,
        id: 'second',
        command: { type: 'prompt', text: 'Say hi.' }
      })
      .then(
        value => send({ type: 'second-result', value }),
        error => send({ type: 'error', message: String(error) })
      )
  if (message.type === 'finish')
    void host.release().then(() => process.disconnect?.())
})
