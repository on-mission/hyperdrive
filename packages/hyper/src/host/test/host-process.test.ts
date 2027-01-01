import { fork } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, inject, test, vi } from 'vitest'
import { connectKeeper } from '../../keeper/client.js'
import { stdio } from '../../test/fake-keeper.js'
import { stopTestKeeper } from '../../test/stop-keeper.js'
import { testSocketRoot, testTempRoot } from '../../test/temp-root.js'
import { acquireHostLock } from '../host-lock.js'
import { DurableSessionStore, sessionStoreVersion } from '../session-store.js'

const keeperBinary = inject('hyperKeeperBinary')

test.skipIf(keeperBinary === null)(
  'sibling hosts recover, swap bundles, resume new agents and stop them',
  async () => {
    if (keeperBinary === null)
      throw new Error('Keeper test binary is unavailable.')
    const keeper = keeperBinary
    const root = await mkdtemp(join(testTempRoot(), 'hyper-host-'))
    const directory = join(root, 'data')
    const socketRoot = testSocketRoot(root, 'sockets')
    const fixture = fileURLToPath(
      new URL('./host-process.fixture.ts', import.meta.url)
    )
    const started: ReturnType<typeof spawnHost>[] = []
    let sessionDirectory: string | undefined
    type Message = {
      type: string
      bundle?: string
      mode?: string
      sessionId: string
      text?: string
      turnId?: string
      foldedDurableSeq?: number
    }

    function spawnHost(role: string, session?: string) {
      const child = fork(
        fixture,
        [
          directory,
          socketRoot,
          keeper,
          role,
          ...(session === undefined ? [] : [session])
        ],
        {
          execArgv: [],
          stdio: ['ignore', 'ignore', 'pipe', 'ipc']
        }
      )
      const exited = once(child, 'exit')
      void exited.catch(() => undefined)
      const messages: Message[] = []
      let error = ''
      child.on('message', message => messages.push(message as Message))
      child.stderr?.setEncoding('utf8').on('data', chunk => {
        error += chunk
      })
      // Slow-runner budget: on Windows CI a host can take well over 15 s to
      // start and answer, so its waits get more time there. Elsewhere 15 s.
      const waitMs = process.platform === 'win32' ? 60_000 : 15_000
      const wait = async (
        predicate: (message: Message) => boolean,
        timeout = waitMs
      ): Promise<Message> => {
        let found: Message | undefined
        try {
          await vi.waitFor(
            () => {
              found = messages.find(predicate)
              expect(found, error).toBeDefined()
            },
            { timeout }
          )
        } catch (cause) {
          throw new Error(
            [
              `Timed out waiting for host message predicate: ${predicate.toString()}`,
              `Messages received so far: ${JSON.stringify(messages, null, 2)}`,
              `Child stderr:\n${error}`
            ].join('\n\n'),
            { cause }
          )
        }
        return found!
      }
      return { child, exited, messages, wait }
    }

    try {
      await mkdir(directory, { mode: 0o700 })
      const a = spawnHost('a')
      started.push(a)
      const { sessionId } = await a.wait(message => message.type === 'ready')
      sessionDirectory = join(directory, 'sessions', sessionId)
      await a.wait(
        message => message.type === 'event' && message.text === 'before'
      )
      a.child.send('restart')
      expect(await a.wait(message => message.type === 'restart')).toMatchObject(
        {
          result: { refused: { code: 'session-busy' } }
        }
      )
      a.child.send('steer')
      expect(await a.wait(message => message.type === 'steer')).toMatchObject({
        result: { steer: 'accepted' }
      })
      expect(
        a.messages.filter(message => message.type === 'message')
      ).toHaveLength(1)
      await writeFile(join(directory, 'steer-go'), '')
      expect(
        await a.wait(
          message =>
            message.type === 'message' &&
            (message as Message & { event: { messageId: string } }).event
              .messageId === 'public-steer'
        )
      ).toMatchObject({
        event: {
          messageId: 'public-steer',
          text: 'steer text',
          metadata: { note: 'private context' },
          steer: true,
          images: [{ path: '/fixture.png' }]
        }
      })
      const lock = await acquireHostLock(directory, 20)
      if ('lock' in lock) {
        lock.lock.release()
        throw new Error('Host A did not hold the lock.')
      }
      expect(lock.heldBy.pid).toBe(a.child.pid)
      const before = await connectKeeper(sessionDirectory)
      expect(before).not.toBeNull()
      const identity = await before!.identify()
      before!.close()
      expect(identity.child?.pid).toBeGreaterThan(0)
      expect(identity.writerEpoch).toBe(1)
      expect(await a.wait(message => message.type === 'ready')).toMatchObject({
        child: identity.child
      })

      const beforeCrashStore = DurableSessionStore.open(sessionDirectory)
      let originalEvents: ReturnType<
        typeof beforeCrashStore.commits
      >[number]['display']
      try {
        expect(beforeCrashStore.definition.takeoverVersion).toBe(1)
        originalEvents = beforeCrashStore
          .commits()
          .flatMap(batch => batch.display)
      } finally {
        beforeCrashStore.close()
      }
      expect(originalEvents.map(item => item.event.at)).toEqual(
        originalEvents
          .map(item => item.event.at)
          .filter(at => at > Date.UTC(2020, 0, 1))
      )

      a.child.kill('SIGKILL')
      expect(await a.exited).toEqual([null, 'SIGKILL'])
      const observer = await connectKeeper(sessionDirectory)
      if (observer === null)
        throw new Error('Keeper disappeared after SIGKILL.')
      let offlineSeq = -1
      try {
        const beforeSignal = (await observer.identify()).durableSeq ?? -1
        await writeFile(join(directory, 'continue'), '')
        await vi.waitFor(async () => {
          const current = await observer.identify()
          expect(current.writerEpoch).toBeNull()
          offlineSeq = current.durableSeq ?? -1
          expect(offlineSeq).toBeGreaterThan(beforeSignal)
        })
      } finally {
        observer.close()
      }
      const b = spawnHost('b')
      started.push(b)
      expect(await b.wait(message => message.type === 'ready')).toMatchObject({
        sessionId,
        child: identity.child
      })
      await b.wait(
        message => message.type === 'settled' && message.turnId === 'second'
      )
      expect(await b.wait(message => message.type === 'fold')).toMatchObject({
        bundle: 'v2',
        sessionId
      })
      const live = b.messages.filter(message => message.type === 'live')
      expect(live).toHaveLength(1)
      expect(live[0]?.foldedDurableSeq).toBeGreaterThanOrEqual(offlineSeq)

      const after = await connectKeeper(sessionDirectory)
      expect(after).not.toBeNull()
      const resumed = await after!.identify()
      after!.close()
      expect(resumed.child).toEqual(identity.child)
      expect(resumed.writerEpoch).toBe(2)
      expect(
        b.messages
          .filter(message => message.type === 'event')
          .map(message => message.text)
      ).toEqual(['during', 'after'])

      b.child.send('queue-release')
      expect(
        await b.wait(message => message.type === 'queued-on-release')
      ).toMatchObject({
        result: { delivery: 'queued' },
        duplicate: { delivery: 'queued' }
      })
      expect(await b.exited).toEqual([0, null])
      const savedOnly = DurableSessionStore.open(sessionDirectory)
      try {
        const id = 'saved-unwritten'
        await savedOnly.ledger.saveCommand({
          id,
          command: { type: 'prompt', text: id },
          owningTurnId: null,
          writes: [
            {
              connection: stdio,
              bytes: Buffer.from(JSON.stringify({ id, text: id }) + '\n')
            }
          ]
        })
      } finally {
        savedOnly.close()
      }
      const pinned = spawnHost('pinned')
      started.push(pinned)
      expect(
        await pinned.wait(message => message.type === 'fold')
      ).toMatchObject({ bundle: 'v3', sessionId })
      await pinned.wait(message => message.type === 'ready')
      const takenOver = DurableSessionStore.open(sessionDirectory)
      try {
        expect(takenOver.definition.takeoverVersion).toBe(1)
      } finally {
        takenOver.close()
      }
      pinned.child.send('versions')
      expect(
        await pinned.wait(message => message.type === 'versions')
      ).toMatchObject({
        versions: {
          store: sessionStoreVersion,
          keeperProtocol: [1],
          providers: { fake: { takeover: [1, 3], body: [2, 3] } }
        }
      })
      const heldKeeper = await connectKeeper(sessionDirectory)
      try {
        const beforeRelease = await heldKeeper!.identify()
        await new Promise(resolve => setTimeout(resolve, 100))
        expect((await heldKeeper!.identify()).durableSeq).toBe(
          beforeRelease.durableSeq
        )
        expect(
          pinned.messages.filter(message => message.type === 'event')
        ).toEqual([])
      } finally {
        heldKeeper?.close()
      }
      pinned.child.send('release-held-queue')
      await pinned.wait(
        message =>
          message.type === 'settled' && message.turnId === 'released-next'
      )
      expect(
        pinned.messages
          .filter(message => message.type === 'event')
          .map(message => message.text)
      ).toEqual(['saved-unwritten', 'released-first', 'released-next'])
      pinned.child.send('release')
      expect(await pinned.exited).toEqual([0, null])
      const reloaded = DurableSessionStore.open(sessionDirectory)
      try {
        expect(reloaded.definition.takeoverVersion).toBe(1)
        const recoveredEvents = reloaded
          .commits()
          .flatMap(batch => batch.display)
        expect(recoveredEvents.slice(0, originalEvents.length)).toEqual(
          originalEvents
        )
        const times = recoveredEvents.map(item => item.event.at)
        expect(times).toEqual([...times].sort((a, b) => a - b))
        expect(
          reloaded
            .commits()
            .flatMap(batch => batch.display.map(({ event }) => event['text']))
        ).toEqual([
          'before',
          'during',
          'after',
          'saved-unwritten',
          'released-first',
          'released-next'
        ])
        const messages = reloaded
          .history()
          .flatMap(entry =>
            entry.type === 'batch'
              ? entry.batch.display.map(item => item.event)
              : []
          )
        expect(messages).toContainEqual(
          expect.objectContaining({
            type: 'message.user',
            messageId: 'public-first',
            text: 'released-first'
          })
        )
        expect(messages).toContainEqual(
          expect.objectContaining({
            type: 'message.user',
            messageId: 'public-next',
            text: 'released-next'
          })
        )
      } finally {
        reloaded.close()
      }

      const lifecycle = spawnHost('lifecycle')
      started.push(lifecycle)
      await lifecycle.wait(message => message.type === 'ready')
      lifecycle.child.send('restart')
      await lifecycle.wait(
        message => message.type === 'fold' && message.mode === 'resume'
      )
      const during = DurableSessionStore.open(sessionDirectory)
      try {
        expect(during.state().restart).toMatchObject({
          from: identity.incarnation,
          step: 'new-spawned',
          resume: { vendorSessionId: 'conversation' }
        })
        expect(during.definition.incarnation).not.toBe(identity.incarnation)
        expect(during.definition.takeoverVersion).toBe(2)
      } finally {
        during.close()
      }
      const replacement = await connectKeeper(sessionDirectory)
      expect(replacement).not.toBeNull()
      const restarted = await replacement!.identify()
      replacement!.close()
      expect(restarted.child?.pid).not.toBe(identity.child?.pid)
      await expect(stat(before!.descriptor.socketPath)).rejects.toMatchObject({
        code: 'ENOENT'
      })
      await writeFile(join(directory, 'resume-go'), '')
      expect(
        await lifecycle.wait(message => message.type === 'restart')
      ).toMatchObject({ result: { ok: true } })

      lifecycle.child.send('observer-throws')
      await lifecycle.wait(
        message =>
          message.type === 'event' && message.text === 'observer-throws'
      )
      lifecycle.child.send('continue')
      await lifecycle.wait(
        message => message.type === 'settled' && message.turnId === 'continue'
      )
      const verified = DurableSessionStore.open(sessionDirectory)
      try {
        expect(verified.state().restart).toBeUndefined()
        expect(verified.state().resumeStatus).toBe('confirmed')
        expect(
          verified
            .commits()
            .flatMap(batch => batch.display.map(({ event }) => event['text']))
        ).toEqual(['observer-throws', 'continue'])
      } finally {
        verified.close()
      }

      lifecycle.child.send('exit')
      expect(
        await lifecycle.wait(message => message.type === 'exited')
      ).toMatchObject({ sessionId, code: 0 })
      lifecycle.child.send('restart')
      await lifecycle.wait(
        message =>
          message.type === 'fold' &&
          message.mode === 'resume' &&
          lifecycle.messages.filter(
            item => item.type === 'fold' && item.mode === 'resume'
          ).length === 2
      )
      await vi.waitFor(() => {
        expect(
          lifecycle.messages.filter(message => message.type === 'restart')
        ).toEqual([
          { type: 'restart', result: { ok: true } },
          { type: 'restart', result: { ok: true } }
        ])
      })
      lifecycle.child.send('replace')
      expect(
        await lifecycle.wait(message => message.type === 'fork')
      ).toMatchObject({ result: { resume: { vendorSessionId: 'forked' } } })
      const replaced = (await lifecycle.wait(
        message => message.type === 'replace'
      )) as Message & {
        result: { from: string; to: string; status: string }
        duplicate: unknown
        history: {
          entries: { type: string; incarnation: string; change?: unknown }[]
        }
      }
      expect(replaced.result.status).toBe('confirmed')
      expect(replaced.result.to).not.toBe(replaced.result.from)
      expect(replaced.duplicate).toEqual(replaced.result)
      expect(replaced.history.entries).toContainEqual(
        expect.objectContaining({
          type: 'change',
          incarnation: replaced.result.to,
          change: { type: 'fixture-change' }
        })
      )
      expect(replaced.history.entries).toContainEqual(
        expect.objectContaining({
          type: 'batch',
          incarnation: identity.incarnation
        })
      )
      lifecycle.child.send('ask')
      expect(
        await lifecycle.wait(message => message.type === 'ask')
      ).toMatchObject({ result: { turnId: 'ask' } })
      await lifecycle.wait(
        message => message.type === 'settled' && message.turnId === 'ask'
      )
      const handoffStore = DurableSessionStore.open(
        join(sessionDirectory, 'incarnations', replaced.result.to)
      )
      try {
        expect(
          handoffStore
            .commits()
            .flatMap(batch => batch.display.map(item => item.event['text']))
        ).toEqual(['handoff\n\nask'])
        expect(
          (await handoffStore.ledger.getCommand('ask'))?.carriesHandoff
        ).toBe(true)
        expect(
          handoffStore
            .history()
            .flatMap(entry =>
              entry.type === 'batch'
                ? entry.batch.display.map(item => item.event)
                : []
            )
        ).toContainEqual(
          expect.objectContaining({
            type: 'message.user',
            messageId: 'public-ask',
            text: 'ask'
          })
        )
      } finally {
        handoffStore.close()
      }
      lifecycle.child.send('seed')
      const seed = (await lifecycle.wait(
        message => message.type === 'seed'
      )) as Message & {
        child: string
        duplicate: string
        history: {
          entries: { batch?: { display: { event: { text?: string } }[] } }[]
        }
      }
      expect(seed).toHaveProperty('stale', 'source-changed')
      expect(seed.duplicate).toBe(seed.child)
      expect(
        seed.history.entries.flatMap(
          entry => entry.batch?.display.map(item => item.event.text) ?? []
        )
      ).toEqual(['before'])
      expect(
        await lifecycle.wait(message => message.type === 'deleted-seed')
      ).toMatchObject({
        deleted: { ok: true },
        repeated: { ok: true },
        parent: { refused: { code: 'invalid-request' } },
        wrongOwner: { refused: { code: 'invalid-request' } },
        deletedVendor: { status: 'deleted' },
        repeatedVendor: { status: 'deleted' }
      })
      await expect(
        stat(join(directory, 'sessions', seed.child))
      ).rejects.toMatchObject({ code: 'ENOENT' })
      const stoppable = await connectKeeper(
        join(sessionDirectory, 'incarnations', replaced.result.to)
      )
      expect(stoppable).not.toBeNull()
      const stopSocket = stoppable!.descriptor.socketPath
      stoppable!.close()
      lifecycle.child.send('stop')
      expect(
        await lifecycle.wait(message => message.type === 'stop')
      ).toMatchObject({ result: { ok: true } })
      await expect(stat(stopSocket)).rejects.toMatchObject({ code: 'ENOENT' })
      lifecycle.child.send('append-release')
      await lifecycle.wait(message => message.type === 'appended')
      expect(await lifecycle.exited).toEqual([0, null])
      const afterRelease = DurableSessionStore.open(
        join(sessionDirectory, 'incarnations', replaced.result.to)
      )
      try {
        expect(
          afterRelease.history().filter(entry => entry.type === 'change')
        ).toEqual([
          expect.objectContaining({
            change: { type: 'message.queued', messageId: 'queued' }
          })
        ])
        expect(
          afterRelease
            .history()
            .flatMap(entry =>
              entry.type === 'batch'
                ? entry.batch.display.map(item => item.event)
                : []
            )
        ).toContainEqual(
          expect.objectContaining({
            type: 'message.user',
            messageId: 'public-ask',
            text: 'ask'
          })
        )
      } finally {
        afterRelease.close()
      }
      const candidate = spawnHost('candidate', sessionId)
      started.push(candidate)
      await candidate.wait(message => message.type === 'ready')
      candidate.child.send('restart')
      expect(
        await candidate.wait(message => message.type === 'restart')
      ).toMatchObject({ result: { ok: true } })
      const active = join(sessionDirectory, 'incarnations', replaced.result.to)
      const original = await connectKeeper(active)
      if (original === null) throw new Error('Missing candidate fork source.')
      const originalSocket = original.descriptor.socketPath
      original.close()
      candidate.child.send('candidate-refuse')
      expect(
        await candidate.wait(message => message.type === 'candidate-refuse')
      ).toMatchObject({ result: { refused: { code: 'fake-problem' } } })
      await expect(stat(originalSocket)).resolves.toBeDefined()
      const rejected = DurableSessionStore.open(sessionDirectory)
      try {
        expect(
          rejected
            .replacements()
            .find(plan => plan.input.operationId === 'candidate-refuse')
        ).toMatchObject({
          step: 'abandoned',
          refusal: { code: 'fake-problem' }
        })
      } finally {
        rejected.close()
      }
      candidate.child.send('candidate-start')
      await vi.waitFor(() => {
        expect(
          candidate.messages.filter(
            message => message.type === 'fold' && message.mode === 'fork'
          )
        ).toHaveLength(2)
      })
      await expect(stat(originalSocket)).resolves.toBeDefined()
      const beforeCrash = DurableSessionStore.open(sessionDirectory)
      const operation = beforeCrash
        .replacements()
        .find(plan => plan.input.operationId === 'candidate-start')
      beforeCrash.close()
      const inFlight = await connectKeeper(
        join(sessionDirectory, 'incarnations', operation!.result.to)
      )
      if (inFlight === null)
        throw new Error('The candidate Keeper was not spawned.')
      try {
        await vi.waitFor(async () => {
          // Two stream opens, the native fork write, and its outcome.
          expect((await inFlight.identify()).durableSeq).toBeGreaterThanOrEqual(
            3
          )
        })
      } finally {
        inFlight.close()
      }
      candidate.child.kill('SIGKILL')
      expect(await candidate.exited).toEqual([null, 'SIGKILL'])
      await writeFile(join(directory, 'fork-go'), '')
      const continued = spawnHost('candidate-recovery', sessionId)
      started.push(continued)
      await continued.wait(message => message.type === 'ready')
      continued.child.send('candidate-continue')
      expect(
        await continued.wait(message => message.type === 'candidate-continue')
      ).toMatchObject({ result: { status: 'confirmed' } })
      await expect(stat(originalSocket)).rejects.toMatchObject({
        code: 'ENOENT'
      })
      continued.child.send('stop')
      expect(
        await continued.wait(message => message.type === 'stop')
      ).toMatchObject({ result: { ok: true } })
      continued.child.send('release')
      expect(await continued.exited).toEqual([0, null])

      const trimming = spawnHost('trim')
      started.push(trimming)
      const { sessionId: trimmedSession } = await trimming.wait(
        message => message.type === 'ready'
      )
      sessionDirectory = join(directory, 'sessions', trimmedSession)
      trimming.child.send('trim-run')
      await trimming.wait(message => message.type === 'trim-run', 45_000)
      const trimObserver = await connectKeeper(sessionDirectory)
      if (trimObserver === null) throw new Error('Missing trimming Keeper.')
      try {
        const store = DurableSessionStore.open(sessionDirectory)
        try {
          const commits = store.commits()
          const first = commits.find(batch =>
            batch.ends.some(end => end.turnId === 'trim-0')
          )
          expect(first).toBeDefined()
          expect(commits.flatMap(batch => batch.ends)).toHaveLength(24)
          const previous = store.state().settled.at(-2)
          await vi.waitFor(async () => {
            const identity = await trimObserver.identify()
            expect(identity.firstSeq).toBe(previous?.replayFrom.seq)
            expect(identity.firstSeq).toBeGreaterThan(
              first?.savedSeq ?? Infinity
            )
            expect(identity.recordBytes).toBeLessThan(16 * 1024 * 1024)
          })
          const stale = trimObserver.watch(0)[Symbol.asyncIterator]()
          try {
            expect(await stale.next()).toMatchObject({
              done: false,
              value: { type: 'gap', firstSeq: previous?.replayFrom.seq }
            })
            expect((await stale.next()).done).toBe(true)
          } finally {
            await stale.return?.()
          }
        } finally {
          store.close()
        }
      } finally {
        trimObserver.close()
      }

      trimming.child.send('trim-block')
      await trimming.wait(message => message.type === 'trim-block')
      trimming.child.kill('SIGKILL')
      expect(await trimming.exited).toEqual([null, 'SIGKILL'])
      await writeFile(join(directory, 'continue-trim'), '')
      const trimmedRecovery = spawnHost('trim-recovery', trimmedSession)
      started.push(trimmedRecovery)
      await trimmedRecovery.wait(message => message.type === 'ready')
      await trimmedRecovery.wait(
        message => message.type === 'settled' && message.turnId === 'trim-block'
      )
      const trimmedStore = DurableSessionStore.open(sessionDirectory)
      try {
        const commits = trimmedStore.commits()
        expect(commits.flatMap(batch => batch.ends)).toHaveLength(25)
        expect(
          commits
            .flatMap(batch => batch.display.map(item => item.event['text']))
            .slice(-2)
        ).toEqual(['trim-block', 'during'])
      } finally {
        trimmedStore.close()
      }
      trimmedRecovery.child.send('stop')
      expect(
        await trimmedRecovery.wait(message => message.type === 'stop')
      ).toMatchObject({ result: { ok: true } })
      trimmedRecovery.child.send('release')
      expect(await trimmedRecovery.exited).toEqual([0, null])
    } finally {
      for (const { child } of started) {
        if (child.exitCode === null && child.signalCode === null)
          child.kill('SIGKILL')
      }
      await Promise.allSettled(started.map(({ exited }) => exited))
      if (sessionDirectory !== undefined) {
        const client = await connectKeeper(sessionDirectory).catch(() => null)
        if (client !== null) {
          try {
            const state = await client.identify()
            const lease = await client.acquire(
              state.maxEpochSeen + 1,
              state.protocolVersion
            )
            await client.stop(lease, 0)
          } finally {
            client.close()
          }
        }
      }
      await rm(root, { recursive: true, force: true })
    }
  },
  240_000
)

test
  .skipIf(keeperBinary === null)
  .each(['detach', 'kill', 'dead-agent'] as const)(
  'public reattach after %s restores queue and exit state before publishing',
  async scenario => {
    const { createSessionManagerForKeeper } = await import(
      '../../manager/index.js'
    )
    const { fakeProvider } = await import('../../test/fake-provider.js')
    const { publicReplayDisplay } = await import(
      './public-replay.fixture-provider.js'
    )
    const root = await mkdtemp(join(testTempRoot(), 'hyper-public-replay-'))
    const dataDirectory = join(root, 'data')
    const socketRoot = testSocketRoot(root, 's')
    const path = fileURLToPath(
      new URL('./host-process.fixture.ts', import.meta.url)
    )
    const child = fork(
      path,
      [dataDirectory, socketRoot, keeperBinary!, `public-${scenario}`],
      {
        execArgv: [],
        stdio: ['ignore', 'ignore', 'pipe', 'ipc']
      }
    )
    const exited = once(child, 'exit')
    let stderr = ''
    child.stderr?.setEncoding('utf8').on('data', text => {
      stderr += text
    })
    const input = { sessionId: 'public-replay' }
    const sessionPath = join(dataDirectory, 'sessions', input.sessionId)
    let manager:
      | Awaited<ReturnType<typeof createSessionManagerForKeeper>>
      | undefined
    try {
      const first = await Promise.race([
        once(child, 'message', { signal: AbortSignal.timeout(30_000) }),
        exited.then(([code]) => {
          throw new Error(`Fixture exited ${code}: ${stderr}`)
        })
      ])
      expect(first[0]).toMatchObject({ type: 'public-ready', ...input })
      if (scenario === 'kill') child.kill('SIGKILL')
      await exited
      if (scenario === 'dead-agent') {
        const keeper = await connectKeeper(sessionPath)
        expect(keeper).not.toBeNull()
        const identity = await keeper!.identify()
        process.kill(identity.child!.pid, 'SIGKILL')
        await vi.waitFor(async () =>
          expect((await keeper!.identify()).child).toBeNull()
        )
        keeper!.close()
      }
      const report = vi.fn<(diagnostic: { message: string }) => void>()
      // A note that a step took over 500 ms describes the machine. Anything
      // else means the reattach went wrong.
      const problems = () =>
        report.mock.calls
          .map(([{ message }]) => message)
          .filter(message => !message.startsWith('Slow store work '))
      manager = await createSessionManagerForKeeper({
        nodeBinary: process.execPath,
        dataDirectory,
        socketRoot,
        keeperBinary: keeperBinary!,
        providers: [
          publicReplayDisplay(fakeProvider(), scenario === 'dead-agent')
        ],
        report
      })
      const readCompactions = async () => {
        const rows: string[] = []
        await manager?.read(input, entry => {
          if (entry.type === 'compaction.started') rows.push(entry.attemptId)
          if (entry.type === 'compaction.finished') rows.push(entry.outcome)
        })
        return rows
      }
      if (scenario === 'dead-agent') {
        await vi.waitFor(async () => {
          expect(await manager?.getSession(input)).toMatchObject({
            state: 'idle',
            activeTurnId: null
          })
          expect(await readCompactions()).toEqual([
            expect.stringMatching(/^event-/),
            'interrupted'
          ])
        })
        expect(problems()).toEqual([])
        return
      }
      expect(await readCompactions()).toEqual([
        expect.stringMatching(/^event-/)
      ])

      const reopened = manager
      const released = Promise.withResolvers<string>()
      const delivered: string[] = []
      const unsubscribe = await reopened.subscribe(
        { ...input, after: null },
        async entry => {
          if (entry.type === 'turn.completed' && entry.turnId === 'first')
            await reopened
              .releaseQueue({ ...input, commandId: 'release' })
              .then(released.resolve, released.reject)
          if (
            entry.type === 'message.resolved' &&
            entry.messageId === 'waiting'
          )
            delivered.push(entry.outcome)
        }
      )
      try {
        await writeFile(join(dataDirectory, 'continue'), '')
        let outcome: string | undefined
        void released.promise.then(
          value => {
            outcome = value
          },
          error => {
            outcome = String(error)
          }
        )
        await vi.waitFor(() => expect(outcome).toBe('released'))
        await vi.waitFor(() => expect(delivered).toEqual(['delivered']))
        const messages: string[] = []
        await reopened.read(input, entry => {
          if (entry.type === 'message.user' && entry.messageId !== undefined)
            messages.push(entry.messageId)
        })
        expect(messages).toEqual(['first', 'waiting'])
        expect(await readCompactions()).toEqual([
          expect.stringMatching(/^event-/),
          'interrupted'
        ])
      } finally {
        unsubscribe()
      }
      expect(problems()).toEqual([])
    } finally {
      if (child.exitCode === null && child.signalCode === null)
        child.kill('SIGKILL')
      await exited
      await manager?.close()
      for (const id of [
        input.sessionId,
        'z-public-companion-a',
        'z-public-companion-b'
      ]) {
        const keeper = await connectKeeper(
          join(dataDirectory, 'sessions', id)
        ).catch(() => null)
        if (keeper !== null) await stopTestKeeper(keeper, 0)
      }
      await rm(root, { recursive: true, force: true, maxRetries: 5 })
    }
  },
  60_000
)
