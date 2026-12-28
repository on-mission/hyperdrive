import { randomUUID } from 'node:crypto'
import { appendFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { SessionId } from '../../../events/values.js'
import { createKeeperHost } from '../../../host/host.js'
import type { RequestId, SourceKey } from '../../../keeper/record.js'
import {
  testAgentEnvironment,
  testSocketRoot
} from '../../../test/temp-root.js'
import { fixtureProvider } from './fixture-provider.js'
import { liveApproval } from './live-choice.js'
import { codexTestExecutable } from './test-executable.js'

const root = process.env['CODEX_LIVE_ROOT']!
const side = process.env['CODEX_LIVE_SIDE']!
const mode = process.env['CODEX_LIVE_CASE']!
const base = fixtureProvider()
const v1 =
  mode === 'question-offline' ||
  mode === 'helper-offline' ||
  mode === 'async-offline'
    ? {
        ...base,
        agent: {
          ...base.agent,
          launchSpec: () => ({
            command: process.execPath,
            args: [
              fileURLToPath(
                new URL(
                  mode === 'question-offline'
                    ? './question-agent.cjs'
                    : mode === 'async-offline'
                      ? './async-agent.cjs'
                      : mode === 'helper-offline'
                        ? './helper-agent.cjs'
                        : './synthetic-agent.cjs',
                  import.meta.url
                )
              ),
              fileURLToPath(
                new URL(
                  mode === 'helper-offline'
                    ? './fixtures/helper-0.177.4.json'
                    : './fixtures/01-new-thread.jsonl',
                  import.meta.url
                )
              )
            ],
            cwd: root,
            env: { ...testAgentEnvironment(), PATH: '/usr/bin:/bin' },
            channels: [{ type: 'stdio' as const, id: 'stdio' }]
          })
        }
      }
    : base
const v2 = {
  ...v1,
  agent: {
    ...v1.agent,
    fold: {
      ...v1.agent.fold,
      apply(...args: Parameters<typeof v1.agent.fold.apply>) {
        const result = v1.agent.fold.apply(...args)
        return {
          ...result,
          out: result.out.flatMap(output => {
            if (
              mode === 'structural-live' &&
              output.type === 'raw' &&
              output.frame !== null &&
              typeof output.frame === 'object' &&
              !Array.isArray(output.frame)
            ) {
              const frame = output.frame as {
                method?: string
                params?: { item?: { type?: string }; turnId?: string }
              }
              if (
                frame.method === 'item/started' &&
                frame.params?.item?.type === 'agentMessage'
              )
                return [
                  output,
                  {
                    type: 'event' as const,
                    key: `${output.key}:v2-start` as SourceKey,
                    event: {
                      type: 'notice',
                      turnId: frame.params.turnId,
                      message: 'v2 observed an agent message start'
                    }
                  }
                ]
            }
            return [
              output.type === 'event' && output.event.type === 'text.delta'
                ? { ...output, event: { ...output.event, label: 'commentary' } }
                : output
            ]
          })
        }
      }
    }
  }
}
const env = Object.fromEntries(
  ['HOME', 'PATH', 'TMPDIR', 'CODEX_HOME'].flatMap(key =>
    process.env[key] === undefined ? [] : [[key, process.env[key]!]]
  )
)
const settings = {
  executablePath: mode.endsWith('-offline')
    ? process.execPath
    : codexTestExecutable(),
  folder: root,
  env,
  model: 'gpt-6.1-terra',
  settings: { permission: 'supervised' },
  appendSystemPrompt:
    'Only perform the tiny request. Do not read files or use unrelated tools.'
}
const send = (value: object) => process.send?.(value)
const began = performance.now()
let sessionId: SessionId | undefined
let prompted = false
let approvalId: RequestId | null = null
let questionReply:
  | ((text: string) => {
      answers: Record<string, { text: string }>
      text: string
    })
  | undefined
let liveApprovalChoice: string | null = null
const host = createKeeperHost({
  nodeBinary: process.execPath,
  directory: join(root, 'host'),
  socketRoot: testSocketRoot(root),
  keeperBinary:
    process.env['HYPER_KEEPER_TEST_BINARY'] ??
    join(process.cwd(), '../../keeper/target/debug/hyper-keeper'),
  providers: side === 'B' ? [v2] : [v1],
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
    send({ type: 'error', message: JSON.stringify(failure) })
  },
  onCommit(id, batch) {
    if (batch.resume && !prompted && side === 'A') {
      prompted = true
      void host
        .send({
          sessionId: id,
          id: 'first',
          command: {
            type: 'prompt',
            text:
              mode === 'tool' || mode === 'tool-inflight'
                ? 'Call fixture_ping once with an empty object, then reply with its result.'
                : mode === 'approval'
                  ? `Run exactly echo hi-${randomUUID()} and then say hi.`
                  : 'Count from 1 to 200, one number per line.'
          }
        })
        .catch(error => send({ type: 'error', message: String(error) }))
    }
    for (const output of batch.display) {
      if (mode === 'async-offline' && output.event.type === 'question.answered')
        send({
          type: 'async-answer',
          questionId: output.event['questionId'],
          text: output.event['text']
        })
      if (mode === 'helper-offline' && output.event.type === 'turn.completed')
        send({ type: 'observed-turn-completed', turn: output.event['turnId'] })
      if (
        output.event.type === 'tool.completed' &&
        (mode === 'tool' || mode === 'tool-inflight')
      )
        send({ type: 'host-tool-completed' })
      if (
        output.event.type === 'tool.started' &&
        output.event['kind'] === 'command'
      )
        send({ type: 'tool-started' })

      if (output.event.type === 'text.delta')
        send({
          type: 'delta',
          text: output.event['text'],
          label: output.event['label']
        })
    }
    if (batch.ends.length > 0)
      send({ type: 'turn-end', turn: batch.ends[0]?.turnId })
  },
  async runTool(_id, _request, what) {
    if (what.tool !== 'fixture_ping') throw new Error('Unexpected tool')
    await appendFile(join(root, 'tool-calls'), 'called\n')
    send({ type: 'host-tool-called', origin: what.origin })
    if (mode === 'tool-inflight')
      await new Promise(resolve => setTimeout(resolve, 60_000))
    return { text: 'pong', failed: false }
  },
  onRequest(_id, id, what) {
    const asked =
      what.kind === 'question'
        ? ((what.question as { questions?: { id: string; text: string }[] })
            .questions ?? [])
        : []
    // Every question of the ask answered with the same text.
    const reply = (text: string) => ({
      answers: Object.fromEntries(asked.map(item => [item.id, { text }])),
      text
    })
    if (what.kind === 'question') questionReply = reply
    if (
      mode === 'helper-offline' &&
      (what.kind === 'question' || what.kind === 'approval')
    ) {
      send({ type: 'helper-request', kind: what.kind, origin: what.origin })
      void host
        .send({
          sessionId: _id,
          id,
          command:
            what.kind === 'question'
              ? { type: 'reply', request: id, reply: reply('yes') }
              : { type: 'answer', request: id, answer: 'decision-1' }
        })
        .catch(error => send({ type: 'error', message: String(error) }))
    }
    if (
      (mode === 'question-offline' || mode === 'async-offline') &&
      what.kind === 'question'
    ) {
      approvalId = id
      send({
        type: 'question',
        id,
        text: asked.map(item => item.text).join('\n')
      })
    }
    if (what.kind === 'approval') {
      approvalId = id
      liveApprovalChoice = liveApproval(what.subject)?.id ?? null
      send({ type: 'approval', id, plainChoice: liveApprovalChoice })
    }
  }
})
const attached = await host.attach({ lockTimeoutMs: 5000 })
if (attached.failed.length > 0 || attached.lockHeldBy)
  throw new Error(`Host attach failed: ${JSON.stringify(attached)}`)
sessionId =
  side === 'A'
    ? await host.createSession({
        providerId: v1.id,
        settings,
        declaredTools:
          mode === 'tool' ||
          mode === 'tool-inflight' ||
          mode === 'helper-offline'
            ? {
                tools: [
                  {
                    name: 'fixture_ping',
                    schemaVersion: 1,
                    description: 'Returns pong.',
                    inputSchema: {
                      type: 'object',
                      properties: {},
                      additionalProperties: false
                    }
                  }
                ],
                hash: 'fixture-ping'
              }
            : { tools: [], hash: '' }
      })
    : attached.attached[0]
if (sessionId === undefined) throw new Error('Session missing')
send({ type: 'ready', side, hostPid: process.pid, sessionId })
process.on('message', (message: { type: string }) => {
  if (sessionId === undefined) return
  if (
    message.type === 'answer' &&
    approvalId !== null &&
    (liveApprovalChoice !== null ||
      mode === 'question-offline' ||
      mode === 'async-offline')
  )
    void host
      .send({
        sessionId,
        id: approvalId,
        command:
          mode === 'question-offline'
            ? {
                type: 'reply',
                request: approvalId,
                reply: {
                  answers: { q1: { text: 'one' }, q2: { text: 'two' } },
                  text: 'First?\none\n\nSecond?\ntwo'
                }
              }
            : mode === 'async-offline'
              ? {
                  type: 'reply',
                  request: approvalId,
                  reply: questionReply?.('Yes') ?? {
                    answers: { '1': { text: 'Yes' } },
                    text: 'Yes'
                  }
                }
              : {
                  type: 'answer',
                  request: approvalId,
                  answer: liveApprovalChoice!
                }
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
    void (
      mode === 'question-offline' ||
      mode === 'helper-offline' ||
      mode === 'async-offline'
        ? host.stopAgent({ sessionId }).then(() => undefined)
        : Promise.resolve()
    )
      .then(() => host.release())
      .then(() => process.disconnect?.())
})
