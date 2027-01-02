import type { ProviderSetup } from '../providers/contract.js'
import type { ProviderAccount, ProviderModels } from '../providers/index.js'
import type { ResolvedProviderSetup } from '../providers/setup.js'
import { noCapabilities } from './capabilities.js'

export { noCapabilities }

import type { MessageAnchor, RequestId } from '../keeper/record.js'
import { requestId, sourceKey } from '../keeper/record.js'
import type {
  AnyProvider,
  FoldOutput,
  Provider
} from '../providers/contract.js'
import { stdio, stdioChannel } from './fake-keeper.js'
import { testAgentEnvironment } from './temp-root.js'

type Frame =
  | { type: 'send'; id: string; request?: RequestId }
  | { type: 'request'; id: string | number; turn: string; timeout?: number }
  | { type: 'abandon'; request: RequestId }
  | { type: 'start'; turn: string; commandId?: string }
  | { type: 'end'; turn: string; settled?: true }
  | {
      type: 'disposition'
      request: RequestId
      status: import('../providers/contract.js').ReplyDisposition
      failure?: import('../events/values.js').Failure
    }
  | {
      type: 'event' | 'final'
      item: string
      text: string
      event?: import('../events/values.js').SessionEventInput
    }
  | { type: 'raw'; text: string }
  | {
      type: 'approval'
      id: number
      subject: import('../events/values.js').JsonValue
    }
  | { type: 'command-note'; note: Frame }
  | { type: 'steer-result'; id: string; outcome?: 'accepted' | 'missed' }
  | { type: 'steer-delivered'; id: string }
  | { type: 'steer-unknown'; id: string }
  | { type: 'fork-result'; id: string; handle: string; ephemeral?: boolean }
  | { type: 'vendor-session'; handle: string }
  | {
      type: 'resume-status'
      status: 'confirmed' | 'missing' | 'pending-first-turn'
      promptNotStarted?: string
      failure?: import('../events/values.js').Failure
    }
  | { type: 'problem' }

type State = {
  remainder: number[]
  anchor: MessageAnchor | null
  open: Map<RequestId, string>
}

export const line = (frame: Frame): string => `${JSON.stringify(frame)}\n`

export const fakeProvider = (): Provider<State, null> => ({
  id: 'fake',
  displayName: 'Fake harness',
  company: 'Test',
  account: {
    methods: {},
    read: async () => ({
      kind: 'installed',
      signIn: {
        kind: 'signed-in',
        method: null,
        account: { plan: null, email: null }
      }
    }),
    checkForUpdate: async () => ({ kind: 'not-reported' }),
    signIn: null,
    limits: null
  },
  support: noCapabilities,
  agent: {
    launchSpec: ({ folder }) => ({
      command: 'fake',
      args: [],
      env: testAgentEnvironment(),
      cwd: folder,
      channels: [{ id: stdioChannel, type: 'stdio' }]
    }),
    driver: { encode: () => [] },
    takeoverVersion: 1,
    turnEnd: { bodyVersion: 1, migrate: () => null },
    fold: {
      initial: () => ({
        state: { remainder: [], anchor: null, open: new Map() },
        out: []
      }),
      apply(state, entry, ctx) {
        const out: FoldOutput<null>[] = []
        const dispatch = (
          frame: Frame,
          anchor: MessageAnchor,
          nextByte?: number
        ): void => {
          switch (frame.type) {
            case 'send':
              out.push({
                type: 'send',
                actionId: frame.id,
                ...(frame.request === undefined
                  ? {}
                  : { request: frame.request }),
                connection: stdio,
                bytes: Buffer.from(frame.id)
              })
              break
            case 'request': {
              const request = requestId({
                incarnation: ctx.incarnation,
                connection: stdio,
                vendorRequestId: frame.id,
                firstSeen: anchor
              })
              state.open.set(request, frame.turn)
              out.push({
                type: 'request-opened',
                request,
                what: {
                  kind: 'tool-call',
                  origin: { turnId: frame.turn, helperId: null, caller: null },
                  callId: String(frame.id),
                  tool: 'test',
                  schemaVersion: 1,
                  input: null
                }
              })
              if (frame.timeout !== undefined) {
                out.push({
                  type: 'arm-timer',
                  timerId: request,
                  armedAt: anchor,
                  afterMs: frame.timeout,
                  note: Buffer.from(line({ type: 'abandon', request }))
                })
              }
              break
            }
            case 'abandon':
              if (state.open.delete(frame.request)) {
                out.push({
                  type: 'request-closed',
                  request: frame.request,
                  how: 'abandoned'
                })
              }
              break
            case 'start':
              out.push({
                type: 'turn-started',
                turnId: frame.turn,
                ...(frame.commandId === undefined
                  ? {}
                  : { commandId: frame.commandId })
              })
              break
            case 'disposition':
              out.push({
                type: 'reply-disposition',
                request: frame.request,
                status: frame.status,
                ...(frame.failure === undefined
                  ? {}
                  : { failure: frame.failure })
              })
              break
            case 'end':
              for (const [request, turn] of state.open) {
                if (turn !== frame.turn) continue
                state.open.delete(request)
                out.push({ type: 'cancel-timer', timerId: request })
                out.push({ type: 'request-closed', request, how: 'turn-ended' })
              }
              if (
                frame.settled &&
                entry.kind === 'bytes' &&
                nextByte !== undefined
              ) {
                out.push({
                  type: 'turn-ended',
                  turnId: frame.turn,
                  settled: true,
                  body: null,
                  replayFrom:
                    nextByte === entry.bytes.length
                      ? { seq: entry.stamp.seq + 1, byteOffset: 0 }
                      : { seq: entry.stamp.seq, byteOffset: nextByte }
                })
              } else {
                out.push({
                  type: 'turn-ended',
                  turnId: frame.turn,
                  settled: false
                })
              }
              break
            case 'event':
            case 'final': {
              const key = sourceKey({
                anchor,
                kind: 'item',
                vendorId: frame.item
              })
              out.push({
                type: frame.type,
                key,
                vendorItemId: frame.item,
                event: frame.event ?? { type: 'text', text: frame.text }
              })
              break
            }
            case 'raw':
              out.push({
                type: 'raw',
                key: sourceKey({ anchor, kind: 'raw' }),
                frame
              })
              break
            case 'approval':
              out.push({
                type: 'request-opened',
                request: requestId({
                  incarnation: ctx.incarnation,
                  connection: stdio,
                  vendorRequestId: frame.id,
                  firstSeen: anchor
                }),
                what: {
                  kind: 'approval',
                  origin: { turnId: null, helperId: null, caller: null },
                  subject: frame.subject
                }
              })
              break
            case 'command-note':
              dispatch(frame.note, anchor)
              break
            case 'steer-result':
              out.push({
                type: 'steer-result',
                commandId: frame.id,
                outcome: frame.outcome ?? 'accepted'
              })
              break
            case 'steer-unknown':
              out.push({
                type: 'steer-unknown',
                commandId: frame.id,
                failure: {
                  code: 'steer-outcome-unknown',
                  message: 'Fixture steer outcome unknown.'
                }
              })
              break
            case 'steer-delivered':
              out.push({
                type: 'steer-delivered',
                commandId: frame.id,
                images: [{ path: '/fixture.png' }]
              })
              break
            case 'fork-result':
              out.push({
                type: 'fork-result',
                commandId: frame.id,
                result: {
                  resume: {
                    vendorSessionId: frame.handle,
                    ...(frame.ephemeral === undefined
                      ? {}
                      : {
                          extra: { ephemeral: frame.ephemeral }
                        })
                  }
                }
              })
              break
            case 'vendor-session':
              out.push({
                type: 'vendor-session',
                resume: { vendorSessionId: frame.handle }
              })
              break
            case 'resume-status':
              out.push({
                type: 'resume-status',
                status: frame.status,
                ...(frame.failure === undefined
                  ? {}
                  : { failure: frame.failure }),
                ...(frame.promptNotStarted === undefined
                  ? {}
                  : { promptNotStarted: frame.promptNotStarted })
              })
              break
            case 'problem':
              out.push({
                type: 'problem',
                failure: {
                  code: 'fake-problem',
                  message: 'Could not fold frame'
                },
                options: ['restart-agent']
              })
              break
          }
        }
        if (entry.kind === 'note') {
          dispatch(
            JSON.parse(Buffer.from(entry.bytes).toString('utf8')) as Frame,
            ctx.anchorAt(ctx.startByte)
          )
        } else if (
          entry.kind === 'bytes' &&
          entry.dir === 'in' &&
          entry.connection === stdio
        ) {
          for (
            let offset = ctx.startByte;
            offset < entry.bytes.length;
            offset += 1
          ) {
            const byte = entry.bytes[offset]
            if (byte === undefined) continue
            state.anchor ??= ctx.anchorAt(offset)
            if (byte === 10) {
              dispatch(
                JSON.parse(
                  Buffer.from(state.remainder).toString('utf8')
                ) as Frame,
                state.anchor,
                offset + 1
              )
              state.remainder = []
              state.anchor = null
            } else {
              state.remainder.push(byte)
            }
          }
        }
        return { state, out }
      }
    }
  }
})

export type ServiceFixture = Pick<
  Provider,
  'id' | 'displayName' | 'company' | 'support' | 'usageHistory'
> & {
  setup: ResolvedProviderSetup
  settleSetup?: () => Promise<ResolvedProviderSetup>
  install: NonNullable<ProviderSetup['install']>
  cancelInstall: NonNullable<ProviderSetup['cancelInstall']>
  account: ProviderAccount<string>
  models: ProviderModels
  parseModelId?: NonNullable<Provider['models']>['parseModelId']
}

/** Add optional services to the test harness. */
export const withTestServices = (
  runtime: AnyProvider,
  services: ServiceFixture
): AnyProvider => {
  const {
    id,
    displayName,
    company,
    support,
    account,
    models,
    parseModelId,
    usageHistory
  } = services
  return {
    ...runtime,
    id,
    displayName,
    company,
    support,
    account,
    setup: {
      read: () => services.settleSetup?.() ?? services.setup,
      install: services.install,
      cancelInstall: services.cancelInstall
    },
    models: {
      ...models,
      ...(parseModelId === undefined ? {} : { parseModelId })
    },
    ...(usageHistory === undefined ? {} : { usageHistory })
  }
}

export const fixtureDefinition = (
  sessionId: import('../events/values.js').SessionId,
  incarnation: import('../keeper/record.js').Incarnation,
  settings: import('../events/values.js').SessionSettings,
  declaredTools: import('../events/values.js').DeclaredToolSet
): import('../host/session-store.js').SessionDefinition => ({
  sessionId,
  incarnation,
  settings,
  declaredTools,
  providerId: 'fake',
  bodyVersion: 1
})
