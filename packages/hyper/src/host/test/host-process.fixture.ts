import { registerHooks } from 'node:module'
import { join } from 'node:path'
import type { StartInput } from '../../providers/contract.js'

// The integration invokes TypeScript directly with Node's type stripping.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      specifier.startsWith('.') &&
      specifier.endsWith('.js') &&
      !context.parentURL?.includes('/node_modules/')
    ) {
      return nextResolve(`${specifier.slice(0, -3)}.ts`, context)
    }
    return nextResolve(specifier, context)
  }
})

const { testAgentEnvironment } = await import('../../test/temp-root.js')
const { createKeeperHost } = await import('../host.js')
const { fakeProvider } = await import('../../test/fake-provider.js')
const { stdio, stdioChannel } = await import('../../test/fake-keeper.js')
const [directory, socketRoot, keeperBinary, role, expectedSession] =
  process.argv.slice(2)
if (!directory || !socketRoot || !keeperBinary || !role)
  throw new Error('Missing fixture arguments.')

const script = `
  const { existsSync } = require('node:fs');
  const { createInterface } = require('node:readline');
  const say = frame => process.stdout.write(JSON.stringify(frame) + '\\n');
  if (process.argv[5] !== 'candidate') say({ type: 'vendor-session', handle: 'conversation' });
  createInterface({ input: process.stdin }).on('line', line => {
    const { id, text, resume } = JSON.parse(line);
    if (text === 'exit') process.exit(0);
    if (text === 'steer') {
      say({ type: 'steer-result', id });
      const wait = setInterval(() => {
        if (!existsSync(process.argv[3])) return;
        clearInterval(wait);
        say({ type: 'steer-delivered', id });
      }, 15);
      return;
    }
    if (text === 'fork') return say({ type: 'fork-result', id, handle: 'forked' });
    if (text === 'native-fork') {
      if (id === 'refuse') return say({ type: 'problem' });
      const wait = setInterval(() => {
        if (!existsSync(process.argv[4])) return;
        clearInterval(wait);
        say({ type: 'vendor-session', handle: 'candidate-forked-' + id });
      }, 15);
      return;
    }
    if (text === 'native-resume') {
      const wait = setInterval(() => {
        if (!existsSync(process.argv[2])) return;
        clearInterval(wait);
        if (resume === 'forked') say({ type: 'vendor-session', handle: resume });
        say({ type: 'resume-status', status: ['conversation', 'forked'].includes(resume) ? 'confirmed' : 'missing' });
      }, 15);
      return;
    }
    say({ type: 'start', turn: id, commandId: id });
    if (text === 'trim-padding') say({ type: 'padding', text: 'x'.repeat(1_150_000) });
    say({ type: 'event', item: id + '-first', text });
    const end = () => say({ type: 'end', turn: id, settled: true });
    if (text !== 'before' && text !== 'trim-block') return end();
    const wait = setInterval(() => {
      if (!existsSync(text === 'trim-block' ? process.argv[1] + '-trim' : process.argv[1])) return;
      clearInterval(wait);
      say({ type: 'event', item: id + '-second', text: 'during' });
      end();
    }, 15);
  });
`
const bundle = fakeProvider()
bundle.deleteScratch = async ({ vendorSessionId, preserveUsage }) => {
  if (vendorSessionId !== 'forked') throw new Error('Wrong scratch target.')
  await preserveUsage([])
  return 'deleted'
}
bundle.agent.launchSpec = ({ settings }) => ({
  command: process.execPath,
  args: [
    '-e',
    script,
    join(directory, 'continue'),
    join(directory, 'resume-go'),
    join(directory, 'steer-go'),
    join(directory, 'fork-go'),
    settings['candidate'] === true ? 'candidate' : 'standard'
  ],
  cwd: directory,
  channels: [{ id: stdioChannel, type: 'stdio' }],
  env: testAgentEnvironment()
})
bundle.agent.driver.encode = (_state, command, id) =>
  command.type === 'prompt' ||
  command.type === 'fork' ||
  command.type === 'steer'
    ? [
        {
          connection: stdio,
          bytes: Buffer.from(
            JSON.stringify({
              id,
              text: command.type === 'prompt' ? command.text : command.type
            }) + '\n'
          )
        }
      ]
    : []

const waitForIdle = async (
  sessionId: Awaited<ReturnType<typeof host.createSession>>
) => {
  // No limit of its own: the test's wait for this step's announcement bounds it.
  while (!host.sessionSnapshot({ sessionId }).idle)
    await new Promise(resolve => setTimeout(resolve, 20))
}

const announce = (message: object): void => {
  process.send?.(message)
}
const version = (name: string): typeof bundle => ({
  ...bundle,
  support: {
    ...bundle.support,
    fork: { latest: true, throughTurn: true, ephemeral: false }
  },
  agent: {
    ...bundle.agent,
    takeoverVersion: Number(name.slice(1)),
    turnEnd: { ...bundle.agent.turnEnd, bodyVersion: Number(name.slice(1)) },
    forkRunsIn: role.startsWith('candidate') ? 'candidate' : 'source',
    fold: {
      ...bundle.agent.fold,
      initial(input: StartInput<null>) {
        announce({
          type: 'fold',
          bundle: name,
          sessionId: input.sessionId,
          mode: input.mode
        })
        if (input.mode === 'fork') {
          const initial = bundle.agent.fold.initial({
            nodeBinary: process.execPath,
            mode: 'new',
            folder: input.folder,
            sessionId: input.sessionId,
            incarnation: input.incarnation,
            settings: input.settings,
            tools: input.tools
          })
          return {
            ...initial,
            out: [
              {
                type: 'send' as const,
                actionId: 'native-fork',
                connection: stdio,
                bytes: Buffer.from(
                  JSON.stringify({
                    text: 'native-fork',
                    id:
                      input.point.kind === 'latest'
                        ? 'latest'
                        : input.point.turnId
                  }) + '\n'
                )
              }
            ]
          }
        }
        const initial = bundle.agent.fold.initial(input)
        if (input.mode !== 'resume') return initial
        return {
          ...initial,
          out: [
            ...initial.out,
            {
              type: 'send' as const,
              actionId: 'native-resume',
              connection: stdio,
              bytes: Buffer.from(
                JSON.stringify({
                  text: 'native-resume',
                  resume: input.resume.vendorSessionId
                }) + '\n'
              )
            }
          ]
        }
      }
    }
  }
})
const providers = [
  version(role === 'a' ? 'v1' : role === 'pinned' ? 'v3' : 'v2')
]
if (role.startsWith('public-')) {
  const { createSessionManagerForKeeper } = await import(
    '../../manager/index.js'
  )
  const { publicReplayDisplay } = await import(
    './public-replay.fixture-provider.js'
  )
  const provider = publicReplayDisplay(bundle, role === 'public-dead-agent')
  const manager = await createSessionManagerForKeeper({
    nodeBinary: process.execPath,
    dataDirectory: directory,
    socketRoot,
    keeperBinary,
    providers: [provider]
  })
  const session = await manager.startSession({
    sessionId: 'public-replay',
    provider: provider.id,
    model: 'fake-model',
    folder: directory,
    commandId: 'first',
    prompt: 'before'
  })
  const deadAgent = role === 'public-dead-agent'
  const waitForStart = async (session: { sessionId: string }) => {
    const started = Promise.withResolvers<void>()
    const unsubscribe = await manager.subscribe(
      { ...session, after: null },
      entry => {
        if (entry.type === (deadAgent ? 'usage' : 'turn.started'))
          started.resolve()
      }
    )
    await started.promise
    unsubscribe()
  }
  await waitForStart(session)
  for (const id of deadAgent
    ? ['z-public-companion-a', 'z-public-companion-b']
    : ['z-public-companion-a']) {
    const companion = await manager.startSession({
      sessionId: id,
      provider: provider.id,
      model: 'fake-model',
      folder: directory,
      commandId: 'companion',
      prompt: 'trim-block'
    })
    await waitForStart(companion)
  }
  if (!deadAgent) {
    await manager.send({
      ...session,
      commandId: 'waiting',
      prompt: 'report',
      queue: true
    })
  }
  if (role !== 'public-kill') await manager.detach()
  await new Promise<void>((resolve, reject) => {
    process.send?.({ type: 'public-ready', ...session }, error =>
      error === null ? resolve() : reject(error)
    )
  })
  if (role === 'public-kill')
    await new Promise(resolve => process.once('disconnect', resolve))
  process.exit(0)
}
const host = createKeeperHost({
  nodeBinary: process.execPath,
  directory,
  socketRoot,
  keeperBinary,
  providers,
  onExited(sessionId, exit) {
    announce({ type: 'exited', sessionId, code: exit.code })
  },
  onLive(sessionId, foldedDurableSeq) {
    announce({ type: 'live', sessionId, foldedDurableSeq })
  },
  onCommit(sessionId, batch) {
    for (const { event } of batch.display) {
      if (event.type === 'message.user')
        announce({ type: 'message', sessionId, event })
      else announce({ type: 'event', sessionId, text: event['text'] })
    }
    if (batch.display.some(({ event }) => event['text'] === 'observer-throws'))
      throw new Error('Consumer observer failed.')
    for (const end of batch.ends)
      announce({ type: 'settled', turnId: end.turnId })
  }
})
const attached = await host.attach({ lockTimeoutMs: 3_000 })
if (attached.failed.length > 0 || attached.lockHeldBy !== undefined)
  throw new Error(JSON.stringify(attached))
const sessionId =
  role === 'a' || role === 'trim'
    ? await host.createSession({
        providerId: bundle.id,
        settings: { folder: directory },
        declaredTools: { hash: 'empty', tools: [] }
      })
    : (attached.attached[0] ??
      (expectedSession as
        | import('../../events/values.js').SessionId
        | undefined))
if (sessionId === undefined) throw new Error('No attached session.')
announce({
  type: 'ready',
  sessionId,
  child: host.sessionSnapshot({ sessionId }).child
})
if (role === 'a') {
  await host.send({
    sessionId,
    id: 'first',
    command: { type: 'prompt', text: 'before' }
  })
} else if (role === 'b') {
  await host.send({
    sessionId,
    id: 'second',
    command: { type: 'prompt', text: 'after' }
  })
}
process.on('message', async message => {
  if (message === 'release') {
    await host.release()
    process.disconnect?.()
  } else if (message === 'release-held-queue') {
    host.releaseHeldQueue(sessionId)
  } else if (message === 'steer') {
    const result = await host.send({
      sessionId,
      id: 'steer',
      messageId: 'public-steer',
      queued: true,
      command: {
        type: 'steer',
        text: 'steer text',
        metadata: { note: 'private context' }
      }
    })
    announce({ type: 'steer', result })
  } else if (message === 'queue-release') {
    const release = host.release()
    const input = {
      sessionId,
      id: 'released-first',
      messageId: 'public-first',
      command: { type: 'prompt' as const, text: 'released-first' }
    }
    const result = await host.send(input)
    const duplicate = await host.send(input)
    await host.send({
      ...input,
      id: 'released-next',
      messageId: 'public-next',
      command: { type: 'prompt', text: 'released-next' }
    })
    await release
    announce({ type: 'queued-on-release', result, duplicate })
    process.disconnect?.()
  } else if (message === 'append-release') {
    const release = host.release()
    const input = {
      sessionId,
      operationId: 'queue-release',
      entries: [{ type: 'message.queued', messageId: 'queued' }]
    }
    host.appendHistory(input)
    const result = host.appendHistory(input)
    await release
    announce({ type: 'appended', result })
    process.disconnect?.()
  } else if (message === 'versions') {
    announce({ type: 'versions', versions: await host.versionsInUse() })
  } else if (message === 'restart') {
    announce({
      type: 'restart',
      result: await host.restartAgent({ sessionId })
    })
  } else if (message === 'candidate-refuse' || message === 'candidate-start') {
    const operationId = message
    const snapshot = host.sessionSnapshot({ sessionId })
    const result = await host.replaceConversation({
      sessionId,
      operationId,
      expected: snapshot.expected,
      target: {
        providerId: bundle.id,
        settings: { candidate: true, folder: directory },
        declaredTools: { hash: 'empty', tools: [] }
      },
      mode: {
        kind: 'fork',
        point: {
          kind: 'through-turn',
          turnId: message === 'candidate-refuse' ? 'refuse' : 'keep'
        }
      },
      historyChange: { type: message }
    })
    announce({ type: message, result })
  } else if (message === 'candidate-continue') {
    const result = await host.continueConversationReplacement({
      sessionId,
      operationId: 'candidate-start'
    })
    announce({ type: message, result })
  } else if (message === 'replace') {
    const history = host.readHistory({ sessionId })
    const expected = {
      incarnation: history.entries.at(-1)!.incarnation,
      historyRevision: history.historyRevision
    }
    const fork = await host.forkConversation({
      sessionId,
      operationId: 'fork-operation',
      expected,
      point: { kind: 'through-turn', turnId: 'second' }
    })
    announce({ type: 'fork', result: fork })
    const updated = host.readHistory({ sessionId })
    const input = {
      sessionId,
      operationId: 'replace-operation',
      expected: { ...expected, historyRevision: updated.historyRevision },
      mode: { kind: 'fresh' as const },
      firstPrompt: { text: 'handoff' },
      historyChange: { type: 'fixture-change' }
    }
    const result = await host.replaceConversation(input)
    const newExpected = host.sessionSnapshot({ sessionId }).expected
    const duplicate = await host.replaceConversation({
      ...input,
      expected: newExpected
    })
    announce({
      type: 'replace',
      result,
      duplicate,
      history: host.readHistory({ sessionId })
    })
  } else if (message === 'seed') {
    const history = host.readHistory({ sessionId })
    const selected = history.entries.find(
      entry =>
        entry.type === 'batch' &&
        entry.batch.display.some(item => item.event['text'] === 'before')
    )
    if (selected?.type !== 'batch') throw new Error('Missing seed origin.')
    const args = {
      sessionId: 'fork-child' as typeof sessionId,
      operationId: 'create-fork-operation',
      providerId: bundle.id,
      settings: { folder: directory },
      declaredTools: { hash: 'empty', tools: [] },
      scratch: { sourceSessionId: sessionId, operationId: 'claimed-scratch' },
      start: {
        kind: 'fork' as const,
        point: { kind: 'through-turn' as const, turnId: 'first' },
        sourceSessionId: sessionId,
        expected: {
          incarnation: history.definition.incarnation,
          historyRevision: history.historyRevision
        }
      },
      seedHistory: {
        sourceSessionId: sessionId,
        through: {
          ...selected.cursor,
          eventIndex: selected.batch.display.findIndex(
            item => item.event['text'] === 'before'
          )
        },
        marker: { type: 'forked' }
      }
    }
    let stale: string | undefined
    try {
      await host.createSession({
        ...args,
        start: {
          ...args.start,
          expected: { ...args.start.expected, historyRevision: -1 }
        }
      })
    } catch (error) {
      if (
        error instanceof Error &&
        'code' in error &&
        typeof error.code === 'string'
      )
        stale = error.code
      else throw error
    }
    const child = await host.createSession(args)
    const duplicate = await host.createSession(args)
    announce({
      type: 'seed',
      stale,
      child,
      duplicate,
      history: host.readHistory({ sessionId: child })
    })
    const parent = await host.deleteScratch({
      scratchId: sessionId,
      operationId: 'claimed-scratch'
    })
    const wrongOwner = await host.deleteScratch({
      scratchId: child,
      operationId: 'wrong-operation'
    })
    for (let attempt = 0; attempt < 100; attempt++) {
      if (
        host.sessionSnapshot({ sessionId: child }).resume?.vendorSessionId ===
        'forked'
      )
        break
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    const deletedVendor = await host.deleteScratch({
      scratchId: child,
      operationId: 'claimed-scratch'
    })
    const repeatedVendor = await host.deleteScratch({
      scratchId: child,
      operationId: 'claimed-scratch'
    })
    const deleted = await host.deleteSession({ sessionId: child })
    const repeated = await host.deleteSession({ sessionId: child })
    announce({
      type: 'deleted-seed',
      deleted,
      repeated,
      parent,
      wrongOwner,
      deletedVendor,
      repeatedVendor
    })
  } else if (message === 'trim-run') {
    for (let turn = 0; turn < 24; turn++) {
      const result = await host.send({
        sessionId,
        id: `trim-${turn}`,
        command: { type: 'prompt', text: 'trim-padding' },
        idleOnly: true
      })
      if (result.turnId !== `trim-${turn}`)
        throw new Error(JSON.stringify(result))
      await waitForIdle(sessionId)
    }
    announce({ type: 'trim-run', sessionId })
  } else if (message === 'trim-block') {
    const result = await host.send({
      sessionId,
      id: 'trim-block',
      command: { type: 'prompt', text: 'trim-block' },
      idleOnly: true
    })
    announce({ type: 'trim-block', sessionId, result })
  } else if (message === 'ask') {
    const result = await host.send({
      sessionId,
      id: 'ask',
      messageId: 'public-ask',
      command: { type: 'prompt', text: 'ask' },
      idleOnly: true
    })
    announce({ type: 'ask', result })
  } else if (message === 'stop') {
    announce({ type: 'stop', result: await host.stopAgent({ sessionId }) })
  } else if (
    message === 'continue' ||
    message === 'observer-throws' ||
    message === 'exit'
  ) {
    await host.send({
      sessionId,
      id: message,
      command: { type: 'prompt', text: message }
    })
  }
})
