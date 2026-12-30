import { fileURLToPath } from 'node:url'
import { publicReplayDisplay } from '../../host/test/public-replay.fixture-provider.js'
import { createSessionManager, type Provider } from '../../index.js'
import { fakeProvider } from '../../test/fake-provider.js'
import { testAgentEnvironment } from '../../test/temp-root.js'

const agent = String.raw`
  const { createInterface } = require('node:readline');
  const { appendFileSync, existsSync, writeFileSync } = require('node:fs');
  const say = value => process.stdout.write(JSON.stringify(value) + '\n');
  say({ type: 'vendor-session', handle: 'fixture' });
  say({ type: 'resume-status', status: 'confirmed' });
  let turn;
  createInterface({ input: process.stdin }).on('line', line => {
    const { id, text, steer, interrupt } = JSON.parse(line);
    if (interrupt) {
      say({ type: 'end', turn, settled: true });
      return;
    }
    if (text === 'report') appendFileSync('reports', steer ? 'steer\n' : 'prompt\n');
    if (steer) {
      writeFileSync('steer-entered', id);
      if (existsSync('throw-steer')) {
        say({ type: 'raw', text: 'steer-unknown:' + id });
        return;
      }
      let ended = false;
      const gate = setInterval(() => {
        if (!ended && existsSync('end-before-steer')) {
          ended = true;
          say({ type: 'end', turn, settled: true });
        }
        const missed = existsSync('miss-steer');
        if (!missed && !existsSync('take-steer')) return;
        clearInterval(gate);
        if (!existsSync('echo-only'))
          say({ type: 'steer-result', id, outcome: missed ? 'missed' : 'accepted' });
        if (!missed) say({ type: 'steer-delivered', id });
        if (!ended) say({ type: 'end', turn, settled: true });
        if (existsSync('next-turn')) {
          turn = 'later-turn';
          say({ type: 'start', turn });
        }
      }, 5);
      return;
    }
    turn = id;
    say({ type: 'start', turn, commandId: id });
    if (text !== 'busy') say({ type: 'end', turn, settled: true });
    if (id === 'new-agent-turn') {
      const gate = setInterval(() => {
        if (!existsSync('finish-new-agent-turn')) return;
        clearInterval(gate);
        say({ type: 'end', turn, settled: true });
      }, 5);
    }
  });
`

export const handoverProvider = (_confirms: boolean): Provider => {
  const bundle = fakeProvider()
  bundle.agent.launchSpec = input => ({
    command: process.execPath,
    args: ['-e', agent],
    cwd: input.folder,
    env: testAgentEnvironment(),
    channels: [{ id: 'stdio', type: 'stdio' }]
  })
  const shown = publicReplayDisplay(bundle, false)
  const encode = shown.agent.driver.encode
  const apply = shown.agent.fold.apply
  return {
    ...shown,
    agent: {
      ...shown.agent,
      fold: {
        ...shown.agent.fold,
        apply(state, entry, context) {
          const result = apply(state, entry, context)
          const out = result.out.flatMap(item => {
            const text =
              item.type === 'raw' &&
              typeof item.frame === 'object' &&
              item.frame !== null &&
              !Array.isArray(item.frame)
                ? item.frame['text']
                : undefined
            return typeof text === 'string' && text.startsWith('steer-unknown:')
              ? [
                  item,
                  {
                    type: 'steer-unknown' as const,
                    commandId: text.slice('steer-unknown:'.length),
                    failure: {
                      code: 'steer-outcome-unknown',
                      message: 'fixture steer error',
                      raw: { message: 'fixture steer error' }
                    }
                  }
                ]
              : [item]
          })
          return { ...result, out }
        }
      },
      driver: {
        encode(state, command, id) {
          return command.type === 'steer' || command.type === 'interrupt'
            ? [
                {
                  connection:
                    'stdio#0' as import('../../keeper/record.js').ConnectionId,
                  bytes: Buffer.from(
                    JSON.stringify(
                      command.type === 'steer'
                        ? { id, text: command.text, steer: true }
                        : { id, interrupt: true }
                    ) + '\n'
                  )
                }
              ]
            : encode(state, command, id)
        }
      }
    }
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [dataDirectory, keeperBinary, folder, sender] = process.argv.slice(2)
  if (!dataDirectory || !keeperBinary || !folder)
    throw new Error('Missing fixture arguments.')
  const manager = await createSessionManager({
    dataDirectory,
    keeperBinary,
    providers: [handoverProvider(true)]
  })
  await startHandover(manager, folder, sender === 'act-now')
  process.send?.({ type: 'ready' })
}

export async function startHandover(
  manager: Awaited<ReturnType<typeof createSessionManager>>,
  folder: string,
  actNow = false
) {
  const session = await manager.startSession({
    sessionId: 'handover',
    provider: 'fake',
    folder,
    model: 'fake-model',
    prompt: 'busy',
    commandId: 'busy'
  })
  const opened = Promise.withResolvers<void>()
  const off = await manager.subscribe({ ...session, after: null }, entry => {
    if (entry.type === 'turn.started' && entry.turnId === 'busy')
      opened.resolve()
  })
  await opened.promise
  off()
  const sent = manager.send({
    ...session,
    commandId: 'report',
    prompt: 'report',
    queue: !actNow
  })
  if (actNow) void sent.catch(() => undefined)
  else await sent
  return { sent }
}
