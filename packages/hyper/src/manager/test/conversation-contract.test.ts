import { cp, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { deserialize, serialize } from 'node:v8'
import { expect, inject, onTestFinished, test, vi } from 'vitest'
import { z } from 'zod'
import { connectSessionManager } from '../../endpoint/client.js'
import { serveSessionManager } from '../../endpoint/server.js'
import type { LogEntry, PublicEntry } from '../../events/schema.js'
import { TurnId } from '../../events/turn-id.js'
import { HyperFailure } from '../../failure.js'
import * as endedOrWait from '../../host/agent/ended-or-wait.js'
import type { LiveAgent } from '../../host/agent/live.js'
import { DurableSessionStore } from '../../host/session-store.js'
import { requestId, sourceKey } from '../../keeper/record.js'
import { everyHost } from '../../platform/index.js'
import { catalogueSchema } from '../../providers/catalogue.js'
import type { FoldOutput } from '../../providers/contract.js'
import { stdio, stdioChannel } from '../../test/fake-keeper.js'
import {
  fakeProvider,
  noCapabilities,
  type ServiceFixture,
  withTestServices
} from '../../test/fake-provider.js'
import { createTestSessionManager as createSessionManager } from '../../test/session-manager.js'
import { pauseStartupReplay } from '../../test/startup-replay.js'
import {
  testAgentEnvironment,
  testSocketRoot,
  testTempRoot
} from '../../test/temp-root.js'

const binary = inject('hyperKeeperBinary')
const contractTest = test.skipIf(binary === null)

const metadata = (id: string, deliver = true) =>
  ({
    id,
    displayName: 'Fake',
    company: 'Fake',
    parseModelId: undefined,
    support: { ...noCapabilities, handoff: { deliver, inlineContext: false } },
    setup: {
      docsUrl: 'https://example.com',
      offer: { offered: false, reason: 'Unused.' },
      install: {
        hosts: [...everyHost],
        executable: 'fake',
        supported: '>= 0.0.0',
        methods: {}
      },
      signIn: {
        defaultLane: 'none',
        lanes: [
          {
            id: 'none',
            label: 'None',
            kind: 'vendor-app',
            steps: [],
            inputs: [],
            start: { startable: false, reason: 'Unused.' }
          }
        ]
      }
    },
    install: async () => ({ outcome: 'not-offered', reason: 'Unused.' }),
    cancelInstall: async () => {},
    account: {
      methods: {},
      read: async () => ({ kind: 'missing' }),
      checkForUpdate: async () => ({ kind: 'not-reported' }),
      signIn: {
        start: async () => ({
          url: 'https://example.com',
          finished: Promise.resolve('cancelled')
        }),
        cancel: async () => {}
      },
      limits: null
    },
    models: {
      catalogue: async () =>
        catalogueSchema.parse({
          provider: id,
          plan: null,
          fetchedAt: 0,
          models: [
            {
              id: 'fake-model',
              maker: 'Fake',
              family: null,
              version: null,
              displayName: 'Fake',
              contextWindow: { tokens: 64_000, source: 'vendor' },
              options: []
            }
          ]
        })
    }
  }) satisfies ServiceFixture

const agent = String.raw`
  const { appendFileSync, existsSync, readFileSync, writeFileSync } = require('node:fs');
  const { createInterface } = require('node:readline');
  const [audit, malformed, startup] = process.argv.slice(1);
  let handle = 'vendor-' + process.pid;
  let turn;
  let helperTurn;
  let context = [];
  const say = frame => process.stdout.write(JSON.stringify(frame) + '\n');
  const end = () => say({ type: 'end', turn, settled: true });
  const releaseHelper = 'release-helper-' + process.pid;
  // watchFile reports nothing for a file created just before its first look.
  const whenExists = (file, run) => {
    const timer = setInterval(() => {
      if (!existsSync(file)) return;
      clearInterval(timer);
      run();
    }, 5);
    return timer;
  };
  whenExists(releaseHelper, () => {
    if (helperTurn) say({type:'event', item:'helper-end', event:{type:'helper.completed',helperId:'helper-1',turnId:helperTurn,outcome:'completed'}});
    else say({ type: 'raw', text: 'late-bookkeeping' });
  }).unref();
  process.on('SIGUSR2', end);
  if (startup === 'gated-id') {
    if (existsSync('fork-has-helper')) {
      const { spawn } = process.getBuiltinModule('node:child_process');
      spawn(process.execPath, ['-e', "process.on('SIGTERM',()=>{});require('fs').writeFileSync('helper-ready','');setInterval(()=>{},1000)"], { stdio: 'ignore' });
      while (!existsSync('helper-ready')) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
    }
    writeFileSync('fresh-agent-awaiting-id', '');
    whenExists('release-vendor-id', () => say({type:'vendor-session', handle}));
  }
  else if (startup === 'fork-refused') say({type:'problem'});
  else if (startup !== 'no-id') say({type:'vendor-session', handle});
  createInterface({ input: process.stdin }).on('line', line => {
    const { id, command, resume } = JSON.parse(line);
    if (resume) {
      if (startup === 'resume-missing' && !resume.startsWith('fork-')) return say({type:'resume-status', status:'missing'});
      if (startup.startsWith('resume-late')) return say({type:'resume-status', status:'pending-first-turn'});
      if (startup === 'resume-unknown') return say({type:'resume-status', status:'unknown'});
      handle = resume;
      const saved = audit + '.context-' + Buffer.from(handle).toString('base64url');
      if (existsSync(saved)) { context = JSON.parse(readFileSync(saved, 'utf8')); appendFileSync(audit, JSON.stringify({command:{type:'native-context',text:context.join('\n')},handle}) + '\n'); }
      say({type:'vendor-session', handle});
      say({type:'resume-status', status:'confirmed'});
      return;
    }
    appendFileSync(audit, JSON.stringify({id, command, handle}) + '\n');
    if (command.type === 'fork') {
      const child = malformed === 'parent' ? handle : malformed === 'empty' ? '' : 'fork-' + id;
      if (child && context.length) writeFileSync(audit + '.context-' + Buffer.from(child).toString('base64url'), JSON.stringify(context));
      if (existsSync('hold-fork')) { whenExists('release-fork', () => say({type:'fork-result',id,handle:child,ephemeral:command.ephemeral})); return; }
      say({type:'fork-result', id, handle: child, ephemeral: command.ephemeral});
    }
    if (command.type === 'prompt') {
      const is = text => command.text === text || command.text.endsWith('\n\n' + text);
      if (startup === 'resume-late-safe') return say({type:'resume-status', status:'missing', promptNotStarted:id});
      if (startup === 'resume-late-ambiguous') {
        turn = id;
        say({type:'start', turn, commandId:id});
        say({type:'resume-status', status:'missing'});
        say({type:'raw', text:'failed'});
        end();
        return;
      }
      if (startup === 'no-id') say({type:'vendor-session', handle});
      if (is('hold before start')) return;
      if (is('permission before start') && handle.startsWith('fork-')) { say({type:'approval',id:61,subject:{subject:{kind:'other',title:'Permission'},choices:[]}}); return; }
      turn = id;
      say({type:'start', turn, commandId:id});
      if (is('already answered')) { say({type:'event',item:'auto-q',event:{type:'question',questionId:'auto-q',text:'Already answered?'}}); say({type:'event',item:'auto-a',event:{type:'question.answered',questionId:'auto-q',text:'Yes'}}); }
      if (is('already approved')) { say({type:'event',item:'auto-approval',event:{type:'approval.requested',approvalId:'auto-approval',subject:{kind:'other',title:'Already approved?'},choices:[]}}); say({type:'event',item:'auto-resolution',event:{type:'approval.resolved',approvalId:'auto-approval',outcome:'withdrawn'}}); }
      if (is('compact here')) { say({type:'event',item:'compaction',event:{type:'compaction.finished',turnId:turn,attemptId:'attempt',outcome:'completed',message:null}}); }
      if (is('compact but keep one')) { say({type:'event',item:'compaction',event:{type:'compaction.finished',turnId:turn,attemptId:'attempt',outcome:'completed',message:null,keptTurns:1}}); }
      if (is('hold this turn')) return;
      if (is('request permission') && handle.startsWith('fork-')) { say({type:'approval',id:61,subject:{subject:{kind:'other',title:'Permission'},choices:[]}}); return; }
      if (is('ask a question') && handle.startsWith('fork-')) { say({type:'raw',text:'question-after-turn'}); return; }
      if (is('late gate turn')) { whenExists('end-held', () => { end(); writeFileSync('held-ended',''); }); return; }
      if (is('approval sequence')) { context.push('delete the build'); say({type:'approval',id:62,subject:{subject:{kind:'other',title:'delete the build'},choices:[{id:'yes',origin:'request',effect:'approve',scope:'once'}]}}); return; }
      if (is('hold host tool')) {say({type:'request',id:88,turn}); return;}
      if (is('hold background tool')) {say({type:'request',id:88,turn:'background'}); end(); return;}
      if (is('open approval')) { say({type:'approval',id:61,subject:{subject:{kind:'other',title:'Permission'},choices:[]}}); end(); return; }
      if (is('open question')) { end(); say({type:'raw',text:'question-after-turn'}); return; }
      if (is('completed tool')) {
        say({type:'event', item:'tool-open', event:{type:'tool.started', toolCallId:'tool-1', turnId:turn, name:'list_files', input:'src', kind:'command'}});
        say({type:'event', item:'tool-close', event:{type:'tool.completed', toolCallId:'tool-1', turnId:turn, status:'completed', output:'index.ts'}});
      }
      if (is('open background tool')) say({type:'event', item:'tool', event:{type:'tool.started', toolCallId:'tool-1', turnId:turn, name:'shell', input:'{}', kind:'command'}});
      if (is('open background helper')) {helperTurn = turn; say({type:'event', item:'helper', event:{type:'helper.started', helperId:'helper-1', turnId:turn}});}
      const text = command.text.includes('summariz') ? '## Intent & Context\nFallback summary.' :
        is('ask') ? 'the reply' : is('earlier') ? 'the earlier reply' : 'reply to ' + command.text;
      say({type:'final', item:turn, text});
      if (is('stop this reply')) say({type:'raw', text:'stop'});
      end();
    }
    if (command.type === 'interrupt') { say({type:'raw', text:'stop'}); end(); }
    if (command.type === 'answer' && context.length) { context.push('{"outcome":"approved"}'); say({type:'disposition', request:command.request, status:'accepted'}); return; }
    if (command.type === 'steer' && command.text === 'only the cache') { context.push(command.text); say({type:'steer-result', id, outcome:'accepted'}); say({type:'steer-delivered', id}); return; }
    if (command.type === 'steer' && command.text === 'early steer') { context.push(command.text); say({type:'steer-result', id, outcome:'accepted'}); say({type:'steer-delivered', id}); return; }
    if (command.type === 'steer' && command.text === 'late steer') { context.push(command.text); turn=id; say({type:'start', turn, commandId:id}); say({type:'steer-result', id, outcome:'accepted'}); say({type:'steer-delivered', id}); say({type:'final',item:turn,text:'late reply'}); end(); return; }
    if (command.type === 'steer' && command.text === 'steer into handoff') {
      say({type:'steer-result', id, outcome:'accepted'});
      say({type:'steer-delivered', id});
      return;
    }
    if (command.type === 'steer') { end(); say({type:'steer-result', id:id + ':missed'}); }
  });
`

const fixture = async (
  run: (context: {
    manager: Awaited<ReturnType<typeof createSessionManager>>
    entries: () => Promise<LogEntry[]>
    audit: () => Promise<
      {
        id: string
        command: {
          type: string
          text?: string
          point?: object
        }
        handle: string
      }[]
    >
    turn: (text: string) => Promise<void>
    reopen: (
      mode?: 'without-source' | 'stopped' | 'copied',
      between?: () => void | Promise<void>
    ) => Promise<Awaited<ReturnType<typeof createSessionManager>>>
    root: string
    refuseNextReplacement(): void
    beginTarget(): void
  }) => Promise<void>,
  options: {
    fork?: boolean
    holdTool?: boolean
    variants?: boolean
    forkRunsIn?: 'source' | 'candidate'
    malformed?: 'parent' | 'empty'
    deliver?: boolean
    targetUnavailable?: boolean
    ephemeral?: boolean
    handoffRefusals?: number
    rejection?: 'tools' | 'fork' | 'switch'
    beforeLaunch?: () => Promise<void>
    replacementStartup?: { new: string; resume: string; relaunch?: string }
    restartForSelection?: boolean
    report?: (diagnostic: import('../public.js').Diagnostic) => void
    scratchUsage?: boolean
    gateCandidate?: boolean
    memoryProviders?: string[]
    memoryOff?: boolean
    questionsAndHelpersOff?: boolean
    captureLaunch?: (provider: string, settings: unknown, mode: string) => void
    deleteScratch?: (vendorSessionId: string) => Promise<'deleted'>
  } = {}
) => {
  if (binary === null) throw new Error('Keeper test binary is unavailable.')
  const root = await mkdtemp(join(testTempRoot(), 'hyper-parity-conv-'))
  const auditFile = join(root, 'audit')
  let finishTool: (() => void) | undefined
  const toolGate = new Promise<void>(resolve => {
    finishTool = resolve
  })
  let refusing = false
  let target = false
  let newTargetStarted = false
  let handoffRefusals = options.handoffRefusals ?? 0
  const providers = ['fake', 'other'].map(id => {
    const bundle = fakeProvider()
    let stopped = false
    let failed = false
    const configured: typeof bundle = {
      ...bundle,
      id,
      ...(options.deleteScratch === undefined
        ? {}
        : {
            deleteScratch: ({ vendorSessionId }) =>
              options.deleteScratch!(vendorSessionId)
          }),
      support: {
        ...bundle.support,
        fork: {
          latest: options.fork !== false,
          throughTurn: options.fork !== false,
          ephemeral: options.ephemeral !== false
        }
      },
      agent: {
        ...bundle.agent,
        ...(options.forkRunsIn !== undefined
          ? { forkRunsIn: options.forkRunsIn }
          : options.rejection === 'fork'
            ? { forkRunsIn: 'candidate' as const }
            : {}),
        launchSpec: async input => {
          options.captureLaunch?.(id, input.settings, input.mode)
          await options.beforeLaunch?.()
          const refuse =
            refusing && (options.rejection !== 'switch' || id === 'fake')
          if (refuse) refusing = false
          const unavailable = id === 'other' && options.targetUnavailable
          const startup =
            options.gateCandidate && input.mode === 'fork'
              ? 'gated-id'
              : refuse && input.mode === 'fork'
                ? 'fork-refused'
                : refuse && input.mode === 'resume'
                  ? options.rejection === 'switch'
                    ? 'resume-unknown'
                    : 'resume-missing'
                  : target && options.replacementStartup !== undefined
                    ? input.mode === 'resume'
                      ? options.replacementStartup.resume
                      : !newTargetStarted
                        ? options.replacementStartup.new
                        : (options.replacementStartup.relaunch ?? 'normal')
                    : 'normal'
          if (target && input.mode === 'new') newTargetStarted = true
          return {
            command: unavailable
              ? join(root, 'unavailable-agent')
              : process.execPath,
            args: [
              '-e',
              agent,
              auditFile,
              options.malformed ?? 'valid',
              startup
            ],
            env: testAgentEnvironment(),
            cwd: root,
            channels: [{ id: stdioChannel, type: 'stdio' }]
          }
        },
        driver: {
          encode(_state, command, id) {
            if (command.type === 'set-model' && options.restartForSelection)
              return {
                refused: {
                  code: 'restart-required',
                  message: 'Changing the settings requires a restart.'
                }
              }
            if (
              command.type === 'prompt' &&
              command.text.startsWith('handoff fixture') &&
              handoffRefusals > 0
            ) {
              handoffRefusals--
              return {
                refused: {
                  code: 'fixture-handoff-refused',
                  message: 'Fixture declined the handoff.'
                }
              }
            }
            if (
              command.type === 'fork' &&
              command.ephemeral &&
              options.ephemeral === false
            )
              return {
                refused: {
                  code: 'fork-unsupported',
                  message: 'Fixture declined an ephemeral fork.'
                }
              }
            return [
              {
                connection: stdio,
                bytes: Buffer.from(JSON.stringify({ id, command }) + '\n')
              }
            ]
          }
        },
        fold: {
          initial(input) {
            const folded = bundle.agent.fold.initial(input)
            if (input.mode !== 'resume') return folded
            return {
              ...folded,
              out: [
                {
                  type: 'send',
                  actionId: 'resume',
                  connection: stdio,
                  bytes: Buffer.from(
                    JSON.stringify({ resume: input.resume.vendorSessionId }) +
                      '\n'
                  )
                }
              ]
            }
          },
          apply(state, entry, ctx) {
            const folded = bundle.agent.fold.apply(state, entry, ctx)
            const out: FoldOutput<null>[] = []
            for (const item of folded.out) {
              if (
                options.holdTool &&
                item.type === 'request-opened' &&
                item.what.kind === 'tool-call'
              ) {
                out.push({ ...item, what: { ...item.what, input: {} } })
                continue
              }
              if (
                item.type === 'raw' &&
                Reflect.get(item.frame as object, 'text') ===
                  'question-after-turn'
              ) {
                const request = requestId({
                  incarnation: ctx.incarnation,
                  connection: stdio,
                  vendorRequestId: 'fixture-question',
                  firstSeen: ctx.anchorAt(ctx.startByte)
                })
                out.push({
                  type: 'request-opened',
                  request,
                  what: {
                    kind: 'question',
                    origin: { turnId: null, helperId: null, caller: null },
                    question: {
                      type: 'question',
                      questionId: request,
                      questions: [
                        {
                          id: '1',
                          text: 'Which?',
                          options: [],
                          multiSelect: false,
                          allowsText: true
                        }
                      ],
                      request: null
                    }
                  }
                })
                continue
              }
              if (item.type === 'problem' && options.rejection === 'fork') {
                out.push({
                  ...item,
                  failure: {
                    code: 'fork-failed',
                    message: 'The fork point is missing.'
                  }
                })
                continue
              }
              if (
                item.type === 'raw' &&
                Reflect.get(item.frame as object, 'text') === 'stop'
              )
                stopped = true
              if (
                item.type === 'raw' &&
                Reflect.get(item.frame as object, 'text') === 'failed'
              )
                failed = true
              if (
                item.type === 'steer-result' &&
                item.commandId.endsWith(':missed')
              ) {
                out.push({
                  ...item,
                  commandId: item.commandId.slice(0, -7),
                  outcome: 'missed'
                })
                continue
              }
              if (item.type === 'final') {
                out.push({
                  ...item,
                  event: {
                    type: 'text.completed',
                    turnId: item.vendorItemId ?? '',
                    text: item.event['text']
                  }
                })
                continue
              }
              out.push(item)
              if (item.type !== 'turn-started' && item.type !== 'turn-ended')
                continue
              const type =
                item.type === 'turn-started' ? 'turn.started' : 'turn.completed'
              out.push({
                type: 'event',
                key: sourceKey({
                  anchor: ctx.anchorAt(ctx.startByte),
                  kind: type,
                  vendorId: item.turnId
                }),
                event: {
                  type,
                  turnId: item.turnId,
                  ...(type === 'turn.completed'
                    ? {
                        outcome: stopped
                          ? 'stopped'
                          : failed
                            ? 'failed'
                            : 'completed',
                        ...(failed
                          ? { error: 'Missing fixture conversation' }
                          : {})
                      }
                    : {})
                }
              })
              if (item.type === 'turn-ended') {
                if (options.scratchUsage && id === 'other')
                  out.push({
                    type: 'event',
                    key: sourceKey({
                      anchor: ctx.anchorAt(ctx.startByte),
                      kind: 'usage',
                      vendorId: item.turnId
                    }),
                    event: {
                      type: 'usage',
                      turnId: item.turnId,
                      model: 'm',
                      tokens: {
                        input: 5,
                        output: 2,
                        total: 7,
                        cachedRead: 0,
                        cacheCreation: 0,
                        reasoning: 0
                      },
                      cost: { source: 'vendor', usd: 0.25 },
                      context: { used: null, limit: null }
                    }
                  })
                stopped = false
                failed = false
              }
            }
            return { ...folded, out }
          }
        }
      }
    }
    const service = metadata(id, id === 'fake' ? options.deliver : true)
    return {
      ...withTestServices(configured, service),
      support: {
        ...service.support,
        vendorTools: {
          ...service.support.vendorTools,
          ...(options.questionsAndHelpersOff
            ? {
                helpers:
                  id === 'fake'
                    ? (['leave', 'off'] as const)
                    : (['leave'] as const),
                questions:
                  id === 'fake'
                    ? (['leave', 'off'] as const)
                    : (['leave'] as const)
              }
            : {}),
          ...(options.memoryProviders?.includes(id)
            ? { memory: ['leave', 'off'] as const }
            : {})
        },
        fork: configured.support.fork,
        ...(options.rejection === undefined
          ? {}
          : { hostTools: 'changeable' as const })
      }
    }
  })
  const config = {
    ...(options.report === undefined ? {} : { report: options.report }),
    dataDirectory: join(root, 'data'),
    socketRoot: testSocketRoot(root, 's'),
    keeperBinary: binary,
    providers,
    ...(options.rejection === undefined &&
    !options.holdTool &&
    !options.variants
      ? {}
      : {
          hostTools: {
            name: 'fixture',
            tools: [
              {
                ...(options.variants ? { id: 'inspect-operator' } : {}),
                name: 'inspect',
                description: 'A stand-in tool',
                input: z.object({})
              },
              ...(options.variants
                ? [
                    {
                      id: 'inspect-worker',
                      name: 'inspect',
                      description: 'Worker',
                      input: z.object({ worker: z.string() })
                    }
                  ]
                : []),
              ...(options.holdTool
                ? [
                    {
                      name: 'test',
                      description: 'A held tool',
                      input: z.object({})
                    }
                  ]
                : [])
            ],
            helpers: 'allow' as const,
            call: async ({
              sessionId,
              turnId
            }: {
              sessionId: string
              turnId: string | null
            }) => {
              if (options.holdTool) {
                await writeFile(
                  join(root, 'tool-started'),
                  JSON.stringify({ sessionId, turnId })
                )
                await toolGate
              }
              return { text: 'ok' }
            }
          }
        })
  }
  let manager = await createSessionManager(config)
  const sessionId = 'parent'
  const entries = async () => {
    const result: LogEntry[] = []
    await manager.read({ sessionId }, entry => {
      result.push(entry as LogEntry)
    })
    return result
  }
  const audit = async () => {
    const text = await readFile(auditFile, 'utf8').catch(() => '')
    return text
      .trim()
      .split('\n')
      .filter(Boolean)
      .map(line => JSON.parse(line))
  }
  const turn = async (text: string) => {
    await manager.send({ queue: false, sessionId, prompt: text })
    await vi.waitFor(async () => {
      const history = (await manager.readConversation({ sessionId })).turns
      expect(
        history.some(turn => turn.you?.text === text && turn.outcome !== null)
      ).toBe(true)
      expect((await manager.getSession({ sessionId })).state).toBe('idle')
    })
  }
  try {
    await manager.startSession({
      sessionId,
      provider: 'fake',
      folder: root,
      model: 'fake-model',
      prompt: '',
      ...(options.memoryOff ? { vendorTools: { memory: 'off' as const } } : {}),
      ...(options.questionsAndHelpersOff
        ? {
            vendorTools: { questions: 'off' as const, helpers: 'off' as const }
          }
        : {}),
      ...(options.holdTool
        ? { hostTools: ['test'] }
        : options.variants
          ? { hostTools: ['inspect-operator'] }
          : {})
    })
    await vi.waitFor(async () =>
      expect(
        (await manager.getSession({ sessionId })).vendorSessionId
      ).toBeTruthy()
    )
    await run({
      manager,
      entries,
      audit,
      turn,
      root,
      beginTarget() {
        target = true
      },
      refuseNextReplacement() {
        refusing = true
      },
      async reopen(mode, between) {
        if (mode === undefined || mode === 'without-source')
          await manager.detach()
        await manager.close()
        await between?.()
        const copy = join(root, 'copied')
        if (mode === 'copied')
          await cp(config.dataDirectory, copy, { recursive: true })
        manager = await createSessionManager(
          mode === 'without-source'
            ? {
                ...config,
                providers: providers.filter(provider => provider.id !== 'fake')
              }
            : mode === 'copied'
              ? { ...config, dataDirectory: copy }
              : config
        )
        return manager
      }
    })
  } finally {
    finishTool?.()
    await manager.close()
    await rm(root, { recursive: true, force: true })
  }
}

const parent = { sessionId: 'parent' }

type Manager = Awaited<ReturnType<typeof createSessionManager>>

const reopenedEntries = async (manager: Manager) => {
  const entries: PublicEntry[] = []
  await manager.read(parent, entry => {
    entries.push(entry)
  })
  return entries
}

/** Send an ordinary message and wait for its answer. */
const exchange = async (
  manager: Manager,
  session: { sessionId: string },
  prompt: string
) => {
  const turns = async () => (await manager.readConversation(session)).turns
  const before = (await turns()).length
  await manager.send({ queue: false, ...session, prompt })
  return vi.waitFor(async () => {
    const last = (await turns()).slice(before).at(-1)
    expect(last?.outcome).toBe('completed')
    expect((await manager.getSession(session)).state).toBe('idle')
    return last?.agent?.text
  })
}

contractTest.each(['hold before start', 'hold this turn'] as const)(
  'cancelling a stalled range summary (%s) frees the source session',
  prompt =>
    fixture(async ({ manager, turn, audit, root }) => {
      await turn('first')
      const controller = new AbortController()
      const pending = manager.summarizeRange({
        ...parent,
        prompt,
        signal: controller.signal
      })
      await vi.waitFor(async () =>
        expect((await audit()).some(row => row.command.text === prompt)).toBe(
          true
        )
      )
      controller.abort()
      await expect(pending).rejects.toMatchObject({ kind: 'cancelled' })
      await vi.waitFor(async () =>
        expect(await readdir(join(root, 'data', 'sessions'))).toEqual([
          'parent'
        ])
      )
      await turn('after cancellation')
    })
)

contractTest.each([
  ['request permission', 'The temporary agent asked for permission.'],
  ['permission before start', 'The temporary agent asked for permission.'],
  ['ask a question', 'The temporary agent asked a question.']
] as const)(
  'a summarizer request %s fails its fork and permits a fresh fallback',
  (prompt, reason) =>
    fixture(async ({ manager, turn, root }) => {
      await turn('first')
      const refused = await manager.summarizeRange({
        ...parent,
        prompt,
        fallback: false
      })
      expect(refused).toMatchObject({
        text: null,
        reason
      })
      await vi.waitFor(async () =>
        expect(await readdir(join(root, 'data', 'sessions'))).toEqual([
          'parent'
        ])
      )
      const fallback = await manager.summarizeRange({
        ...parent,
        prompt
      })
      expect(fallback.text).toContain(`reply to ${prompt}`)
    })
)

contractTest.each(['already answered', 'already approved'] as const)(
  '%s does not stop the summarizer',
  prompt =>
    fixture(async ({ manager, turn }) => {
      await turn('first')
      const result = await manager.summarizeRange({
        ...parent,
        prompt,
        fallback: false
      })
      expect(result.text).toContain(`reply to ${prompt}`)
    })
)

contractTest('cancelling a pending fork releases the source', () =>
  fixture(async ({ manager, turn, audit, root }) => {
    await turn('first')
    await writeFile(join(root, 'hold-fork'), '')
    const controller = new AbortController()
    const pending = manager.summarizeRange({
      ...parent,
      signal: controller.signal
    })
    await vi.waitFor(async () =>
      expect((await audit()).some(row => row.command.type === 'fork')).toBe(
        true
      )
    )
    controller.abort()
    await expect(pending).rejects.toMatchObject({ kind: 'cancelled' })
    await turn('after fork cancellation')
    await writeFile(join(root, 'release-fork'), '')
  })
)

contractTest('served cancellation stops a pending summarizer', () =>
  fixture(async ({ manager, turn, audit, root }) => {
    await turn('first')
    const served = await serveSessionManager(manager)
    try {
      const remote = await connectSessionManager({
        dataDirectory: manager.dataDirectory
      })
      const controller = new AbortController()
      const pending = remote.summarizeRange({
        ...parent,
        prompt: 'hold this turn',
        signal: controller.signal
      })
      await vi.waitFor(async () =>
        expect(
          (await audit()).some(row => row.command.text === 'hold this turn')
        ).toBe(true)
      )
      controller.abort()
      await expect(pending).rejects.toMatchObject({ kind: 'cancelled' })
      await vi.waitFor(async () =>
        expect(await readdir(join(root, 'data', 'sessions'))).toEqual([
          'parent'
        ])
      )
      await turn('after remote cancellation')
    } finally {
      await served.close()
    }
  })
)

contractTest(
  'a range summary can be cancelled while waiting for the session',
  async () => {
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    try {
      await fixture(async ({ manager, turn }) => {
        await turn('first')
        await turn('second')
        const original = manager.summarize({
          ...parent,

          above: { turnId: TurnId.nth(2) },
          summarizer: async () => {
            entered.resolve()
            await release.promise
            return 'kept summary'
          }
        })
        await entered.promise
        const controller = new AbortController()
        const waiting = manager.summarizeRange({
          ...parent,
          signal: controller.signal
        })
        controller.abort()
        await expect(waiting).rejects.toMatchObject({ kind: 'cancelled' })
        release.resolve()
        await original
      })
    } finally {
      release.resolve()
    }
  }
)

contractTest(
  'cancelling while the temporary agent starts removes it',
  async () => {
    let block = false
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    try {
      await fixture(
        async ({ manager, turn, root }) => {
          await turn('first')
          block = true
          const controller = new AbortController()
          const pending = manager.summarizeRange({
            ...parent,
            signal: controller.signal
          })
          await entered.promise
          controller.abort()
          await expect(pending).rejects.toMatchObject({ kind: 'cancelled' })
          block = false
          release.resolve()
          await vi.waitFor(async () =>
            expect(await readdir(join(root, 'data', 'sessions'))).toEqual([
              'parent'
            ])
          )
          await turn('after startup cancellation')
        },
        {
          beforeLaunch: async () => {
            if (block) {
              entered.resolve()
              await release.promise
            }
          }
        }
      )
    } finally {
      release.resolve()
    }
  }
)

contractTest('cancelling a started candidate fork removes its agent', () =>
  fixture(
    async ({ manager, turn, root }) => {
      await turn('first')
      // A helper that outlives the agent: the Keeper is still carrying out its
      // stop when the agent's exit is seen.
      await writeFile(join(root, 'fork-has-helper'), '')
      const controller = new AbortController()
      const pending = manager.summarizeRange({
        ...parent,
        signal: controller.signal
      })
      await vi.waitFor(async () =>
        expect(
          await readFile(join(root, 'fresh-agent-awaiting-id'), 'utf8')
        ).toBe('')
      )
      controller.abort()
      await expect(pending).rejects.toMatchObject({ kind: 'cancelled' })
      await turn('after candidate cancellation')
      await vi.waitFor(async () =>
        expect(await readdir(join(root, 'data', 'sessions'))).toEqual([
          'parent'
        ])
      )
    },
    { forkRunsIn: 'candidate', gateCandidate: true }
  )
)

contractTest(
  'stopping a candidate fork prevents its later promotion',
  async () => {
    const waiting = Promise.withResolvers<LiveAgent>()
    const release = Promise.withResolvers<'waiting'>()
    const wait = vi
      .spyOn(endedOrWait, 'endedOrWait')
      .mockImplementation(live => {
        waiting.resolve(live)
        return release.promise
      })
    // Also after a timeout, or every later test would wait here too.
    onTestFinished(() => wait.mockRestore())
    await fixture(
      async ({ manager, turn, root }) => {
        try {
          await turn('first')
          const pending = manager.forkSession(parent)
          const rejection = expect(pending).rejects.toBeDefined()
          const live = await waiting.promise
          await writeFile(join(root, 'release-vendor-id'), '')
          await vi.waitFor(
            () => expect(live.store.state().resume).toBeDefined(),
            { timeout: 10_000 }
          )
          const saved = live.store.state()
          await manager.stopEverything()
          await rejection
          vi.spyOn(live.store, 'state').mockReturnValue(saved)
          release.resolve('waiting')
          await vi.waitFor(() => expect(wait).toHaveReturned())
          await new Promise<void>(resolve => setImmediate(resolve))
          expect(live.visible).toBe(false)
        } finally {
          // The fixture closes the manager next, which waits for the fork.
          release.resolve('waiting')
        }
      },
      { forkRunsIn: 'candidate', gateCandidate: true }
    )
  }
)
const T1 = TurnId.nth(1)
const T2 = TurnId.nth(2)
const T3 = TurnId.nth(3)
const other = { ...parent, provider: 'other', model: 'fake-model' } as const

contractTest('4.1 forkSession results', () =>
  fixture(async ({ manager, turn, audit, entries }) => {
    await turn('hello')
    const started = (await entries()).find(
      entry => entry.type === 'turn.started'
    )
    const latest = await manager.forkSession({ ...parent, copyHistory: true })
    expect(latest.ephemeral).toBe(false)
    expect(
      (await manager.getSession({ sessionId: latest.sessionId })).lastTurn
    ).toBeNull()
    await manager.deleteSession({ sessionId: latest.sessionId })
    await expect(
      manager.getSession({ sessionId: latest.sessionId })
    ).rejects.toMatchObject({ kind: 'session-not-found' })
    expect((await manager.listSessions()).map(view => view.sessionId)).toEqual([
      'parent'
    ])
    const through = await manager.forkSession({ ...parent, throughTurn: T1 })
    expect(
      (await manager.getSession({ sessionId: through.sessionId })).lastTurn
    ).toBeNull()
    expect(
      (await audit())
        .filter(row => row.command.type === 'fork')
        .map(row => row.command.point)
    ).toEqual([
      { kind: 'latest' },
      { kind: 'through-turn', turnId: started?.turnId }
    ])
    expect(
      (await manager.getSession({ sessionId: through.sessionId })).forkedFrom
    ).toMatchObject({
      sessionId: 'parent',
      throughTurn: 'T1',
      ephemeral: false
    })
  })
)

contractTest.each(['latest', 'through'] as const)(
  'a %s fork can keep only its own log through the served API',
  mode =>
    fixture(async ({ manager, turn, audit, entries, reopen, root }) => {
      await turn('parent-only text')
      const starts = await entries()
      const started = starts.find(entry => entry.type === 'turn.started')
      const served = await serveSessionManager(manager)
      let child: { sessionId: string }
      try {
        const remote = await connectSessionManager({
          dataDirectory: manager.dataDirectory
        })
        child = await remote.forkSession({
          ...parent,
          copyHistory: false,
          ...(mode === 'through' ? { throughTurn: T1 } : { ephemeral: true })
        })
        if (mode === 'latest') expect(child).toMatchObject({ ephemeral: true })
        expect(
          (await audit()).find(row => row.command.type === 'fork')?.command
            .point
        ).toEqual(
          mode === 'through'
            ? { kind: 'through-turn', turnId: started?.turnId }
            : { kind: 'latest' }
        )
        const db = new DatabaseSync(
          join(root, 'data', 'sessions', child.sessionId, 'session.sqlite'),
          { readOnly: true }
        )
        try {
          expect(
            db
              .prepare(
                "SELECT count(*) AS rows FROM history WHERE source = 'seed'"
              )
              .get()?.['rows']
          ).toBe(1)
        } finally {
          db.close()
        }
        const raw: PublicEntry[] = []
        await remote.read({ ...child, raw: true }, entry => {
          raw.push(entry)
        })
        expect(raw[0]).toMatchObject({
          type: 'session.forked',
          sessionId: child.sessionId
        })
        expect(raw.some(entry => entry.type === 'message.user')).toBe(false)
        const parts = []
        for await (const part of remote.readTurns(child)) parts.push(part)
        expect(parts.some(part => part.kind === 'turn')).toBe(false)
        expect(
          (await remote.handoff({ ...child, provider: 'other' })).text
        ).not.toContain('parent-only text')
        expect((await remote.getSession(child)).forkedFrom).toMatchObject(
          mode === 'through'
            ? { sessionId: parent.sessionId, throughTurn: T1 }
            : {
                sessionId: parent.sessionId,
                throughTurn: null,
                epoch: expect.any(String),
                through: expect.any(Number)
              }
        )
        // An ephemeral candidate cannot survive restart. Exercise deletion and
        // reopening with the durable through-turn child.
        if (mode === 'through') await remote.deleteSession(parent)
      } finally {
        await served.close()
      }
      if (mode === 'through') {
        const next = await reopen()
        const rows: PublicEntry[] = []
        await next.read(child, entry => {
          rows.push(entry)
        })
        expect(rows[0]).toMatchObject({ type: 'session.forked' })
        expect((await next.getSession(child)).forkedFrom).toMatchObject({
          sessionId: parent.sessionId,
          throughTurn: T1
        })
      }
    })
)

contractTest(
  'a cold or damaged unseeded turn cut waits for indexing before a native fork',
  () =>
    fixture(async ({ manager, turn, audit, root, reopen }) => {
      await turn('parent')
      const store = DurableSessionStore.open(
        join(root, 'data', 'sessions', parent.sessionId)
      )
      try {
        store.appendHistory(
          'fork-budget-fixture',
          Array.from({ length: 80 }, (_, index) => ({
            id: `fork-note-${index}`,
            type: 'notice',
            formatVersion: 1,
            sessionId: parent.sessionId,
            at: index,
            message: 'fixture'
          }))
        )
      } finally {
        store.close()
      }
      const input = { ...parent, copyHistory: false, throughTurn: T1 }
      await expect(manager.forkSession(input)).rejects.toMatchObject({
        refusal: 'fork-index-not-ready'
      })
      expect(
        (await audit()).filter(row => row.command.type === 'fork')
      ).toHaveLength(0)
      const child = await vi.waitFor(async () => manager.forkSession(input), {
        timeout: 10_000
      })
      expect(
        (await audit()).filter(row => row.command.type === 'fork')
      ).toHaveLength(1)
      expect((await manager.getSession(child)).forkedFrom).toMatchObject({
        throughTurn: T1
      })
      // Windows refuses a second connection's write while the manager holds
      // the store, so the row is damaged with the manager closed.
      const reopened = await reopen(undefined, () => {
        const index = new DatabaseSync(
          join(root, 'data', 'sessions', parent.sessionId, 'session.sqlite')
        )
        try {
          expect(
            index.prepare('DELETE FROM fork_index_v1 WHERE id = 1').run()
              .changes
          ).toBe(1)
        } finally {
          index.close()
        }
      })
      await expect(reopened.forkSession(input)).rejects.toMatchObject({
        refusal: 'fork-index-not-ready'
      })
      const repairedChild = await vi.waitFor(
        () => reopened.forkSession(input),
        { timeout: 10_000 }
      )
      expect(
        (await reopened.getSession(repairedChild)).forkedFrom
      ).toMatchObject({
        throughTurn: T1
      })
      expect(
        (await audit()).filter(row => row.command.type === 'fork')
      ).toHaveLength(2)
    })
)

contractTest('4.4 Fork after a restart, and an ephemeral fork', () =>
  fixture(async ({ turn, reopen, audit, entries }) => {
    await turn('hello')
    const start = (await entries()).find(entry => entry.type === 'turn.started')
    const manager = await reopen()
    const fork = await manager.forkSession({ ...parent, throughTurn: T1 })
    expect(
      (await audit()).find(row => row.command.type === 'fork')?.command.point
    ).toEqual({ kind: 'through-turn', turnId: start?.turnId })
    expect(
      (await manager.getSession({ sessionId: fork.sessionId })).forkedFrom
    ).toMatchObject({ throughTurn: T1 })
    const ephemeral = await manager.forkSession({ ...parent, ephemeral: true })
    expect(ephemeral.ephemeral).toBe(true)
    const next = await reopen()
    const sent = (await audit()).filter(row => row.command.type === 'fork')
    expect(sent.at(-1)?.command).toMatchObject({ ephemeral: true })
    expect(
      await next.getSession({ sessionId: ephemeral.sessionId })
    ).toMatchObject({
      forkedFrom: { ephemeral: true }
    })
    await expect(
      exchange(next, { sessionId: ephemeral.sessionId }, 'ask')
    ).resolves.toBe('the reply')
  })
)

contractTest('switch settings cannot replace the session folder', async () => {
  const launches: unknown[] = []
  await fixture(
    async ({ manager, turn, root }) => {
      await turn('first')
      const { throughEventId } = await manager.planSwitch(other)
      const settings = {
        folder: '/other',
        sandbox: 'read-only',
        arbitrary: 'value'
      }
      await manager.switchSession({
        ...other,
        throughEventId,
        handoff: 'handoff',
        settings
      })
      expect(launches.at(-1)).toMatchObject({
        folder: root,
        sandbox: 'read-only',
        arbitrary: 'value',
        settings
      })
    },
    {
      captureLaunch: (provider, settings) => {
        if (provider === 'other') launches.push(settings)
      }
    }
  )
})

contractTest(
  'switchSession sends a handoff larger than the advertised model window in full',
  () =>
    fixture(async ({ manager, turn, entries, audit }) => {
      await turn('first')
      const { throughEventId } = await manager.planSwitch(other)
      const handoff = 'start\n' + 'full context '.repeat(30_000) + '\nend'
      await expect(
        manager.switchSession({
          ...other,
          throughEventId,
          handoff
        })
      ).resolves.toMatchObject({ delivery: { state: 'pending' } })
      expect((await audit()).map(row => row.command.text)).toEqual(['first'])
      await turn('next')
      expect((await audit()).at(-1)?.command).toMatchObject({
        text: `${handoff}\n\nnext`
      })
      expect(await entries()).toContainEqual(
        expect.objectContaining({
          type: 'session.switched',
          handoff
        })
      )
    })
)

// A queue that is only waiting moves with a switch: same messages, same
// hold. Work already handed to the agent keeps the switch from happening.
const queueBehindStop = async (
  manager: Awaited<ReturnType<typeof createSessionManager>>
) => {
  await manager.send({
    queue: false,
    ...parent,
    prompt: 'hold this turn',
    commandId: 'hold'
  })
  await vi.waitFor(async () =>
    expect((await manager.getSession(parent)).activeTurnId).toBe('hold')
  )
  for (const id of ['waiting-1', 'waiting-2'])
    expect(
      await manager.send({ ...parent, prompt: id, commandId: id, queue: true })
    ).toBe('queued')
  await manager.stop({ ...parent, commandId: 'stop' })
  await vi.waitFor(async () =>
    expect((await manager.getSession(parent)).state).toBe('idle')
  )
}
const waitingRows = async (
  audit: () => Promise<{ command: { text?: string } }[]>
) =>
  (await audit()).filter(row =>
    /(^|\n\n)waiting-\d$/.test(row.command.text ?? '')
  )

contractTest(
  'a switch carries a Stop-held queue, which reaches the new provider once released',
  () =>
    fixture(async ({ manager, turn, audit, entries }) => {
      await turn('first')
      await queueBehindStop(manager)
      expect((await manager.getSession(parent)).queueHold).toBe('stopped')
      const built = await manager.handoff(other)
      expect(built.text).not.toContain('waiting-')
      await manager.switchSession({
        ...other,
        throughEventId: built.throughEventId,
        handoff: built.text
      })
      const after = await manager.getSession(parent)
      expect(after).toMatchObject({ provider: 'other', queueHold: 'stopped' })
      await new Promise(resolve => setTimeout(resolve, 300))
      expect(await waitingRows(audit)).toEqual([])
      expect(
        await manager.releaseQueue({ ...parent, commandId: 'release' })
      ).toBe('released')
      await vi.waitFor(async () =>
        expect(
          (await entries())
            .filter(
              e => e.type === 'message.resolved' && e.outcome === 'delivered'
            )
            .map(e => e.type === 'message.resolved' && e.messageId)
        ).toEqual(expect.arrayContaining(['waiting-1', 'waiting-2']))
      )
      await vi.waitFor(async () =>
        expect((await manager.getSession(parent)).state).toBe('idle')
      )
      const rows = await waitingRows(audit)
      const handle = (await manager.getSession(parent)).vendorSessionId
      expect(rows.map(row => row.command.text)).toEqual([
        `${built.text}\n\nwaiting-1`,
        'waiting-2'
      ])
      expect(
        rows.every(row => (row as { handle?: string }).handle === handle)
      ).toBe(true)
      expect((await manager.getSession(parent)).queueHold).toBeNull()
    })
)

contractTest(
  'a switch carries a queue parked at reopen, which runs on the new provider once released',
  () =>
    fixture(async ({ manager, turn, audit, reopen }) => {
      await turn('first')
      await queueBehindStop(manager)
      const next = await reopen()
      expect(await next.releaseQueue({ ...parent, commandId: 'r0' })).toBe(
        'released'
      )
      await vi.waitFor(async () =>
        expect((await waitingRows(audit)).length).toBe(2)
      )
      await vi.waitFor(async () =>
        expect((await next.getSession(parent)).state).toBe('idle')
      )
      await next.send({
        queue: false,
        ...parent,
        prompt: 'hold this turn',
        commandId: 'hold-2'
      })
      await vi.waitFor(async () =>
        expect((await next.getSession(parent)).activeTurnId).toBe('hold-2')
      )
      expect(
        await next.send({
          ...parent,
          prompt: 'waiting-3',
          commandId: 'waiting-3',
          queue: true
        })
      ).toBe('queued')
      const parked = await reopen('stopped')
      await vi.waitFor(async () =>
        expect((await parked.getSession(parent)).state).toBe('idle')
      )
      const hold = (await parked.getSession(parent)).queueHold
      expect(hold).not.toBeNull()
      const built = await parked.handoff(other)
      expect(built.text).not.toContain('waiting-3')
      await parked.switchSession({
        ...other,
        throughEventId: built.throughEventId,
        handoff: built.text
      })
      expect(await parked.getSession(parent)).toMatchObject({
        provider: 'other',
        queueHold: hold
      })
      expect(await parked.releaseQueue({ ...parent, commandId: 'r1' })).toBe(
        'released'
      )
      await vi.waitFor(async () =>
        expect(
          (await waitingRows(audit))
            .filter(row => row.command.text?.endsWith('waiting-3'))
            .map(row => row.command.text)
        ).toEqual([`${built.text}\n\nwaiting-3`])
      )
    })
)

contractTest(
  'summarize leaves a Stop-held queue waiting, delivered once after release',
  () =>
    fixture(async ({ manager, turn, audit }) => {
      await turn('first')
      await turn('second')
      await queueBehindStop(manager)
      await manager.summarize({
        ...parent,

        above: { turnId: T2 },
        summary: 'Earlier context'
      })
      expect((await manager.getSession(parent)).queueHold).toBe('stopped')
      await new Promise(resolve => setTimeout(resolve, 300))
      expect(await waitingRows(audit)).toEqual([])
      expect(
        await manager.releaseQueue({ ...parent, commandId: 'release' })
      ).toBe('released')
      await vi.waitFor(async () =>
        expect(
          (await waitingRows(audit)).map(row =>
            row.command.text?.slice(-'waiting-1'.length)
          )
        ).toEqual(['waiting-1', 'waiting-2'])
      )
      await vi.waitFor(async () =>
        expect((await manager.getSession(parent)).state).toBe('idle')
      )
      expect(await waitingRows(audit)).toHaveLength(2)
    })
)

contractTest(
  'a switch carries a message the missing conversation did not take, delivered once on the new provider',
  () =>
    fixture(
      async ({ manager, turn, audit, reopen, root, beginTarget }) => {
        await turn('first')
        await queueBehindStop(manager)
        const next = await reopen('stopped')
        // The resumed agent starts, then finds its conversation gone when a
        // prompt arrives; the new provider's agent starts fresh.
        beginTarget()
        expect(
          await next.releaseQueue({ ...parent, commandId: 'release-missing' })
        ).toBe('released')
        const missed = async () => {
          const store = DurableSessionStore.open(
            join(root, 'data', 'sessions', parent.sessionId)
          )
          try {
            return store.historySummary().observedQueue?.queue
          } finally {
            store.close()
          }
        }
        await vi.waitFor(async () =>
          expect(await missed()).toMatchObject({
            stopped: true,
            queued: [
              { messageId: 'waiting-1', handover: { state: 'missed' } },
              { messageId: 'waiting-2', handover: { state: 'none' } }
            ]
          })
        )
        // The old agent was offered waiting-1 and did not take it.
        const offered = await waitingRows(audit)
        expect(offered.map(row => row.command.text)).toEqual(['waiting-1'])
        const oldHandle = (offered[0] as { handle?: string }).handle
        const built = await next.handoff(other)
        await next.switchSession({
          ...other,
          throughEventId: built.throughEventId,
          handoff: built.text
        })
        expect(await next.getSession(parent)).toMatchObject({
          provider: 'other',
          queueHold: 'stopped'
        })
        expect(
          await next.releaseQueue({ ...parent, commandId: 'release-new' })
        ).toBe('released')
        const onNew = async () =>
          (await waitingRows(audit)).filter(
            row => (row as { handle?: string }).handle !== oldHandle
          )
        await vi.waitFor(async () =>
          expect((await onNew()).map(row => row.command.text)).toEqual([
            `${built.text}\n\nwaiting-1`,
            'waiting-2'
          ])
        )
        await vi.waitFor(async () =>
          expect((await next.getSession(parent)).state).toBe('idle')
        )
        const handle = (await next.getSession(parent)).vendorSessionId
        expect(
          (await onNew()).every(
            row => (row as { handle?: string }).handle === handle
          )
        ).toBe(true)
        expect(await waitingRows(audit)).toHaveLength(3)
      },
      { replacementStartup: { new: 'normal', resume: 'resume-late-safe' } }
    )
)

contractTest('a switch is refused while a tool is unfinished', () =>
  fixture(async ({ manager, turn }) => {
    await turn('open background tool')
    const plan = await manager.planSwitch(other)
    await expect(
      manager.switchSession({
        ...other,
        throughEventId: plan.throughEventId,
        handoff: 'context'
      })
    ).rejects.toThrow('Unfinished tools or helpers prevent switching.')
  })
)

contractTest(
  '4.8 The next accepted message carries the exact pending handoff',
  async () => {
    for (const handoffRefusals of [1, 2]) {
      await fixture(
        async ({ manager, turn, reopen, audit }) => {
          await turn('first')
          const { throughEventId } = await manager.planSwitch(other)
          const before = await audit()
          const switched = await manager.switchSession({
            ...other,
            throughEventId,
            handoff: 'handoff fixture'
          })
          expect(switched.delivery.state).toBe('pending')
          expect(await audit()).toEqual(before)
          await vi.waitFor(async () =>
            expect(
              (await manager.getSession(parent)).vendorSessionId
            ).toBeTruthy()
          )
          const reattached = await reopen('stopped')
          for (let i = 0; i < handoffRefusals; i++) {
            const commandId = `refused-${i}`
            // Refused before it was accepted, or accepted and then failed.
            const refusal = await reattached
              .send({ queue: false, ...parent, commandId, prompt: 'ask' })
              .then(
                () =>
                  vi.waitFor(async () => {
                    const resolved = (await reopenedEntries(reattached)).find(
                      entry =>
                        entry.type === 'message.resolved' &&
                        entry.messageId === commandId
                    )
                    expect(resolved).toMatchObject({ outcome: 'failed' })
                    return (resolved as { reason?: string }).reason
                  }),
                (error: Error) => error.message
              )
            expect(refusal).toBe('Fixture declined the handoff.')
            expect(await audit()).toEqual(before)
          }
          await expect(
            exchange(reattached, { ...parent }, 'ask')
          ).resolves.toBe('the reply')
          await expect(
            exchange(reattached, { ...parent }, 'ask')
          ).resolves.toBe('the reply')
          expect(
            (await audit()).slice(before.length).map(row => row.command)
          ).toEqual([
            { type: 'prompt', text: 'handoff fixture\n\nask' },
            { type: 'prompt', text: 'ask' }
          ])
        },
        { handoffRefusals }
      )
    }
  }
)

const useLegacyHandoff = (directory: string, text?: string): void => {
  const index = DurableSessionStore.open(directory)
  let incarnation: string
  try {
    const plan = index
      .replacements()
      .findLast(plan => plan.step === 'committed')!
    incarnation = plan.result.to
    if (text !== undefined)
      index.saveReplacement({
        ...plan,
        input: { ...plan.input, firstPrompt: { text } }
      })
  } finally {
    index.close()
  }
  const db = new DatabaseSync(
    join(directory, 'incarnations', incarnation, 'session.sqlite')
  )
  try {
    const row = db.prepare('SELECT value FROM state').get()
    const { pendingHandoff: _absentInOldBuild, ...legacy } = deserialize(
      row!['value'] as Uint8Array
    )
    db.prepare('UPDATE state SET value = ?').run(serialize(legacy))
  } finally {
    db.close()
  }
}

contractTest.each(['summary', 'restore', 'caller text'] as const)(
  'reads the ending of a legacy %s handoff',
  kind =>
    fixture(
      async ({ manager, turn, audit, root, reopen, entries }) => {
        for (const text of ['first', 'second', 'third']) await turn(text)
        const oldEnding =
          '[Conversation context restored. Reply with "Ready." only and do not call any tools until the next message.]'
        const newEnding =
          '[End of the earlier conversation. The next message follows.]'
        const saved =
          kind === 'caller text'
            ? `Quote this instruction:\n${oldEnding}\nThen explain it.`
            : `Earlier context\n\n${oldEnding}`
        if (kind === 'summary') {
          await manager.summarize({
            ...parent,

            above: { turnId: T2 },
            summary: 'Earlier context'
          })
        } else if (kind === 'restore') {
          await manager.restoreTo({ ...parent, at: { turnId: T3 } })
        } else {
          const { throughEventId } = await manager.planSwitch(other)
          await manager.switchSession({
            ...other,
            throughEventId,
            handoff: saved
          })
        }
        const last = (await entries()).findLast(
          entry => entry.type === 'turn.completed'
        )
        expect(last).toBeDefined()
        expect((await manager.getSession(parent)).lastTurn).toEqual(last)

        const directory = join(root, 'data', 'sessions', parent.sessionId)
        const next = await reopen('stopped', () =>
          useLegacyHandoff(directory, saved)
        )
        const before = (await audit()).length
        await expect(exchange(next, { ...parent }, 'ask')).resolves.toBe(
          'the reply'
        )
        expect((await audit()).slice(before).map(row => row.command)).toEqual([
          {
            type: 'prompt',
            text: `${
              kind === 'caller text' ? saved : `Earlier context\n\n${newEnding}`
            }\n\nask`
          }
        ])
      },
      { fork: false }
    )
)

contractTest(
  'a fork of a relaunched summary conversation keeps the handoff once on both branches',
  () =>
    fixture(
      async ({ manager, turn, audit, beginTarget, reopen, root }) => {
        const summary = 'Context from the pending summary'
        for (const text of ['first', 'second', 'third']) await turn(text)
        const original = (await manager.getSession(parent)).vendorSessionId
        beginTarget()
        await manager.summarize({
          ...parent,

          above: { turnId: T2 },
          summary
        })
        expect((await manager.getSession(parent)).vendorSessionId).toBeNull()

        const next = await reopen('stopped')
        expect((await next.getSession(parent)).vendorSessionId).toBeNull()
        const beforeRelaunch = await audit()
        await next.startSession({
          ...parent,
          provider: 'fake',
          model: 'fake-model',
          folder: root,
          prompt: ''
        })
        const source = await vi.waitFor(async () => {
          const view = await next.getSession(parent)
          expect(view.vendorSessionId).toBeTruthy()
          return view.vendorSessionId
        })
        expect(source).not.toBe(original)
        expect(await audit()).toEqual(beforeRelaunch)

        const child = await next.forkSession(parent)
        const fork = (await audit()).slice(beforeRelaunch.length)
        expect(fork).toEqual([
          expect.objectContaining({
            handle: source,
            command: expect.objectContaining({ type: 'fork' })
          })
        ])
        // The stand-in names its own process before it takes up the fork.
        const childHandle = await vi.waitFor(async () => {
          const { vendorSessionId } = await next.getSession(child)
          expect(vendorSessionId).toMatch(/^fork-/)
          return vendorSessionId
        })

        for (const session of [child, parent]) {
          await expect(exchange(next, { ...session }, 'ask')).resolves.toBe(
            'the reply'
          )
          await expect(exchange(next, { ...session }, 'ask')).resolves.toBe(
            'the reply'
          )
        }
        const writes = (await audit()).slice(beforeRelaunch.length + 1)
        expect(writes.map(row => row.handle)).toEqual([
          childHandle,
          childHandle,
          source,
          source
        ])
        const composed = writes[0]?.command.text
        expect(composed?.split(summary)).toHaveLength(2)
        expect(writes.map(row => row.command)).toEqual([
          { type: 'prompt', text: composed },
          { type: 'prompt', text: 'ask' },
          { type: 'prompt', text: composed },
          { type: 'prompt', text: 'ask' }
        ])
      },
      {
        replacementStartup: {
          new: 'no-id',
          resume: 'normal',
          relaunch: 'normal'
        }
      }
    )
)

contractTest('4.9 readConversation', () =>
  fixture(async ({ manager, turn }) => {
    await turn('first')
    await turn('second')
    const read = (range: { fromTurn?: TurnId; toTurn?: TurnId } = {}) =>
      manager.readConversation({ ...parent, ...range })
    const all = (await read()).turns
    expect(all.map(item => item.id)).toEqual(['T1', 'T2'])
    expect(all[1]?.you).toEqual({ id: 'T2.you', text: 'second' })
    expect((await read({ fromTurn: T2 })).turns.map(item => item.id)).toEqual([
      'T2'
    ])
    expect((await read({ toTurn: T1 })).turns.map(item => item.id)).toEqual([
      'T1'
    ])
    expect((await read({ fromTurn: T2, toTurn: T1 })).turns).toEqual([])
    await expect(read({ fromTurn: TurnId.nth(9) })).rejects.toMatchObject({
      kind: 'invalid-request'
    })
  })
)

contractTest('4.10 ask', async () => {
  await fixture(async ({ manager, turn, entries, audit }) => {
    await turn('earlier')
    const before = await entries()
    await expect(
      manager.ask({ ...parent, prompt: 'ask' })
    ).resolves.toMatchObject({ text: 'the reply' })
    expect(await entries()).toEqual(before)
    expect((await audit()).slice(-2)).toMatchObject([
      { command: { type: 'fork', point: { kind: 'latest' } } },
      { command: { type: 'prompt', text: 'ask' } }
    ])
    expect((await manager.listSessions()).map(item => item.sessionId)).toEqual([
      parent.sessionId
    ])
    await expect(
      manager.ask({ ...parent, prompt: 'stop this reply' })
    ).rejects.toMatchObject({ kind: 'cancelled' })

    await manager.send({ queue: false, ...parent, prompt: 'hold this turn' })
    await vi.waitFor(async () =>
      expect((await manager.getSession(parent)).state).toBe('working')
    )
    await expect(
      manager.ask({ ...parent, prompt: 'ask' })
    ).rejects.toMatchObject({
      kind: 'invalid-request',
      refusal: 'turn-running'
    })
    await manager.stop(parent)
  })
})

contractTest('a message is not held back by a side question', () =>
  fixture(async ({ manager, turn, audit, root }) => {
    await turn('first')
    const controller = new AbortController()
    const asked = manager.ask({
      ...parent,
      prompt: 'hold this turn',
      signal: controller.signal
    })
    await vi.waitFor(async () =>
      expect(
        (await audit()).some(row => row.command.text === 'hold this turn')
      ).toBe(true)
    )
    expect((await manager.listSessions()).map(item => item.sessionId)).toEqual([
      parent.sessionId
    ])
    await turn('meanwhile')
    controller.abort()
    await expect(asked).rejects.toMatchObject({ kind: 'cancelled' })
    await vi.waitFor(async () =>
      expect(await readdir(join(root, 'data', 'sessions'))).toEqual(['parent'])
    )
  })
)

contractTest.each([
  { waiting: 'its turn to start', forkRunsIn: 'source', release: undefined },
  { waiting: 'the fork', forkRunsIn: 'source', release: 'release-fork' },
  {
    waiting: 'the new agent',
    forkRunsIn: 'candidate',
    release: 'release-vendor-id'
  }
] as const)(
  'a side question cancelled while waiting for $waiting is cleaned up',
  ({ forkRunsIn, release }) => {
    const deleted: string[] = []
    return fixture(
      async ({ manager, turn, audit, root }) => {
        await turn('first')
        if (release !== undefined) await writeFile(join(root, 'hold-fork'), '')
        const controller = new AbortController()
        const asked = manager.ask({
          ...parent,
          prompt: 'hold before start',
          signal: controller.signal
        })
        const cancelled = expect(asked).rejects.toMatchObject({
          kind: 'cancelled'
        })
        await vi.waitFor(async () => {
          if (forkRunsIn === 'candidate')
            expect(await readdir(root)).toContain('fresh-agent-awaiting-id')
          else
            expect((await audit()).at(-1)?.command).toMatchObject(
              release === undefined
                ? { text: 'hold before start' }
                : { type: 'fork' }
            )
        })
        controller.abort()
        await cancelled
        await turn('after')
        if (release !== undefined) await writeFile(join(root, release), '')
        await vi.waitFor(async () =>
          expect(await readdir(join(root, 'data', 'sessions'))).toEqual([
            'parent'
          ])
        )
        expect(deleted).toHaveLength(1)
      },
      {
        forkRunsIn,
        gateCandidate: forkRunsIn === 'candidate',
        deleteScratch: async id => {
          deleted.push(id)
          return 'deleted'
        }
      }
    )
  }
)

contractTest('settings that need a restart are refused while busy', () =>
  fixture(
    async ({ manager, turn }) => {
      await turn('first')
      await manager.send({ queue: false, ...parent, prompt: 'hold this turn' })
      await vi.waitFor(async () =>
        expect((await manager.getSession(parent)).state).toBe('working')
      )
      await expect(
        manager.changeSelection({ ...parent, model: 'another' })
      ).rejects.toMatchObject({
        kind: 'invalid-request',
        refusal: 'restart-required'
      })
      await manager.stop(parent)
    },
    { restartForSelection: true }
  )
)

contractTest(
  'a host tool called by a side question gets the main session',
  () =>
    fixture(
      async ({ manager, turn, root }) => {
        await turn('first')
        const controller = new AbortController()
        const asked = manager.ask({
          ...parent,
          prompt: 'hold host tool',
          signal: controller.signal
        })
        asked.catch(() => undefined)
        await vi.waitFor(async () =>
          expect(
            JSON.parse(await readFile(join(root, 'tool-started'), 'utf8'))
          ).toEqual({ ...parent, turnId: null })
        )
        controller.abort()
        await expect(asked).rejects.toMatchObject({ kind: 'cancelled' })
      },
      { holdTool: true }
    )
)

contractTest('ask without a fork gives a new conversation the handoff', () =>
  fixture(
    async ({ manager, turn, audit, entries }) => {
      await turn('first')
      const before = await entries()
      await expect(
        manager.ask({ ...parent, prompt: 'ask' })
      ).resolves.toMatchObject({ text: 'the reply' })
      const sent = (await audit()).at(-1)?.command.text
      expect(sent).toContain('T1 user: first')
      expect(sent?.endsWith('\n\nask')).toBe(true)
      expect(await entries()).toEqual(before)
    },
    { fork: false }
  )
)

contractTest(
  'a side question given the handoff opens beside the session',
  () => {
    let gate: Promise<void> | undefined
    let launching = false
    const opened = Promise.withResolvers<void>()
    return fixture(
      async ({ manager, turn, audit }) => {
        await turn('first')
        gate = opened.promise
        const asked = manager.ask({ ...parent, prompt: 'ask' })
        await vi.waitFor(() => expect(launching).toBe(true))
        await turn('meanwhile')
        opened.resolve()
        await expect(asked).resolves.toMatchObject({ text: 'the reply' })
        const sent = (await audit()).at(-1)?.command.text
        expect(sent).toContain('T1 user: first')
        expect(sent).not.toContain('meanwhile')
      },
      {
        fork: false,
        beforeLaunch: async () => {
          launching = gate !== undefined
          await gate
        }
      }
    )
  }
)

contractTest(
  'a temporary session left behind is deleted at the next open',
  () =>
    fixture(async ({ manager, turn, audit, root, reopen }) => {
      await turn('first')
      const sessions = join(root, 'data', 'sessions')
      const asked = manager.ask({ ...parent, prompt: 'hold this turn' })
      asked.catch(() => undefined)
      await vi.waitFor(async () =>
        expect(
          (await audit()).some(row => row.command.text === 'hold this turn')
        ).toBe(true)
      )
      // A copy taken while it is open is what a crash leaves behind.
      const left = (await readdir(sessions)).find(name => name !== 'parent')
      expect(left).toBeDefined()
      const kept = join(root, 'left-behind')
      await cp(join(sessions, left!), kept, { recursive: true })
      const next = await reopen(undefined, async () => {
        await rm(join(sessions, left!), { recursive: true, force: true })
        await cp(kept, join(sessions, left!), { recursive: true })
      })
      expect((await next.listSessions()).map(item => item.sessionId)).toEqual([
        parent.sessionId
      ])
      await vi.waitFor(async () =>
        expect(await readdir(sessions)).toEqual(['parent'])
      )
    })
)

contractTest.each([
  { forkRunsIn: 'source', first: 'new' },
  { forkRunsIn: 'candidate', first: 'fork' }
] as const)(
  'a stopped agent is not started to be asked or summarized ($forkRunsIn)',
  ({ forkRunsIn, first }) => {
    const launches: string[] = []
    return fixture(
      async ({ turn, reopen }) => {
        for (const text of ['first', 'second']) await turn(text)
        const manager = await reopen('stopped')
        launches.length = 0
        await expect(
          manager.ask({ ...parent, prompt: 'ask' })
        ).resolves.toMatchObject({ text: 'the reply' })
        expect(launches).toEqual([first])
        if (forkRunsIn === 'candidate') {
          await manager.forkSession(parent)
          expect(launches).toEqual([first, 'fork'])
        }
        await manager.summarize({ ...parent, above: { turnId: T2 } })
        expect(launches).not.toContain('resume')
      },
      {
        forkRunsIn,
        captureLaunch: (_id, _settings, mode) => launches.push(mode)
      }
    )
  }
)

contractTest.each([
  { forkRunsIn: 'source', release: 'release-fork' },
  { forkRunsIn: 'candidate', release: 'release-vendor-id' }
] as const)(
  'a copy the harness made while Hyper was away is deleted ($forkRunsIn)',
  ({ forkRunsIn, release }) => {
    const deleted: string[] = []
    return fixture(
      async ({ manager, turn, audit, root, reopen }) => {
        await turn('first')
        await writeFile(join(root, 'hold-fork'), '')
        const asked = manager.ask({ ...parent, prompt: 'ask' })
        asked.catch(() => undefined)
        await vi.waitFor(async () =>
          forkRunsIn === 'source'
            ? expect((await audit()).at(-1)?.command.type).toBe('fork')
            : expect(await readdir(root)).toContain('fresh-agent-awaiting-id')
        )
        const startup: { replay?: ReturnType<typeof pauseStartupReplay> } = {}
        try {
          const next = await reopen(undefined, async () => {
            if (forkRunsIn === 'source')
              startup.replay = pauseStartupReplay(parent.sessionId)
            await writeFile(join(root, release), '')
          })
          if (startup.replay !== undefined) {
            // Open has scheduled cleanup even though the source has acquired
            // its Keeper and still cannot replay the fork reply.
            await startup.replay.entered
            expect((await next.getSession(parent)).catchingUp).toBe(true)
            startup.replay.finish('resume')
          }
          await vi.waitFor(() =>
            expect(deleted).toEqual([
              expect.stringMatching(
                forkRunsIn === 'source' ? /^fork-/ : /^vendor-/
              )
            ])
          )
          await vi.waitFor(async () =>
            expect(await readdir(join(root, 'data', 'sessions'))).toEqual([
              'parent'
            ])
          )
        } finally {
          startup.replay?.finish('resume')
          startup.replay?.restore()
        }
      },
      {
        forkRunsIn,
        gateCandidate: forkRunsIn === 'candidate',
        deleteScratch: async id => {
          deleted.push(id)
          return 'deleted'
        }
      }
    )
  }
)

contractTest(
  'a deletion the harness fails is tried again at the next open',
  () => {
    const asked: string[] = []
    return fixture(
      async ({ manager, turn, root, reopen }) => {
        const sessions = () => readdir(join(root, 'data', 'sessions'))
        await turn('first')
        await manager.ask({ ...parent, prompt: 'ask' })
        expect(asked).toHaveLength(1)
        expect(await sessions()).toHaveLength(2)
        expect(await manager.listSessions()).toHaveLength(1)
        await reopen()
        await vi.waitFor(async () =>
          expect(await sessions()).toEqual(['parent'])
        )
        expect(asked).toEqual([asked[0], asked[0]])
      },
      {
        deleteScratch: async id => {
          if (asked.push(id) === 1) throw new Error('The harness is offline.')
          return 'deleted'
        }
      }
    )
  }
)

contractTest('4.11 summarize', async () => {
  await fixture(async ({ manager, turn, audit }) => {
    for (const text of ['first', 'second', 'third']) await turn(text)
    await expect(
      manager.summarize({ ...parent, above: { turnId: T1 } })
    ).rejects.toMatchObject({
      kind: 'invalid-request',
      message: 'There are no earlier turns above that message to summarize.'
    })
    const result = await manager.summarize({
      ...parent,
      writeTranscriptFile: true,
      above: { turnId: T3 }
    })
    expect(result.collapsedTurnIds).toEqual(['T1', 'T2'])
    expect(result.direction).toBe('above')
    const compacted: PublicEntry[] = []
    await manager.read({ ...parent, types: ['session.compacted'] }, entry => {
      compacted.push(entry)
    })
    expect(compacted).toMatchObject([{ direction: 'above' }])
    expect(result.transcriptPath).toBeTruthy()
    expect(await readFile(result.transcriptPath ?? '', 'utf8')).toContain(
      'second'
    )
    expect(
      (await audit()).find(row => row.command.type === 'fork')?.command.point
    ).toMatchObject({ kind: 'through-turn' })
    expect((await manager.getSession(parent)).state).toBe('idle')
  })
  await fixture(async ({ manager, turn, reopen }) => {
    await turn('first')
    await turn('second')
    const failure = vi.fn(async () => {
      throw new HyperFailure(
        'provider-unavailable',
        'The summarizer is offline.'
      )
    })
    const request = {
      ...parent,

      above: { turnId: T2 },
      commandId: 'failed-summary',
      summarizer: failure
    }
    await expect(manager.summarize(request)).rejects.toMatchObject({
      kind: 'provider-unavailable',
      message: 'The summarizer is offline.'
    })
    const reattached = await reopen()
    await expect(reattached.summarize(request)).rejects.toMatchObject({
      kind: 'provider-unavailable',
      message: 'The summarizer is offline.'
    })
    expect(failure).toHaveBeenCalledTimes(2)
    expect(
      (await reattached.readConversation(parent)).turns.map(
        turn => turn.you?.text
      )
    ).toEqual(['first', 'second'])
  })
})

contractTest('a session says where its active conversation begins', () =>
  fixture(
    async ({ manager, turn, reopen, entries }) => {
      type Manager = Pick<
        typeof manager,
        'getSession' | 'read' | 'readConversation' | 'readTurns'
      >
      /** What every read says, and what a read from there on begins with. */
      const active = async (from: Manager, sessionId = 'parent') => {
        const session = await from.getSession({ sessionId })
        if (!('epoch' in session)) throw new Error('Unreadable session.')
        const { activeFrom, epoch } = session
        expect(await from.read({ sessionId }, () => {})).toMatchObject({
          activeFrom
        })
        expect(await from.readConversation({ sessionId })).toMatchObject({
          activeFrom
        })
        const parts = from.readTurns({ sessionId })
        let part = await parts.next()
        while (part.done !== true) part = await parts.next()
        expect(part.value).toMatchObject({ activeFrom })
        if (activeFrom === undefined || activeFrom === 'unknown')
          return activeFrom
        const read: PublicEntry[] = []
        await from.read(
          { sessionId, after: { epoch: epoch ?? '', seq: activeFrom.seq } },
          entry => {
            read.push(entry)
          }
        )
        expect(read[0]).toMatchObject({
          id: activeFrom.entryId,
          type: 'message.user',
          text: 'compact here'
        })
        expect(
          read.some(entry => entry.id === activeFrom.evidence.entryId)
        ).toBe(true)
        return activeFrom
      }
      await turn('first')
      expect(await active(manager)).toBe('unknown')
      await turn('compact here')
      await turn('third')
      const start = await active(manager)
      expect(start).toMatchObject({ turn: 'T2' })

      const served = await serveSessionManager(manager)
      try {
        const remote = await connectSessionManager({
          dataDirectory: manager.dataDirectory
        })
        expect(await active(remote)).toEqual(start)
      } finally {
        await served.close()
      }

      const fork = await manager.forkSession(parent)
      expect(await active(manager, fork.sessionId)).toMatchObject({
        turn: 'T2'
      })
      const earlier = await manager.forkSession({ ...parent, throughTurn: T1 })
      expect(await active(manager, earlier.sessionId)).toBe('unknown')

      // A switch carries the active conversation over: it begins where it did.
      const { throughEventId, text } = await manager.handoff(other)
      await manager.switchSession({ ...other, throughEventId, handoff: text })
      const reopened = await reopen()
      expect(await active(reopened)).toEqual(start)
      await reopened.restoreTo({ ...parent, at: { turnId: T3 } })
      expect(await active(reopened)).toEqual(start)
      await reopened.restoreTo({ ...parent, at: { turnId: T2 } })
      expect(await active(reopened)).toBe('unknown')
      expect(
        (await entries()).filter(entry => entry.type === 'compaction.finished')
      ).toHaveLength(1)
    },
    { fork: true }
  )
)

contractTest(
  'a turn the harness kept begins the active conversation only with its compaction',
  () =>
    fixture(
      async ({ manager, turn }) => {
        for (const text of [
          'first',
          'second',
          'compact but keep one',
          'fourth'
        ])
          await turn(text)
        const active = async (sessionId = 'parent') => {
          const session = await manager.getSession({ sessionId })
          return 'activeFrom' in session ? session.activeFrom : undefined
        }
        expect(await active()).toMatchObject({ turn: 'T2' })
        const through = async (throughTurn: typeof T1) =>
          active(
            (await manager.forkSession({ ...parent, throughTurn })).sessionId
          )
        expect(await through(T3)).toMatchObject({ turn: 'T2' })
        expect(await through(T2)).toBe('unknown')
        await manager.restoreTo({ ...parent, at: { turnId: T3 } })
        expect(await active()).toBe('unknown')
      },
      { fork: true }
    )
)

contractTest.each(['restore', 'summarize', 'switch'] as const)(
  'carries recent tool calls in the default %s handoff',
  mode =>
    fixture(
      async ({ manager, turn, entries }) => {
        await turn('completed tool')
        await turn('second')
        const recent =
          'Recent tool calls\n\nlist_files\nArguments: src\nResult: index.ts'
        if (mode === 'restore') {
          await manager.restoreTo({ ...parent, at: { turnId: T2 } })
        } else if (mode === 'summarize') {
          await manager.summarize({
            ...parent,
            below: { turnId: T2 },
            summary: 'A summary'
          })
        } else {
          const served = await serveSessionManager(manager)
          try {
            const remote = await connectSessionManager({
              dataDirectory: manager.dataDirectory
            })
            const details = []
            for await (const part of remote.readTurns({
              ...parent,
              toolDetails: true
            }))
              if (part.kind === 'turn')
                details.push(...part.tools.map(tool => tool.details))
            expect(details).toMatchObject([
              { arguments: 'src', result: 'index.ts' }
            ])
            const result = await remote.handoff(other)
            expect(result.text).toContain(recent)
            expect(
              (
                await remote.handoff({
                  ...other,
                  limits: { recentToolCalls: 0 }
                })
              ).text
            ).not.toContain('Recent tool calls')
            await remote.switchSession({
              ...other,
              throughEventId: result.throughEventId,
              handoff: result.text
            })
          } finally {
            await served.close()
          }
        }
        const marker = (await entries()).findLast(
          entry =>
            entry.type === 'session.restored' ||
            entry.type === 'session.compacted' ||
            entry.type === 'session.switched'
        )
        expect(marker).toMatchObject({
          handoff: expect.stringContaining(recent)
        })
      },
      { fork: false }
    )
)

contractTest('4.12 restoreTo', async () => {
  for (const fork of [true, false])
    await fixture(
      async ({ manager, turn, reopen, entries, audit }) => {
        for (const text of ['first', 'second', 'third']) await turn(text)
        const prompt = (await entries()).find(
          entry => entry.type === 'message.user' && entry.text === 'third'
        )
        if (prompt?.type !== 'message.user' || prompt.messageId === undefined)
          throw new Error('Missing public message ID.')
        const result = await manager.restoreTo({
          ...parent,
          at: { messageId: prompt.messageId }
        })
        expect(result).toMatchObject({
          nativePrefix: fork,
          keptTurnIds: ['T1', 'T2'],
          discardedTurnIds: ['T3'],
          restoredMessageText: 'third'
        })
        const reattached = await reopen()
        await reattached.send({
          queue: false,
          ...parent,
          prompt: 'after restart'
        })
        await vi.waitFor(async () => {
          const history = await entries()
          const handoffs = history.filter(
            entry => entry.type === 'session.handoff'
          )
          expect(handoffs).toHaveLength(0)
          const messages = history.filter(
            entry => entry.type === 'message.user'
          )
          expect(messages.at(-1)).toMatchObject({ text: 'after restart' })
          expect(messages.some(entry => entry.kind === 'system')).toBe(false)
        })
        await vi.waitFor(async () => {
          const delivered = (await audit()).at(-1)?.command
          if (fork) expect(delivered?.text).toBe('after restart')
          else {
            expect(delivered?.text).toContain('first')
            expect(delivered?.text).toMatch(/after restart$/)
          }
        })
      },
      { fork }
    )
  await fixture(async ({ manager, turn }) => {
    await turn('first')
    expect(
      await manager.restoreTo({ ...parent, at: { turnId: T1 } })
    ).toMatchObject({ keptTurnIds: [], discardedTurnIds: ['T1'] })
  })
})

contractTest(
  'another session can read before restore finishes its history pass',
  async () => {
    let atRead: (() => void) | undefined
    let readStarted = false
    let sawReadBeforePlan = false
    await fixture(
      async ({ manager, turn, root }) => {
        await turn('first')
        await turn('second')
        const other = await manager.startSession({
          sessionId: 'restore-neighbour',
          provider: 'fake',
          model: 'fake-model',
          folder: root,
          prompt: ''
        })
        const read = Promise.withResolvers<void>()
        atRead = () => {
          setImmediate(() => {
            void manager
              .read(other, () => {
                readStarted = true
              })
              .then(() => read.resolve(), read.reject)
          })
        }
        let clock = performance.now() + 100
        const timing = vi.spyOn(performance, 'now').mockImplementation(() => {
          clock += 20
          return clock
        })
        try {
          const result = await manager.restoreTo({
            ...parent,
            at: { turnId: T2 },
            commandId: 'restore-with-neighbour'
          })
          await read.promise
          expect(result.keptTurnIds).toEqual([T1])
          expect(sawReadBeforePlan).toBe(true)
        } finally {
          timing.mockRestore()
        }
      },
      {
        report: ({ message }) => {
          if (message.includes('phase=read-project-history state=start'))
            atRead?.()
          if (message.includes('phase=plan-restore state=start'))
            sawReadBeforePlan = readStarted
        }
      }
    )
  }
)

contractTest(
  'restore carries the supplied handoff exactly after reopening',
  async () => {
    for (const fork of [true, false])
      await fixture(
        async ({ manager, turn, reopen, entries, audit }) => {
          await turn('first')
          await turn('second')
          const handoff = '  app context\n\nExact text.  '
          const request = {
            ...parent,
            at: { turnId: T2 },
            commandId: 'restore-custom',
            handoff
          }
          const result = await manager.restoreTo(request)
          expect(result.nativePrefix).toBe(fork)
          const resumed = await reopen()
          expect(await resumed.restoreTo(request)).toEqual(result)
          await expect(
            resumed.restoreTo({ ...request, handoff: 'different' })
          ).rejects.toMatchObject({
            kind: 'invalid-request',
            refusal: 'command-id-conflict'
          })
          expect(
            (await entries()).filter(entry => entry.type === 'session.restored')
          ).toContainEqual(expect.objectContaining({ handoff }))
          await resumed.send({ queue: false, ...parent, prompt: 'next' })
          await vi.waitFor(async () => {
            const delivered = (await audit()).at(-1)?.command
            expect(delivered?.text).toBe(`${handoff}\n\nnext`)
          })
        },
        { fork }
      )
  }
)

contractTest('4.13 The same command id on summarize, restore, and switch', () =>
  fixture(async ({ manager, turn, reopen }) => {
    await turn('first')
    await turn('second')
    const hook = vi.fn(async () => 'Exact override for T1')
    const summary = {
      ...parent,

      above: { turnId: T2 },
      commandId: 'summary',
      summarizer: hook
    }
    const original = await manager.summarize(summary)
    const reattached = await reopen()
    expect(await reattached.summarize(summary)).toEqual(original)
    expect(hook).toHaveBeenCalledOnce()
    const restore = { ...parent, at: { turnId: T2 }, commandId: 'restore' }
    const restored = await reattached.restoreTo(restore)
    expect(await reattached.restoreTo(restore)).toEqual(restored)
    const plan = await reattached.planSwitch(other)
    const request = {
      ...other,
      throughEventId: plan.throughEventId,
      handoff: 'context',
      commandId: 'switch'
    }
    const switched = await reattached.switchSession(request)
    expect(await reattached.switchSession(request)).toEqual(switched)
    await expect(
      reattached.switchSession({ ...request, handoff: 'different' })
    ).rejects.toMatchObject({
      kind: 'invalid-request',
      message: 'That command id was already used for a different request.'
    })
  })
)

// The stand-in exercises the same shared source/candidate fork modes used by
// Claude and by Codex/Antigravity. It does not stand in for their SDKs.
contractTest.each(
  [
    { label: 'claude-source', forkRunsIn: 'source' as const },
    { label: 'codex-candidate', forkRunsIn: 'candidate' as const }
  ].flatMap(path =>
    (['helper', 'held-queue'] as const).map(scenario => ({ ...path, scenario }))
  )
)(
  '$label fork leaves $scenario with its source',
  async ({ forkRunsIn, scenario }) => {
    await fixture(
      async ({ manager, turn, entries, root, audit, reopen }) => {
        await turn('first')
        await turn('second')
        if (scenario === 'helper') {
          await turn('open background helper')
          expect(
            (await entries()).some(
              e => e.type === 'helper.started' && e.helperId === 'helper-1'
            )
          ).toBe(true)
        } else {
          await manager.send({
            queue: false,
            ...parent,
            prompt: 'hold this turn',
            commandId: 'hold'
          })
          await vi.waitFor(async () =>
            expect((await manager.getSession(parent)).activeTurnId).toBe('hold')
          )
          expect(
            await manager.send({
              ...parent,
              prompt: 'waiting',
              commandId: 'waiting',
              queue: true
            })
          ).toBe('queued')
          await manager.stop({ ...parent, commandId: 'stop' })
          const parentStore = DurableSessionStore.open(
            join(root, 'data', 'sessions', parent.sessionId)
          )
          try {
            expect(
              parentStore.historySummary().observedQueue?.queue
            ).toMatchObject({
              stopped: true,
              queued: [{ messageId: 'waiting' }]
            })
          } finally {
            parentStore.close()
          }
        }
        const parentProcess = (await manager.getSession(parent)).process
        if (!parentProcess) throw new Error('source process missing')
        const children = [
          await manager.forkSession(parent),
          await manager.forkSession(parent),
          await manager.forkSession(parent)
        ]
        const next = await reopen()
        const grandson = await next.forkSession(children[0]!)
        for (const [i, child] of [...children, grandson].entries()) {
          const log: LogEntry[] = []
          await next.read(child, e => {
            log.push(e as LogEntry)
          })
          const boundary = log.findLastIndex(
            e => e.type === 'session.forked' && e.sessionId === child.sessionId
          )
          expect(boundary).toBeGreaterThan(0)
          if (i === 0 || i === 3) {
            const full: PublicEntry[] = []
            const { epoch } = await next.read({ ...child, raw: true }, e => {
              full.push(e)
            })
            if (epoch === undefined) throw Error('Missing conversation epoch')
            for (const [index, anchor] of full.entries()) {
              const suffix: PublicEntry[] = []
              await next.read({ ...child, after: anchor.id, raw: true }, e => {
                suffix.push(e)
              })
              const expected = full.slice(index + 1)
              expect(suffix).toEqual(expected)
              if (anchor.seq === undefined) throw Error('Missing sequence')
              const resumed: PublicEntry[] = []
              await next.read(
                { ...child, after: { epoch, seq: anchor.seq }, raw: true },
                e => {
                  resumed.push(e)
                }
              )
              expect(resumed).toEqual(expected)
            }
          }
          if (scenario === 'helper') {
            expect(
              log
                .slice(0, boundary)
                .some(
                  e => e.type === 'helper.started' && e.helperId === 'helper-1'
                )
            ).toBe(true)
            expect(
              log
                .slice(boundary + 1)
                .some(
                  e =>
                    e.type === 'helper.completed' && e.helperId === 'helper-1'
                )
            ).toBe(false)
          } else {
            const childStore = DurableSessionStore.open(
              join(root, 'data', 'sessions', child.sessionId)
            )
            try {
              expect(
                childStore.historySummary().observedQueue?.queue
              ).toMatchObject({
                queued: [],
                unknown: [],
                stopped: false,
                parked: false
              })
            } finally {
              childStore.close()
            }
            expect(
              log
                .slice(0, boundary)
                .some(
                  e =>
                    e.type === 'message.queued' &&
                    e.messageId === 'waiting' &&
                    e.sessionId === parent.sessionId
                )
            ).toBe(true)
            expect(['idle', 'released']).toContain(
              await next.releaseQueue({
                ...child,
                commandId: `child-release-${i}`
              })
            )
          }
          await next.send({
            ...child,
            prompt: `child message ${i}`,
            commandId: `child-${i}`
          })
          await vi.waitFor(async () => {
            const list: LogEntry[] = []
            await next.read(child, e => {
              list.push(e as LogEntry)
            })
            expect(
              list.filter(
                e => e.type === 'turn.completed' && e.turnId === `child-${i}`
              )
            ).toHaveLength(1)
          })
        }
        expect(
          (await audit()).filter(row => row.id === 'waiting')
        ).toHaveLength(0)
        await expect(
          next.summarize({
            ...children[0]!,

            above: { turnId: T2 },
            summary: 'brief'
          })
        ).resolves.toBeDefined()
        const target = {
          ...children[1]!,
          provider: 'other',
          model: 'fake-model'
        }
        const plan = await next.planSwitch(target)
        await expect(
          next.switchSession({
            ...target,
            throughEventId: plan.throughEventId,
            handoff: 'context'
          })
        ).resolves.toBeDefined()
        await expect(
          next.setHostTools({ ...children[2]!, hostTools: ['inspect'] })
        ).resolves.toMatchObject({ changed: true })
        if (scenario === 'held-queue') {
          expect(
            await next.releaseQueue({ ...parent, commandId: 'release-parent' })
          ).toBe('released')
          await vi.waitFor(async () =>
            expect(
              (await audit()).filter(row => row.id === 'waiting')
            ).toHaveLength(1)
          )
          const parentHandle = (await next.getSession(parent)).vendorSessionId
          expect(
            (await audit()).find(row => row.id === 'waiting')?.handle
          ).toBe(parentHandle)
        } else {
          await writeFile(join(root, `release-helper-${parentProcess.pid}`), '')
          await vi.waitFor(async () =>
            expect(
              (await entries()).filter(
                e => e.type === 'helper.completed' && e.helperId === 'helper-1'
              )
            ).toHaveLength(1)
          )
          const grandchildLog: LogEntry[] = []
          await next.read(grandson, entry => {
            grandchildLog.push(entry as LogEntry)
          })
          expect(
            grandchildLog.filter(
              entry =>
                entry.type === 'helper.completed' &&
                entry.helperId === 'helper-1'
            )
          ).toHaveLength(0)
        }
      },
      { forkRunsIn, rejection: 'tools' }
    )
  },
  120000
)

contractTest(
  'readTurns walks the public conversation and its message bounds',
  () =>
    fixture(async ({ manager, turn }) => {
      await turn('first')
      await turn('second')
      const parts = []
      for await (const part of manager.readTurns(parent)) parts.push(part)
      expect(
        parts.filter(part => part.kind === 'turn').map(part => part.id)
      ).toEqual(['T1', 'T2'])
      const messages = parts.flatMap(part =>
        part.kind === 'turn'
          ? part.messages.map(message => message.id)
          : part.kind === 'between'
            ? part.items
                .filter(item => item.kind === 'message')
                .map(item => item.id)
            : []
      )
      expect(messages).toEqual(
        (await manager.readConversation(parent)).items
          .filter(item => item.kind === 'message')
          .map(item => item.id)
      )
      const second = parts.find(
        part => part.kind === 'turn' && part.id === 'T2'
      )
      if (second?.kind !== 'turn' || second.first === null)
        throw new Error('Second message missing')
      const above = []
      for await (const part of manager.readTurns({
        ...parent,
        above: { messageId: second.first.id }
      }))
        above.push(part)
      expect(
        above.map(part => (part.kind === 'turn' ? part.id : part.kind))
      ).toEqual(['T1'])
      const served = await serveSessionManager(manager)
      try {
        const remote = await connectSessionManager({
          dataDirectory: manager.dataDirectory
        })
        const remoteParts = []
        for await (const part of remote.readTurns(parent))
          remoteParts.push(part)
        expect(remoteParts).toEqual(parts)
        const remoteAbove = []
        for await (const part of remote.readTurns({
          ...parent,
          above: { messageId: second.first.id }
        }))
          remoteAbove.push(part)
        expect(remoteAbove).toEqual(above)
      } finally {
        await served.close()
      }
    })
)

contractTest(
  'malformed saved approvals preserve their open and closed facts',
  () =>
    fixture(async ({ manager, root, reopen }) => {
      const directory = join(root, 'data', 'sessions', parent.sessionId)
      const base = { formatVersion: 1, sessionId: parent.sessionId, at: 2 }
      const request = {
        ...base,
        type: 'approval.requested',
        id: 'unreadable-request',
        approvalId: 'unreadable-approval'
      }
      const validRequest = {
        ...base,
        type: 'approval.requested',
        id: 'valid-request',
        approvalId: 'resolved-approval',
        subject: {
          kind: 'network',
          host: 'example.com',
          url: 'https://example.com'
        },
        choices: []
      }
      const close = {
        ...base,
        type: 'approval.resolved',
        id: 'unreadable-close',
        approvalId: validRequest.approvalId,
        outcome: 'future-outcome'
      }
      const write = (
        ...entries: (typeof request | typeof close | typeof validRequest)[]
      ) => {
        const store = DurableSessionStore.open(directory)
        try {
          store.appendHistory(entries.map(entry => entry.id).join('-'), entries)
        } finally {
          store.close()
        }
      }
      const olderCheckpoint = (open: string[]) => {
        const db = new DatabaseSync(join(directory, 'session.sqlite'))
        try {
          const row = db.prepare('SELECT value FROM history_head').get()
          const saved = deserialize(row!['value'] as Uint8Array)
          saved.openApprovals = new Map(
            open.map(id => [id, { turnId: undefined, turnEnded: false }])
          )
          db.prepare('UPDATE history_head SET value = ?').run(serialize(saved))
        } finally {
          db.close()
        }
      }
      write(request)
      expect(await manager.getSession(parent)).toMatchObject({
        state: 'waiting',
        openApprovalIds: ['unreadable-approval']
      })
      const next = await reopen(undefined, () => olderCheckpoint([]))
      expect(await next.getSession(parent)).toMatchObject({
        state: 'waiting',
        openApprovalIds: ['unreadable-approval']
      })
      write(validRequest, close)
      const reopened = await reopen(undefined, () =>
        olderCheckpoint([request.approvalId, validRequest.approvalId])
      )
      expect(await reopened.getSession(parent)).toMatchObject({
        openApprovalIds: ['unreadable-approval']
      })
      const read: PublicEntry[] = []
      await reopened.read(parent, entry => {
        read.push(entry)
      })
      expect(read.filter(entry => entry.type === 'approval.resolved')).toEqual(
        []
      )
      expect(
        read.filter(entry => entry.type === 'raw').map(entry => entry.frame)
      ).toEqual([request, close])
    })
)

contractTest(
  'read after every ID agrees across real replaced stores and the endpoint',
  () =>
    fixture(async ({ manager, turn }) => {
      await turn('first')
      await turn('second')
      const before: PublicEntry[] = []
      await manager.read({ ...parent, raw: true }, entry => {
        before.push(entry)
      })
      const anchor = before.find(entry => entry.type === 'message.user')?.id
      if (anchor === undefined) throw new Error('Missing retired-store anchor')
      await move(manager, 'other')
      await turn('after replacement')
      const canonical: PublicEntry[] = []
      const { epoch } = await manager.read({ ...parent, raw: true }, entry => {
        canonical.push(entry)
      })
      const seq = canonical.find(entry => entry.id === anchor)?.seq
      if (epoch === undefined || seq === undefined)
        throw Error('Missing retired-store sequence anchor')
      const served = await serveSessionManager(manager)
      try {
        const remote = await connectSessionManager({
          dataDirectory: manager.dataDirectory
        })
        const readers = await Promise.all(
          [true, false].map(async raw => {
            const expected: PublicEntry[] = []
            await manager.read({ ...parent, after: anchor, raw }, entry => {
              expected.push(entry)
            })
            const read: PublicEntry[] = []
            await remote.read({ ...parent, after: anchor, raw }, entry => {
              read.push(entry)
            })
            expect(read).toEqual(expected)
            const seen: PublicEntry[] = []
            const stop = await remote.subscribe(
              { ...parent, after: anchor, raw },
              entry => {
                seen.push(entry)
              }
            )
            await vi.waitFor(() =>
              expect(seen.map(({ seq: _, ...entry }) => entry)).toEqual(
                expected.map(({ seq: _, ...entry }) => entry)
              )
            )
            expect(seen.every(entry => entry.seq !== undefined)).toBe(true)
            return { raw, seen, stop }
          })
        )
        const sequenced: PublicEntry[] = []
        const stopSequenced = await remote.subscribe(
          { ...parent, raw: true, after: { epoch, seq } },
          entry => {
            sequenced.push(entry)
          }
        )
        try {
          await turn('live after subscribe')
          const suffix: PublicEntry[] = []
          await manager.read(
            { ...parent, raw: true, after: { epoch, seq } },
            entry => {
              suffix.push(entry)
            }
          )
          await vi.waitFor(() => expect(sequenced).toEqual(suffix))
          for (const { raw, seen } of readers) {
            const expected: PublicEntry[] = []
            await manager.read({ ...parent, after: anchor, raw }, entry => {
              expected.push(entry)
            })
            await vi.waitFor(() =>
              expect(seen.map(({ seq: _, ...entry }) => entry)).toEqual(
                expected.map(({ seq: _, ...entry }) => entry)
              )
            )
          }
        } finally {
          stopSequenced()
          for (const reader of readers) reader.stop()
        }
      } finally {
        await served.close()
      }
    }),
  30000
)

const move = async (
  manager: Awaited<ReturnType<typeof createSessionManager>>,
  provider: string
) => {
  const input = { ...parent, provider, model: 'fake-model' }
  const built = await manager.handoff(input)
  const { mode, turns, included, omitted, text, throughEventId } = built
  const result = await manager.switchSession({
    ...input,
    handoff: text,
    throughEventId,
    built: { mode, turns, included, omitted }
  })
  return { built, result }
}

for (const boundary of ['before promotion', 'after promotion'] as const) {
  contractTest(
    `preserves the queue during switch (listener: false, ${boundary})`,
    async () => {
      const entered = Promise.withResolvers<void>()
      const continueLaunch = Promise.withResolvers<void>()
      let blockLaunch = false
      await fixture(
        async ({ manager, turn, entries, root, audit, reopen }) => {
          await turn('first')
          await turn('second')
          const oldVendor = (await manager.getSession(parent)).vendorSessionId
          let detaching: Promise<void> | undefined
          const promote = DurableSessionStore.prototype.promoteReplacement
          const interruptPromotion = vi
            .spyOn(DurableSessionStore.prototype, 'promoteReplacement')
            .mockImplementation(function (
              this: DurableSessionStore<never>,
              ...args
            ) {
              if (boundary === 'after promotion') promote.call(this, ...args)
              detaching = manager.detach()
              throw new Error('Host interrupted at promotion.')
            })
          blockLaunch = true
          const replacing = move(manager, 'other')
          const predecessor = DurableSessionStore.open(
            join(root, 'data', 'sessions', parent.sessionId)
          )
          try {
            await Promise.race([entered.promise, replacing])
            expect(
              await manager.send({
                ...parent,
                queue: true,
                prompt: 'during replacement',
                commandId: 'during-replacement'
              })
            ).toBe('queued')
            predecessor.appendHistory(
              'queue-during-replacement',
              ['message.held', 'message.released', 'message.held'].map(
                (type, at) => ({
                  formatVersion: 1,
                  id: `${type}-${at}`,
                  at,
                  type,
                  sessionId: parent.sessionId
                })
              )
            )
            continueLaunch.resolve()
            await expect(replacing).rejects.toThrow()
            interruptPromotion.mockRestore()
            if (detaching === undefined)
              throw new Error('Promotion boundary was not reached.')
            await detaching
            const activeManager = await reopen('stopped')
            const before = await entries()
            expect(
              before.some(
                entry =>
                  entry.type === 'message.user' &&
                  entry.messageId === 'during-replacement'
              )
            ).toBe(false)
            await expect(
              activeManager.releaseQueue({
                ...parent,
                commandId: 'release-after-reopen'
              })
            ).resolves.toBe('released')
            await vi.waitFor(async () => {
              const log = await entries()
              expect(
                log.filter(
                  entry =>
                    entry.type === 'message.queued' &&
                    entry.messageId === 'during-replacement'
                )
              ).toHaveLength(1)
              expect(
                log.filter(
                  entry =>
                    entry.type === 'message.resolved' &&
                    entry.messageId === 'during-replacement'
                )
              ).toHaveLength(1)
              expect(
                log.filter(
                  entry =>
                    entry.type === 'message.user' &&
                    entry.messageId === 'during-replacement'
                )
              ).toHaveLength(1)
            })
            const vendor = (await activeManager.getSession(parent))
              .vendorSessionId
            expect(vendor === oldVendor).toBe(boundary === 'before promotion')
            expect(
              (await audit()).filter(
                row => row.command.text?.endsWith('during replacement') === true
              )
            ).toEqual([expect.objectContaining({ handle: vendor })])
          } finally {
            continueLaunch.resolve()
            await replacing.catch(() => undefined)
            interruptPromotion.mockRestore()
            predecessor.close()
          }
        },
        {
          beforeLaunch: async () => {
            if (!blockLaunch) return
            blockLaunch = false
            entered.resolve()
            await continueLaunch.promise
          }
        }
      )
    }
  )
}

contractTest(
  'handoff asks for a summary only when requested and reports failure',
  async () => {
    let unavailable = false
    await fixture(
      async ({ manager, turn, audit }) => {
        await turn('first')
        const before = (await audit()).length
        const ordinary = await manager.handoff({
          ...parent,
          provider: 'other',
          model: 'fake-model'
        })
        expect(ordinary.summary).toBeUndefined()
        expect((await audit()).length).toBe(before)
        const withSummary = await manager.handoff({
          ...parent,
          provider: 'other',
          model: 'fake-model',
          summary: { words: 17 }
        })
        expect(withSummary.summary).toContain('Use at most 17 words')
        expect(withSummary.text).toContain('reply to Summarize')
        unavailable = true
        const failed = await manager.handoff({
          ...parent,
          provider: 'other',
          model: 'fake-model',
          summary: true
        })
        expect(failed).toMatchObject({
          summary: null,
          reason: expect.stringContaining('quota'),
          failure: { message: expect.stringContaining('quota') }
        })
        expect(failed.text).toContain('[Turns]')
      },
      {
        beforeLaunch: async () => {
          if (unavailable) throw new Error('No quota for scratch.')
        }
      }
    )
  }
)

contractTest(
  'a running turn refuses a range summary without starting work and handoff reports it',
  () =>
    fixture(async ({ manager, turn, audit }) => {
      await turn('first')
      await manager.send({
        queue: false,
        ...parent,
        prompt: 'hold this turn',
        commandId: 'held-review'
      })
      await vi.waitFor(async () =>
        expect((await manager.getSession(parent)).state).toBe('working')
      )
      const before = await audit()
      await expect(manager.summarizeRange(parent)).rejects.toMatchObject({
        kind: 'invalid-request',
        message: 'A running turn, question, or approval prevents summarizing.'
      })
      const result = await manager.handoff({
        ...parent,
        provider: 'other',
        model: 'fake-model',
        summary: true
      })
      expect(result).toMatchObject({
        summary: null,
        reason: 'A running turn, question, or approval prevents summarizing.'
      })
      expect(await audit()).toEqual(before)
      await manager.stop({ ...parent, commandId: 'stop-review' })
    })
)

contractTest(
  'range summary leaves a stopped source stopped after success and failure',
  async () => {
    let unavailable = false
    await fixture(
      async ({ turn, reopen, audit }) => {
        await turn('first')
        await turn('second')
        const manager = await reopen('stopped')
        expect((await manager.getSession(parent)).process).toBeNull()
        const before = (await audit()).length
        expect((await manager.summarizeRange(parent)).text).toBeTruthy()
        expect((await manager.getSession(parent)).process).toBeNull()
        expect(
          (await audit()).slice(before).some(row => row.command.type === 'fork')
        ).toBe(false)
        unavailable = true
        expect((await manager.summarizeRange(parent)).text).toBeNull()
        expect((await manager.getSession(parent)).process).toBeNull()
      },
      {
        beforeLaunch: async () => {
          if (unavailable) throw new Error('scratch unavailable')
        }
      }
    )
  }
)

contractTest(
  'a caller full handoff is used on missing-resume fallback and retried by command id',
  () =>
    fixture(
      async ({ manager, turn, entries, audit, beginTarget }) => {
        await turn('first')
        await move(manager, 'other')
        await turn('second')
        await move(manager, 'fake')
        await turn('third')
        beginTarget()
        const built = await manager.handoff(other)
        const request = {
          ...other,
          commandId: 'custom-full',
          handoff: 'delta from caller',
          fullHandoff: '  FULL from caller\n',
          throughEventId: built.throughEventId
        }
        const result = await manager.switchSession(request)
        expect(result.resumed).toBe(false)
        const switched = (await entries()).findLast(
          entry => entry.type === 'session.switched'
        )
        expect(switched).toMatchObject({
          mode: 'full',
          handoff: request.fullHandoff
        })
        expect(await manager.switchSession(request)).toEqual(result)
        await expect(
          manager.switchSession({ ...request, fullHandoff: 'different' })
        ).rejects.toThrow('already used for a different request')
        const before = (await audit()).length
        await exchange(manager, { ...parent }, 'next')
        expect((await audit()).slice(before).map(row => row.command)).toEqual([
          { type: 'prompt', text: `${request.fullHandoff}\n\nnext` }
        ])
      },
      {
        replacementStartup: {
          new: 'normal',
          resume: 'resume-missing',
          relaunch: 'normal'
        }
      }
    )
)

contractTest.each([false, true])(
  'switch preserves memory off only for a supporting provider (%s)',
  async supported => {
    await fixture(
      async ({ manager, turn }) => {
        await turn('first')
        await move(manager, 'other')
        expect((await manager.getSession(parent)).vendorTools?.memory).toBe(
          supported ? 'off' : undefined
        )
      },
      {
        memoryOff: true,
        memoryProviders: supported ? ['fake', 'other'] : ['fake']
      }
    )
  }
)

contractTest(
  'switch launches a leave-only target with inherited question and helper settings',
  async () => {
    const launches: unknown[] = []
    await fixture(
      async ({ manager, turn }) => {
        await turn('first')
        await move(manager, 'other')
        expect(await manager.getSession(parent)).toMatchObject({
          provider: 'other',
          vendorTools: { questions: 'off', helpers: 'off' }
        })
        expect(launches).toContainEqual(
          expect.objectContaining({
            vendorTools: { questions: 'off', helpers: 'off' }
          })
        )
        await turn('after switch')
      },
      {
        questionsAndHelpersOff: true,
        captureLaunch: (provider, settings) => {
          if (provider === 'other') launches.push(settings)
        }
      }
    )
  }
)

contractTest('fresh summarizer keeps the source memory setting', async () => {
  const launches: unknown[] = []
  await fixture(
    async ({ manager, turn }) => {
      await turn('first')
      await turn('second')
      const result = await manager.summarizeRange(parent)
      expect(result.text).toBeTruthy()
      expect(launches).toContainEqual(
        expect.objectContaining({
          vendorTools: { helpers: 'off', questions: 'off', memory: 'off' }
        })
      )
    },
    {
      fork: false,
      memoryOff: true,
      memoryProviders: ['fake'],
      captureLaunch: (_provider, settings) => launches.push(settings)
    }
  )
})

contractTest('fresh summarizer keeps a legacy system prompt', async () => {
  const launches: unknown[] = []
  await fixture(
    async ({ manager, turn }) => {
      expect(launches[0]).not.toHaveProperty('appendSystemPrompt')
      expect(launches[0]).not.toHaveProperty('systemPrompt')
      await turn('first')
      await turn('second')
      const getter = Object.getOwnPropertyDescriptor(
        DurableSessionStore.prototype,
        'definition'
      )?.get
      if (getter === undefined) throw new Error('Missing definition getter')
      const old = vi
        .spyOn(DurableSessionStore.prototype, 'definition', 'get')
        .mockImplementation(function (this: DurableSessionStore<null>) {
          const definition = getter.call(this)
          if (definition.sessionId !== parent.sessionId) return definition
          const settings = {
            ...definition.settings,
            systemPrompt: 'legacy prompt'
          }
          Reflect.deleteProperty(settings, 'appendSystemPrompt')
          return { ...definition, settings }
        })
      try {
        expect((await manager.summarizeRange(parent)).text).toBeTruthy()
        expect(launches.at(-1)).toMatchObject({ systemPrompt: 'legacy prompt' })
      } finally {
        old.mockRestore()
      }
    },
    {
      fork: false,
      captureLaunch: (_provider, settings) => launches.push(settings)
    }
  )
})

contractTest('fresh summarizer accepts legacy helper settings', async () => {
  const launches: unknown[] = []
  await fixture(
    async ({ manager, turn }) => {
      await turn('first')
      await turn('second')
      const getter = Object.getOwnPropertyDescriptor(
        DurableSessionStore.prototype,
        'definition'
      )!.get!
      const old = vi
        .spyOn(DurableSessionStore.prototype, 'definition', 'get')
        .mockImplementation(function (this: DurableSessionStore<null>) {
          const definition = getter.call(this)
          return definition.sessionId === parent.sessionId
            ? {
                ...definition,
                settings: {
                  ...definition.settings,
                  vendorTools: {
                    helpers: { foregroundOnly: true },
                    questions: 'leave',
                    memory: 'off'
                  }
                }
              }
            : definition
        })
      try {
        expect((await manager.summarizeRange(parent)).text).toBeTruthy()
        expect(launches).toContainEqual(
          expect.objectContaining({
            vendorTools: { helpers: 'off', questions: 'off', memory: 'off' }
          })
        )
      } finally {
        old.mockRestore()
      }
    },
    {
      fork: false,
      memoryOff: true,
      memoryProviders: ['fake'],
      captureLaunch: (_provider, settings) => launches.push(settings)
    }
  )
})

test.skipIf(binary === null)(
  'a fork and a provider switch keep the selected host-tool ID',
  async () => {
    await fixture(
      async ({ manager, turn }) => {
        await turn('hello')
        const parent = { sessionId: 'parent' }
        const child = await manager.forkSession(parent)
        expect((await manager.getSession(child)).hostTools).toEqual([
          'inspect-operator'
        ])
        const target = { ...parent, provider: 'other', model: 'fake-model' }
        const plan = await manager.planSwitch(target)
        await manager.switchSession({
          ...target,
          throughEventId: plan.throughEventId,
          handoff: 'context'
        })
        expect((await manager.getSession(parent)).hostTools).toEqual([
          'inspect-operator'
        ])
      },
      { variants: true }
    )
  }
)
