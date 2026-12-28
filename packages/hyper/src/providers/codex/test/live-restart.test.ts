import { type ChildProcess, fork } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test, vi } from 'vitest'
import { DurableSessionStore } from '../../../host/session-store.js'
import { connectKeeper } from '../../../keeper/client.js'

type Msg = {
  type: string
  sessionId: string
  seq: number
  liveMs: number
  rss: number
  hostPid: number
  turn: string
  id: string
  [key: string]: unknown
}
function host(root: string, side: 'A' | 'B', mode: string) {
  const child = fork(
    fileURLToPath(new URL('./live-host.ts', import.meta.url)),
    [],
    {
      execArgv: ['--import', 'tsx'],
      env: {
        ...process.env,
        CODEX_LIVE_ROOT: root,
        CODEX_LIVE_SIDE: side,
        CODEX_LIVE_CASE: mode
      },
      stdio: ['ignore', 'ignore', 'pipe', 'ipc']
    }
  )
  const messages: Msg[] = []
  let error = ''
  child.stderr?.on('data', data => {
    error += String(data)
  })
  child.on('message', value => messages.push(value as Msg))
  async function wait(type: string, after = 0): Promise<Msg> {
    const until = Date.now() + 60_000
    while (Date.now() < until) {
      const found = messages.slice(after).find(x => x.type === type)
      if (found) return found
      const failure = messages.find(
        x => x.type === 'error' || x.type === 'pump-ended'
      )
      if (failure)
        throw new Error(`${side}: ${JSON.stringify(failure)} ${error}`)
      if (child.exitCode !== null || child.signalCode !== null)
        throw new Error(
          `${side} exited ${child.exitCode}/${child.signalCode}: ${error}`
        )
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    throw new Error(`${side} timed out waiting for ${type}: ${error}`)
  }
  return { child, messages, wait }
}
async function exit(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) return
  await new Promise<void>(resolve => child.once('exit', () => resolve()))
}

test
  .skipIf(process.env['HYPER_CODEX_LIVE'] !== '1')
  .each(['stream', 'approval', 'tool', 'tool-inflight', 'structural-live'])(
  'live %s survives SIGKILL between separate hosts',
  async mode => {
    const root = await mkdtemp('/tmp/hcr-')
    await mkdir(join(root, 'socket'), { mode: 0o700 })
    const a = host(root, 'A', mode)
    let b: ReturnType<typeof host> | undefined
    let replyTap: Awaited<ReturnType<typeof connectKeeper>> = null
    const outbound: Array<{
      result?: {
        decision?: string
        success?: boolean
        errorMessage?: string
        isError?: boolean
        content?: Array<{ text?: string }>
      }
    }> = []
    let watchedDurable = -1
    let watchError: unknown
    try {
      const initial = await a.wait('ready')
      const checkpoint = await a.wait(
        mode === 'approval'
          ? 'approval'
          : mode === 'tool'
            ? 'host-tool-completed'
            : mode === 'tool-inflight'
              ? 'host-tool-called'
              : 'delta'
      )
      const liveApproval = checkpoint
      if (mode === 'approval' && liveApproval['plainChoice'] === null) {
        throw new Error('Codex did not offer plain accept.')
      }

      if (mode === 'stream' || mode === 'structural-live')
        expect(a.messages.some(message => message.type === 'turn-end')).toBe(
          false
        )
      const directory = join(root, 'host', 'sessions', initial.sessionId)
      const firstKeeper = await connectKeeper(directory)
      if (firstKeeper === null) throw new Error('Keeper missing')
      const firstIdentity = await firstKeeper.identify()
      firstKeeper.close()
      if (mode === 'approval' || mode === 'tool' || mode === 'tool-inflight') {
        replyTap = await connectKeeper(directory)
        if (replyTap === null) throw new Error('Keeper reply watcher missing')
        const watcher = replyTap
        void (async () => {
          const streams = new Map<
            string,
            { pending: string; decoder: InstanceType<typeof TextDecoder> }
          >()
          try {
            for await (const item of watcher.watch(0)) {
              if (item.type === 'gap')
                throw new Error(
                  `Keeper reply watcher gap: first retained sequence ${item.firstSeq}`
                )
              if (item.type === 'durable' && item.seq !== null)
                watchedDurable = Math.max(watchedDurable, item.seq)
              if (
                item.type !== 'entry' ||
                item.entry.kind !== 'bytes' ||
                item.entry.dir !== 'out'
              )
                continue
              const stream = streams.get(item.entry.connection) ?? {
                pending: '',
                decoder: new TextDecoder('utf-8', { fatal: true })
              }
              streams.set(item.entry.connection, stream)
              stream.pending += stream.decoder.decode(item.entry.bytes, {
                stream: true
              })
              const lines = stream.pending.split('\n')
              stream.pending = lines.pop() ?? ''
              for (const line of lines)
                if (line.length > 0) outbound.push(JSON.parse(line))
            }
          } catch (error) {
            watchError = error
          }
        })()
        if (firstIdentity.durableSeq !== null)
          await vi.waitFor(
            () => {
              if (watchError) throw watchError
              expect(watchedDurable).toBeGreaterThanOrEqual(
                firstIdentity.durableSeq!
              )
            },
            { timeout: 10000 }
          )
      }
      a.child.kill('SIGKILL')
      await exit(a.child)
      const oldStore = DurableSessionStore.open(directory)
      const alreadyShown = oldStore.commits().flatMap(batch => batch.display)
      const alreadyRaw = oldStore.commits().flatMap(batch => batch.raw)
      expect(alreadyShown.length).toBeGreaterThan(0)
      oldStore.close()
      const start = Date.now()
      b = host(root, 'B', mode)
      const resumed = await b.wait('ready')
      const live = await b.wait('live')
      const caughtUpWallMs = Date.now() - start

      const atLiveKeeper = await connectKeeper(directory)
      if (atLiveKeeper === null) throw new Error('Keeper missing at LIVE')
      const atLive = await atLiveKeeper.identify()
      const sqliteBytes = (await stat(join(directory, 'session.sqlite'))).size
      const sqliteWalBytes =
        (await stat(join(directory, 'session.sqlite-wal')).catch(() => null))
          ?.size ?? 0
      atLiveKeeper.close()

      expect(resumed.sessionId).toBe(initial.sessionId)
      expect(resumed.hostPid).not.toBe(initial.hostPid)
      if (mode === 'approval') {
        const approval = await b.wait('approval')
        expect(approval.id).toBe(checkpoint.id)
        b.child.send({ type: 'answer' })
        await b.wait('answer-result')
      }
      const completed = await b.wait('turn-end')
      const completionMs = Date.now() - start
      if (replyTap !== null) {
        const cut = await replyTap.identify()
        if (cut.durableSeq !== null)
          await vi.waitFor(
            () => {
              if (watchError) throw watchError
              expect(watchedDurable).toBeGreaterThanOrEqual(cut.durableSeq!)
            },
            { timeout: 10000 }
          )
        if (watchError) throw watchError
        replyTap.close()
        replyTap = null
      }
      const mark = b.messages.length
      b.child.send({ type: 'second' })
      await b.wait('second-result', mark)
      const secondTurn = await b.wait('turn-end', mark)
      const keeper = await connectKeeper(directory)
      if (keeper === null) throw new Error('Keeper missing')
      const identity = await keeper.identify()
      expect(identity.child?.pid).toBe(firstIdentity.child?.pid)
      expect(identity.keeper.pid).toBe(firstIdentity.keeper.pid)
      const store = DurableSessionStore.open(directory)
      const displays = store.commits().flatMap(batch => batch.display)
      const raw = store.commits().flatMap(batch => batch.raw)
      expect(raw.slice(0, alreadyRaw.length)).toEqual(alreadyRaw)
      expect(new Set(raw.map(item => item.key)).size).toBe(raw.length)
      const keys = displays.map(output => output.key)
      expect(new Set(keys).size).toBe(keys.length)
      expect(displays.slice(0, alreadyShown.length)).toEqual(alreadyShown)
      expect(
        displays.some(
          output =>
            output.event.type === 'text.delta' &&
            output.event['label'] === 'commentary' &&
            output.event['turnId'] === secondTurn.turn
        )
      ).toBe(true)
      if (mode === 'structural-live') {
        const notices = displays.filter(
          output =>
            output.event.type === 'notice' &&
            output.event['message'] === 'v2 observed an agent message start'
        )
        expect(
          notices.some(output => output.event['turnId'] === completed.turn)
        ).toBe(false)
        expect(
          notices.filter(output => output.event['turnId'] === secondTurn.turn)
        ).toHaveLength(1)
      }
      const finals = displays.filter(
        output =>
          output.event['turnId'] === completed.turn &&
          output.event.type === 'text.completed'
      )
      expect(finals.length).toBeGreaterThan(0)
      for (const final of finals) {
        const item = final.event['itemId']
        const delta = displays
          .filter(
            output =>
              output.event['turnId'] === completed.turn &&
              output.event.type === 'text.delta' &&
              output.event['itemId'] === item
          )
          .map(output => output.event['text'])
          .join('')
        expect(delta).toBe(final.event['text'])
      }
      if (mode === 'tool' || mode === 'tool-inflight') {
        expect(
          (await readFile(join(root, 'tool-calls'), 'utf8')).trim().split('\n')
        ).toHaveLength(1)
        const finals = displays.filter(
          output =>
            output.event['turnId'] === completed.turn &&
            output.event.type === 'text.completed'
        )
        if (mode === 'tool')
          expect(
            finals
              .map(output => String(output.event['text']))
              .join('')
              .toLowerCase()
          ).toContain('pong')
        const responses = outbound.flatMap(frame =>
          typeof frame.result?.isError === 'boolean' ? [frame.result] : []
        )
        expect(responses).toHaveLength(1)
        expect(responses[0]?.isError).toBe(mode === 'tool-inflight')
        if (mode === 'tool-inflight')
          expect(responses[0]?.content?.[0]?.text).toBeTruthy()
      }
      if (mode === 'approval') {
        const started = displays.filter(
          output =>
            output.event['turnId'] === completed.turn &&
            output.event.type === 'tool.started' &&
            output.event['kind'] === 'command'
        )
        const finished = displays.filter(
          output =>
            output.event['turnId'] === completed.turn &&
            output.event.type === 'tool.completed' &&
            output.event['toolCallId'] === started[0]?.event['toolCallId']
        )
        expect(started).toHaveLength(1)
        expect(finished).toHaveLength(1)
        expect(String(finished[0]!.event['output'])).toContain('hi')
        const replies = outbound.filter(
          frame => frame.result?.decision === 'accept'
        )
        expect(replies).toHaveLength(1)
      }
      store.close()
      console.log(
        JSON.stringify({
          mode,
          hostA: initial.hostPid,
          hostB: resumed.hostPid,
          keeperPid: firstIdentity.keeper.pid,
          codexPid: firstIdentity.child?.pid,
          replayMs: caughtUpWallMs,
          hostLiveMs: live.liveMs,
          sqliteBytes,
          sqliteWalBytes,
          foldedSeq: live.seq,
          rss: live.rss,
          completionMs,
          recordBytes: identity.recordBytes,
          bytesAtLive: atLive.recordBytes,
          entriesAtLive: live.seq + 1,
          turn: completed.turn
        })
      )
      b.child.send({ type: 'finish' })
      await exit(b.child)
      const next = await keeper.identify()
      const lease = await keeper.acquire(
        next.maxEpochSeen + 1,
        next.protocolVersion
      )
      await keeper.stop(lease, 1000)
      keeper.close()
    } finally {
      replyTap?.close()
      if (a.child.exitCode === null && a.child.signalCode === null)
        a.child.kill('SIGKILL')
      if (b && b.child.exitCode === null && b.child.signalCode === null)
        b.child.kill('SIGKILL')
      const initial = a.messages.find(message => message.type === 'ready')
      const keeper = initial
        ? await connectKeeper(
            join(root, 'host', 'sessions', initial.sessionId)
          ).catch(() => null)
        : null
      if (keeper) {
        try {
          const info = await keeper.identify()
          const lease = await keeper.acquire(
            info.maxEpochSeen + 1,
            info.protocolVersion
          )
          await keeper.stop(lease, 1000)
        } catch {
        } finally {
          keeper.close()
        }
      }
      await rm(root, { recursive: true, force: true })
    }
  },
  300_000
)
