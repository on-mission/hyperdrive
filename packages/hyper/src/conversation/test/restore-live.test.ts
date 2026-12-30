import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile
} from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test, vi } from 'vitest'
import { unreadModelName } from '../../events/model-name.js'
import { TurnId } from '../../events/turn-id.js'
import type { SessionId } from '../../events/values.js'
import { createKeeperHost } from '../../host/host.js'
import type { ReplaceConversationInput } from '../../host/session-store.js'
import { connectKeeper } from '../../keeper/client.js'
import { catalogueSchema } from '../../providers/catalogue.js'
import { ClaudeEnvironment } from '../../providers/claude/environment.js'
import { fixtureProvider as claude } from '../../providers/claude/test/fixture-provider.js'
import { fixtureProvider as codex } from '../../providers/codex/test/fixture-provider.js'
import { askTurn } from '../ask-turn.js'
import { forkSession } from '../fork.js'
import { projectHistory } from '../history.js'
import { restoreTo } from '../restore.js'
import { summarize } from '../summarize.js'
import { handoff, switchSession } from '../switch.js'
import { TurnIndex } from '../turn-index.js'

const words = ['cinderleaf', 'quartzfinch', 'velvetquokka'] as const
const recall =
  'List only the code words I previously asked you to remember. Do not guess.'

const observeClaudePromptWrites = async (
  directory: string,
  question: string,
  recall: () => Promise<string>
) => {
  const keeper = await connectKeeper(directory)
  if (keeper === null) throw new Error('The replacement Keeper is unavailable.')
  const timeout = setTimeout(() => keeper.close(), 45_000)
  const ready = Promise.withResolvers<void>()
  try {
    if ((await keeper.identify()).firstSeq !== 0)
      throw new Error('The replacement Keeper record is incomplete.')
    const observe = async () => {
      const outcomes = new Map<number, string>()
      const prompts: { seq: number; content: string }[] = []
      let recallReceiptSeq: number | undefined
      for await (const item of keeper.watch(0)) {
        if (item.type === 'gap')
          throw new Error('The replacement Keeper record has a gap.')
        if (item.type === 'durable') {
          ready.resolve()
          if (
            recallReceiptSeq !== undefined &&
            (item.seq ?? -1) >= recallReceiptSeq
          )
            return prompts.map(prompt => ({
              ...prompt,
              outcome: outcomes.get(prompt.seq)
            }))
        }
        if (item.type !== 'entry') continue
        const { entry } = item
        if (entry.kind === 'write-outcome') {
          outcomes.set(entry.attemptSeq, entry.outcome)
          if (
            prompts.some(
              prompt =>
                prompt.seq === entry.attemptSeq && prompt.content === question
            )
          )
            recallReceiptSeq = entry.stamp.seq
        }
        if (entry.kind !== 'bytes' || entry.dir !== 'out') continue
        for (const line of Buffer.from(entry.bytes)
          .toString('utf8')
          .trim()
          .split('\n')) {
          const frame = JSON.parse(line)
          if (
            frame.kind === 'input' &&
            typeof frame.message?.message?.content === 'string'
          )
            prompts.push({
              seq: entry.stamp.seq,
              content: frame.message.message.content
            })
        }
      }
      throw new Error(
        'The replacement Keeper closed before the recall receipt was durable.'
      )
    }
    const prompts = observe()
    void prompts.catch(ready.reject)
    await ready.promise
    const [written, recalled] = await Promise.all([prompts, recall()])
    return { prompts: written, recalled }
  } finally {
    clearTimeout(timeout)
    keeper.close()
  }
}

type LiveProvider = 'codex' | 'claude'
const liveModel = (provider: LiveProvider) =>
  provider === 'codex' ? 'gpt-6.1-terra' : 'claude-haiku-5-5'
const liveSettings = (vendor: LiveProvider, root: string) =>
  vendor === 'codex'
    ? {
        executablePath: '/opt/homebrew/bin/codex',
        folder: root,
        model: 'gpt-6.1-terra',
        settings: { permission: 'supervised' },
        env: Object.fromEntries(
          ['HOME', 'PATH', 'TMPDIR', 'CODEX_HOME'].flatMap(key => {
            const value = process.env[key]
            return value === undefined ? [] : [[key, value]]
          })
        )
      }
    : {
        nodePath: process.execPath,
        workerPath: process.env['HYPER_CLAUDE_WORKER_PATH'],
        sdkDirectory: process.env['HYPER_CLAUDE_SDK_DIRECTORY'],
        pathToClaudeCodeExecutable: process.env['HYPER_CLAUDE_EXECUTABLE'],
        folder: root,
        env: ClaudeEnvironment.base({
          clientName: 'hyper-live-fixture'
        }),
        model: 'claude-haiku-5-5',
        permissionMode: 'default',
        askTools: ['Bash'],
        settingSources: []
      }

for (const [vendor, operation] of [
  ['codex', 'native'],
  ['codex', 'refused-fork'],
  ['claude', 'native'],
  ['claude', 'handoff'],
  ['claude', 'up'],
  ['claude', 'down'],
  ['codex', 'up'],
  ['codex', 'down']
] as const) {
  const direction =
    operation === 'up' || operation === 'down' ? operation : undefined
  const nativePrefix = operation === 'native'
  const enabled =
    process.env[
      vendor === 'codex' ? 'HYPER_CODEX_LIVE' : 'HYPER_CLAUDE_LIVE'
    ] === '1'
  test.skipIf(!enabled)(
    direction === undefined
      ? `${vendor} ${operation} restore keeps the prefix and drops the third word`
      : `${vendor} summarize ${direction} retains a fact from the collapsed span`,
    async () => {
      const root = await mkdtemp('/tmp/hyper-restore-')
      const socketRoot = join(root, 'socket')
      await mkdir(socketRoot, { mode: 0o700 })
      const provider = vendor === 'codex' ? codex() : claude()
      const failures: unknown[] = []
      const newHost = () =>
        createKeeperHost({
          nodeBinary: process.execPath,
          directory: join(root, 'host'),
          socketRoot,
          keeperBinary: join(
            process.cwd(),
            '../../keeper/target/debug/hyper-keeper'
          ),
          providers: [provider],
          onFailure(_sessionId, failure) {
            failures.push(failure)
          }
        })
      let host = newHost()
      const assertOldTurnTrimmed = async (sessionId: SessionId) => {
        const history = host.readHistory({ sessionId })
        const first = history.entries.find(
          entry => entry.type === 'batch' && entry.batch.ends.length > 0
        )
        if (first?.type !== 'batch')
          throw new Error('Missing the first settled turn.')
        const keeper = await connectKeeper(
          join(root, 'host', 'sessions', sessionId)
        )
        if (keeper === null)
          throw new Error('The source Keeper is unavailable.')
        try {
          await vi.waitFor(async () => {
            expect((await keeper.identify()).firstSeq).toBeGreaterThan(
              first.batch.savedSeq
            )
          })
        } finally {
          keeper.close()
        }
      }
      let sessionId: SessionId | undefined
      let preserveEvidence = false
      try {
        expect((await host.attach({ lockTimeoutMs: 5000 })).failed).toEqual([])
        sessionId = await host.createSession({
          providerId: provider.id,
          settings: liveSettings(vendor, root),
          declaredTools: { tools: [], hash: '' }
        })
        const id = sessionId
        const snapshot = () =>
          projectHistory(id, host.readHistory({ sessionId: id }))
        if (vendor === 'codex')
          await vi.waitFor(
            () => expect(snapshot().resume?.vendorSessionId).toBeTruthy(),
            { timeout: 20_000 }
          )
        const send = async (
          commandId: string,
          text: string,
          expectedTurns: number
        ) => {
          const result = await host.send({
            sessionId: id,
            id: commandId,
            command: { type: 'prompt', text }
          })
          expect(result).not.toHaveProperty('refused')
          await vi.waitFor(
            () => {
              expect(failures).toEqual([])
              const index = TurnIndex.build(snapshot().entries)
              expect(
                index.turns.filter(turn => turn.completed !== null)
              ).toHaveLength(expectedTurns)
            },
            { timeout: 35_000 }
          )
        }
        for (const [index, word] of words.entries())
          await send(
            `word-${index + 1}`,
            `Remember the code word ${word}. Reply with only OK; use no tools.`,
            index + 1
          )

        await assertOldTurnTrimmed(id)

        if (direction !== undefined) {
          const collapsed = direction === 'up' ? TurnId.nth(1) : TurnId.nth(3)
          const fact = direction === 'up' ? words[0] : words[2]
          const result = await summarize(
            host,
            {
              sessionId: id,
              direction,
              commandId: 'live-summary',
              writeTranscriptFile: true,
              at: { turnId: TurnId.nth(direction === 'up' ? 2 : 3) },
              instructions:
                'Preserve the exact spelling of every code word in the specified summarized range.'
            },
            {
              sessionDirectory: sessionId =>
                join(root, 'host', 'sessions', sessionId),
              scratchTarget: async source => ({
                ...source,
                declaredTools: { tools: [], hash: '' }
              })
            }
          )
          expect(result.collapsedTurnIds).toEqual([collapsed])
          expect(result.summary.toLowerCase()).toContain(fact)
          if (result.transcriptPath === null)
            throw new Error('No compaction transcript.')
          const transcript = await readFile(result.transcriptPath, 'utf8')
          expect(transcript).toContain(fact)
          expect(
            transcript
              .trim()
              .split('\n')
              .map(line => JSON.parse(line))
          ).toContainEqual(
            expect.objectContaining({
              turn: collapsed,
              type: 'user_message',
              text: expect.stringContaining(fact)
            })
          )
          const active = TurnIndex.activeItems(snapshot().entries, {})
          expect(
            active.flatMap(item => (item.kind === 'turn' ? [item.turn.id] : []))
          ).not.toContain(collapsed)
          expect(active.some(item => item.kind === 'compaction')).toBe(true)
          if (vendor === 'claude' && direction === 'down') {
            const question =
              'Read the conversation summary and find the code word recorded for turn T3. Return only its exact spelling.'
            expect(question.toLowerCase()).not.toContain(fact)
            const incarnation = snapshot().definition.incarnation
            const directory = join(
              root,
              'host',
              'sessions',
              id,
              'incarnations',
              incarnation
            )
            const { prompts, recalled } = await observeClaudePromptWrites(
              directory,
              question,
              () => askTurn(host, { sessionId: id, text: question })
            )
            await writeFile(
              join(root, 'claude-down-evidence.json'),
              JSON.stringify(
                {
                  incarnation,
                  summary: result.summary,
                  question,
                  recalled,
                  prompts
                },
                null,
                2
              )
            )
            expect(
              prompts,
              'exactly one handoff and one recall were written in order'
            ).toMatchObject([
              { content: expect.stringContaining(fact), outcome: 'written' },
              { content: question, outcome: 'written' }
            ])
            expect(recalled.toLowerCase()).toContain(fact)
          } else {
            expect(recall).not.toContain(fact)
            const recalled = await askTurn(host, {
              sessionId: id,
              text: recall
            })
            expect(recalled.toLowerCase()).toContain(fact)
          }
          return
        }

        const oldResume = snapshot().resume?.vendorSessionId
        expect(oldResume).toBeTruthy()
        const restoreHost = nativePrefix
          ? host
          : {
              ...host,
              async replaceConversation(request: ReplaceConversationInput) {
                if (request.mode.kind !== 'fork')
                  return host.replaceConversation(request)
                if (operation === 'refused-fork')
                  return host.replaceConversation({
                    ...request,
                    mode: {
                      kind: 'fork',
                      point: { kind: 'through-turn', turnId: 'not-a-real-turn' }
                    }
                  })
                return {
                  refused: {
                    code: 'fork-unsupported',
                    message: 'Fixture disables prefix forks.'
                  }
                }
              }
            }
        const restored = await restoreTo(restoreHost, {
          sessionId: id,
          commandId: 'native-restore',
          at: nativePrefix ? { turnId: TurnId.nth(3) } : { messageId: 'word-3' }
        })
        expect(restored).toMatchObject({
          nativePrefix,
          keptTurnIds: ['T1', 'T2'],
          discardedTurnIds: ['T3']
        })
        if (operation === 'refused-fork') {
          expect(
            host.getConversationReplacement({
              sessionId: id,
              operationId: 'prefix/native-restore'
            })
          ).toMatchObject({
            step: 'abandoned',
            refusal: { code: 'fork-failed' }
          })
        }
        const cut = snapshot()
        expect(cut.resume?.vendorSessionId).not.toBe(oldResume)
        expect(TurnIndex.activeItems(cut.entries)).toHaveLength(2)
        expect(
          cut.entries.some(
            entry => entry.type === 'session.restored' && entry.sessionId === id
          )
        ).toBe(true)

        if (!nativePrefix) {
          await host.release()
          host = newHost()
          expect((await host.attach({ lockTimeoutMs: 5000 })).failed).toEqual(
            []
          )
        }
        expect(recall).not.toContain(words[2])
        const recalled = await askTurn(host, { sessionId: id, text: recall })
        const memory = snapshot()
        if (!nativePrefix) {
          const prompts = memory.entries.filter(
            entry => entry.type === 'message.user'
          )
          expect(prompts.at(-1)).toMatchObject({ text: recall })
          expect(
            prompts.filter(prompt => prompt.kind === 'system')
          ).toHaveLength(0)
          expect(
            memory.entries.filter(entry => entry.type === 'session.handoff')
          ).toHaveLength(0)
        }
        const latest = TurnIndex.build(memory.entries).turns.at(-1)
        const reply = memory.entries.find(entry => entry.id === latest?.agent)
        expect(reply?.type).toBe('text.completed')
        if (reply?.type !== 'text.completed')
          throw new Error('The recall turn did not produce an answer.')
        expect(reply.text).toBe(recalled)
        const text = recalled.toLowerCase()
        expect(text).toContain(words[0])
        expect(text).toContain(words[1])
        expect(text).not.toContain(words[2])
      } catch (error) {
        preserveEvidence = vendor === 'claude' && direction === 'down'
        if (preserveEvidence)
          console.error(`Preserved Claude summarize-down evidence at ${root}`)
        throw error
      } finally {
        try {
          await host.stopAll()
          expect(await readdir(socketRoot)).toEqual([])
        } finally {
          await host.release()
          if (!preserveEvidence)
            await rm(root, { recursive: true, force: true })
        }
      }
    },
    180_000
  )
}

test.skipIf(
  ['HYPER_CLAUDE_LIVE', 'HYPER_CODEX_LIVE'].some(
    key => process.env[key] !== '1'
  )
)(
  'live Codex to Claude preserves a fact and switching back sends only missed turns',
  async () => {
    const root = await mkdtemp('/tmp/hyper-switch-')
    const socketRoot = join(root, 'socket')
    await mkdir(socketRoot, { mode: 0o700 })
    const host = createKeeperHost({
      nodeBinary: process.execPath,
      directory: join(root, 'host'),
      socketRoot,
      keeperBinary: join(
        process.cwd(),
        '../../keeper/target/debug/hyper-keeper'
      ),
      providers: [codex(), claude()]
    })
    let id: SessionId | undefined
    const operationIds = [
      'switch-claude',
      'switch-codex',
      'switch-fresh/switch-codex'
    ]
    try {
      expect((await host.attach({ lockTimeoutMs: 5_000 })).failed).toEqual([])
      const from = codex().id
      const to = claude().id
      const declaredTools = { tools: [], hash: '' }
      const sessionId = await host.createSession({
        providerId: from,
        settings: liveSettings('codex', root),
        declaredTools
      })
      id = sessionId
      const options = {
        catalogue: async (provider: string) =>
          catalogueSchema.parse({
            provider,
            plan: null,
            fetchedAt: 0,
            models: [
              {
                id: liveModel(provider === from ? 'codex' : 'claude'),
                maker: provider === from ? 'OpenAI' : 'Anthropic',
                family: null,
                version: null,
                displayName: provider,
                contextWindow: null,
                options: [
                  {
                    id: 'permission',
                    label: 'Permissions',
                    kind: 'select',
                    role: 'permission',
                    default: 'supervised',
                    apply: {
                      when: 'start',
                      unset: 'send-default',
                      scope: 'session'
                    },
                    choices: [{ id: 'supervised', label: 'Supervised' }]
                  }
                ]
              }
            ]
          }),
        nameModel: (_provider: string, model: string) => unreadModelName(model),
        canDeliverHandoff: () => true,
        target: async ({ provider }: { provider: string }) => ({
          providerId: provider === from ? from : to,
          settings: liveSettings(provider === from ? 'codex' : 'claude', root),
          declaredTools
        })
      }
      const waitForIdle = () =>
        vi.waitFor(
          () => expect(host.sessionSnapshot({ sessionId }).idle).toBe(true),
          { timeout: 25_000 }
        )
      const invoke = (text: string) => askTurn(host, { sessionId, text })
      const remember = (word: string) =>
        invoke(
          `Remember the code word ${word}. Reply with only OK; use no tools.`
        )
      const move = async (vendor: LiveProvider) => {
        const provider = vendor === 'codex' ? from : to
        const model = liveModel(vendor)
        const built = await handoff(
          host,
          { sessionId, provider, model },
          options
        )
        const { mode, turns, included, omitted, text, throughEventId } = built
        const result = await switchSession(
          host,
          {
            sessionId,
            provider,
            model,
            commandId: `switch-${vendor}`,
            handoff: text,
            throughEventId,
            built: { mode, turns, included, omitted }
          },
          options
        )
        await waitForIdle()
        return { built, result }
      }
      await vi.waitFor(
        () =>
          expect(
            host.sessionSnapshot({ sessionId }).resume?.vendorSessionId
          ).toBeTruthy(),
        { timeout: 20_000 }
      )
      await remember(words[0])
      const first = await move('claude')
      expect(first.result).toMatchObject({ mode: 'full', resumed: false })
      expect((await invoke(recall)).toLowerCase()).toContain(words[0])

      await remember(words[1])
      const second = await move('codex')
      expect(second.result).toMatchObject({ mode: 'delta', resumed: true })
      expect(second.built.included).not.toContain(TurnId.nth(1))
      expect(second.built.text).toContain(words[1])
      const projected = projectHistory(
        sessionId,
        host.readHistory({ sessionId })
      )
      expect(second.result.delivery.state).toBe('pending')
      expect(
        projected.entries.filter(entry => entry.type === 'session.handoff')
      ).toHaveLength(0)
      const reply = (
        await invoke(
          'List every code word mentioned in this conversation, including words in the handoff transcript. Return all the exact spellings you can find. Do not guess.'
        )
      ).toLowerCase()
      expect(reply).toContain(words[0])
      expect(reply).toContain(words[1])
    } finally {
      try {
        if (id !== undefined) {
          for (const operationId of operationIds) {
            const plan = host.getConversationReplacement({
              sessionId: id,
              operationId
            })
            if (
              plan !== undefined &&
              plan.step !== 'abandoned' &&
              plan.step !== 'committed'
            )
              await host.abandonConversationReplacement({
                sessionId: id,
                operationId
              })
          }
          expect(await host.stopAgent({ sessionId: id })).not.toHaveProperty(
            'refused'
          )
        }
      } finally {
        await host.release()
        await rm(root, { recursive: true, force: true })
      }
    }
  },
  180_000
)

for (const [vendor, feature, ephemeral] of [
  ['claude', 'forkSession', false],
  ['codex', 'forkSession', false],
  ['codex', 'forkSession', true],
  ['codex', 'ask', false]
] as const) {
  test.skipIf(
    process.env[
      vendor === 'codex' ? 'HYPER_CODEX_LIVE' : 'HYPER_CLAUDE_LIVE'
    ] !== '1'
  )(
    `live ${vendor} ${feature}${ephemeral ? ' ephemeral' : ''} ${feature === 'forkSession' ? 'keeps shared turns and isolates child turns' : 'answers its exact command turn'}`,
    async () => {
      const root = await mkdtemp('/tmp/hyper-conversation-')
      const socketRoot = join(root, 'socket')
      await mkdir(socketRoot, { mode: 0o700 })
      const provider = vendor === 'codex' ? codex() : claude()
      const openHost = () =>
        createKeeperHost({
          nodeBinary: process.execPath,
          directory: join(root, 'host'),
          socketRoot,
          keeperBinary: join(
            process.cwd(),
            '../../keeper/target/debug/hyper-keeper'
          ),
          providers: [provider]
        })
      let host = openHost()
      const sessions: SessionId[] = []
      const remember = (sessionId: SessionId, word: string) =>
        askTurn(host, {
          sessionId,
          text: `Remember this code word: ${word}. Reply with only OK and use no tools.`
        })
      try {
        expect((await host.attach({ lockTimeoutMs: 5000 })).failed).toEqual([])
        const parent = await host.createSession({
          providerId: provider.id,
          settings: liveSettings(vendor, root),
          declaredTools: { tools: [], hash: '' }
        })
        sessions.push(parent)
        if (feature === 'ask') {
          await remember(parent, words[0])
          const question =
            'Return only the exact code word from my previous message.'
          const reply = await askTurn(host, {
            sessionId: parent,
            text: question
          })
          expect(reply.trim().toLowerCase()).toBe(words[0])
          const history = host.readHistory({ sessionId: parent })
          const events = projectHistory(parent, history).entries
          const user = events.find(
            entry => entry.type === 'message.user' && entry.text === question
          )
          if (user?.type !== 'message.user')
            throw new Error('Ask did not record its prompt.')
          const start = history.entries
            .flatMap(entry =>
              entry.type === 'batch' ? (entry.batch.starts ?? []) : []
            )
            .find(item => item.commandId === user.messageId)
          expect(start).toBeDefined()
          const turn = TurnIndex.build(events).turns.find(
            item => item.vendorTurnId === start?.turnId
          )
          expect(turn?.you).toBe(user.id)
          expect(events.find(entry => entry.id === turn?.agent)).toMatchObject({
            type: 'text.completed',
            text: reply
          })
          return
        }

        await remember(parent, words[0])
        await remember(parent, words[1])
        // Advance the Keeper past the first two turn boundaries before
        // asking the vendor to fork at T2.
        for (let i = 0; i < 5; i++)
          await askTurn(host, {
            sessionId: parent,
            text: 'Reply with only OK, and use no tools.'
          })
        const sourceHistory = host.readHistory({ sessionId: parent })
        const before = projectHistory(parent, sourceHistory).entries
        const times = before.map(entry => entry.at)
        expect(
          times.every(at => at > Date.UTC(2020, 0, 1) && at <= Date.now())
        ).toBe(true)
        expect(times).toEqual([...times].sort((a, b) => a - b))
        const index = TurnIndex.build(before)
        for (const turn of index.turns) {
          const started = before.find(entry => entry.id === turn.started)
          const completed = before.find(entry => entry.id === turn.completed)
          expect(started).toBeDefined()
          expect(completed?.at).toBeGreaterThan(started?.at ?? Infinity)
        }
        const childBefore = host.sessionSnapshot({ sessionId: parent }).child
        await host.release()
        host = openHost()
        expect((await host.attach({ lockTimeoutMs: 5000 })).failed).toEqual([])
        expect(host.sessionSnapshot({ sessionId: parent }).child).toEqual(
          childBefore
        )
        expect(
          projectHistory(parent, host.readHistory({ sessionId: parent }))
            .entries
        ).toEqual(before)
        const boundaries = sourceHistory.entries.flatMap(entry =>
          entry.type === 'batch' && entry.batch.ends.length > 0
            ? [entry.batch.savedSeq]
            : []
        )
        expect(boundaries).toHaveLength(7)
        const sourceKeeper = await connectKeeper(
          join(root, 'host', 'sessions', parent)
        )
        if (sourceKeeper === null)
          throw new Error('The source Keeper is unavailable.')
        try {
          await vi.waitFor(async () => {
            expect((await sourceKeeper.identify()).firstSeq).toBeGreaterThan(
              boundaries[1] ?? Infinity
            )
          })
        } finally {
          sourceKeeper.close()
        }
        const parentHandle = host.sessionSnapshot({ sessionId: parent }).resume
          ?.vendorSessionId
        expect(parentHandle).toBeTruthy()
        const result = await forkSession(host, {
          sessionId: parent,
          throughTurn: TurnId.nth(2),
          ephemeral
        })
        const child = result.sessionId as SessionId
        sessions.push(child)
        expect(child).not.toBe(parent)
        expect(result.ephemeral).toBe(ephemeral)
        if (ephemeral) {
          const worker = host.sessionSnapshot({ sessionId: child }).child
          expect(worker).toBeDefined()
          await host.release()
          host = openHost()
          expect((await host.attach({ lockTimeoutMs: 5000 })).failed).toEqual(
            []
          )
          expect(host.sessionSnapshot({ sessionId: child }).child).toEqual(
            worker
          )
        }
        const childHistory = projectHistory(
          child,
          host.readHistory({ sessionId: child })
        )
        expect(TurnIndex.activeItems(childHistory.entries)).toHaveLength(2)
        expect(childHistory.entries).toContainEqual(
          expect.objectContaining({
            type: 'session.forked',
            sessionId: child,
            from: expect.objectContaining({ sessionId: parent, ephemeral })
          })
        )
        await remember(child, words[2])
        const question =
          'List all exact code words from my earlier messages. Include every word you can find. Do not guess.'
        const childReply = (
          await askTurn(host, { sessionId: child, text: question })
        ).toLowerCase()
        for (const word of words) expect(childReply).toContain(word)
        const childHandle = host.sessionSnapshot({ sessionId: child }).resume
          ?.vendorSessionId
        expect(childHandle).toBeTruthy()
        expect(childHandle).not.toBe(parentHandle)

        const parentOnly = 'amberibis'
        await remember(parent, parentOnly)
        const parentReply = (
          await askTurn(host, { sessionId: parent, text: question })
        ).toLowerCase()
        for (const word of [words[0], words[1], parentOnly])
          expect(parentReply).toContain(word)
        expect(question).not.toContain(words[2])
        expect(parentReply).not.toContain(words[2])
        expect(
          host.sessionSnapshot({ sessionId: parent }).resume?.vendorSessionId
        ).toBe(parentHandle)
        expect(
          projectHistory(
            parent,
            host.readHistory({ sessionId: parent })
          ).entries.some(
            entry =>
              entry.type === 'message.user' && entry.text.includes(words[2])
          )
        ).toBe(false)
      } finally {
        try {
          for (const sessionId of sessions.reverse())
            expect(await host.stopAgent({ sessionId })).not.toHaveProperty(
              'refused'
            )
        } finally {
          await host.release()
          await rm(root, { recursive: true, force: true })
        }
      }
    },
    180_000
  )
}
