import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { crc32, deflateSync } from 'node:zlib'
import { type CommandList, commandListSchema } from '../events/commands.js'
import { accountLimitsSchema } from '../events/schema.js'
import {
  createSessionManager,
  HyperFailure,
  type SharedEntry
} from '../index.js'
import { Catalogue } from '../providers/catalogue.js'
import {
  assertHistory,
  count,
  hostServerOf,
  lowestSelection,
  noTools,
  open,
  permissionChoices,
  processes,
  promptTurn,
  replies,
  startSelection,
  turns,
  until,
  withTreeReports,
  word
} from './fixture.js'
import { standardKeeper } from './keeper.js'
import { harnessModel } from './model-evidence.js'
import { alive, recordOf } from './os.js'
import { providers } from './providers.js'
import { watchCaseRequests } from './requests.js'

type Context = { root: string; id: string; mcp: string }

/** A raw frame's streamed text: its `text` and `delta` strings, in order. */
const streamedText = (value: unknown, key?: string): string =>
  typeof value === 'string'
    ? key === 'text' || key === 'delta'
      ? value
      : ''
    : Array.isArray(value)
      ? value.map(item => streamedText(item, key)).join('')
      : value !== null && typeof value === 'object'
        ? Object.entries(value)
            .map(([name, item]) => streamedText(item, name))
            .join('')
        : ''

/** E2's idle time: HYPER_STANDARD_IDLE_MS, 10 minutes by default. */
export const idleMs = () =>
  Number(process.env['HYPER_STANDARD_IDLE_MS'] ?? 600_000)
type Case = (context: Context) => Promise<void>

const pngChunk = (type: string, data: Buffer): Buffer => {
  const body = Buffer.concat([Buffer.from(type), data])
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length)
  const sum = Buffer.alloc(4)
  sum.writeUInt32BE(crc32(body))
  return Buffer.concat([length, body, sum])
}

/**
 * A 48x48 PNG of random pixels, as base64: about 7 KB, which does not
 * compress. Small and larger images have reached Hyper in different forms
 * (Cursor's worker), so the case uses one well past a few hundred bytes.
 */
const picturePng = (): string => {
  const size = 48
  const header = Buffer.alloc(13)
  header.writeUInt32BE(size, 0)
  header.writeUInt32BE(size, 4)
  header[8] = 8
  header[9] = 2
  const rows = Buffer.concat(
    Array.from({ length: size }, () =>
      Buffer.concat([Buffer.from([0]), randomBytes(size * 3)])
    )
  )
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', header),
    pngChunk('IDAT', deflateSync(rows)),
    pngChunk('IEND', Buffer.alloc(0))
  ]).toString('base64')
}

// The harnesses' own question tools, approved when a harness asks first.
const questionTools = /AskUserQuestion|ask_?user|request_user_input|question/i
const originalTool = 'read_host_word'
const replacementTool = 'read_replacement_word'

const assertHostTools = (
  entries: readonly SharedEntry[],
  expected: readonly { name: string; output: string }[]
) => {
  const starts = entries.filter(entry => entry.type === 'tool.started')
  // A model can remember the removed name and attempt a call the harness rejects.
  const replacement = entries.findIndex(
    entry => entry.type === 'message.user' && entry.messageId === 'replacement'
  )
  const unavailableCalls = new Set(
    replacement < 0
      ? []
      : entries
          .slice(replacement + 1)
          .filter(entry => entry.type === 'tool.started')
          .filter(
            entry =>
              entry.kind !== 'host' &&
              entry.name.endsWith(originalTool) &&
              entries.some(
                end =>
                  end.type === 'tool.completed' &&
                  end.toolCallId === entry.toolCallId &&
                  end.status === 'failed'
              )
          )
          .map(entry => entry.toolCallId)
  )
  // Include vendor mirrors that aren't labelled as host tools.
  const hostStarts = starts.filter(
    entry =>
      !unavailableCalls.has(entry.toolCallId) &&
      (entry.kind === 'host' ||
        entry.name.endsWith(originalTool) ||
        entry.name.endsWith(replacementTool))
  )
  const callIds = new Set(hostStarts.map(entry => entry.toolCallId))
  const ends = entries
    .filter(entry => entry.type === 'tool.completed')
    .filter(
      entry =>
        callIds.has(entry.toolCallId) ||
        expected.some(({ output }) => entry.output === output)
    )
  const diagnostic = JSON.stringify({ starts, ends }, null, 2)
  assert.deepEqual(
    hostStarts.map(({ kind, name }) => ({ kind, name })),
    expected.map(({ name }) => ({ kind: 'host', name })),
    diagnostic
  )
  assert.deepEqual(
    ends.map(({ toolCallId, status, output }) => ({
      toolCallId,
      status,
      output
    })),
    expected.map(({ output }, index) => ({
      toolCallId: hostStarts[index]?.toolCallId,
      status: 'completed',
      output
    })),
    diagnostic
  )
  assert.equal(
    new Set(hostStarts.map(entry => entry.toolCallId)).size,
    expected.length,
    diagnostic
  )
}

const modelCase = (root: string, id: string) => {
  const entry = providers[id]
  assert.ok(entry)
  const provider = entry.create(root)
  const catalogue = provider.models?.catalogue?.bind(provider.models)
  assert.ok(catalogue, `${id} does not offer a catalogue`)
  let hidden: string | undefined
  const opened = createSessionManager({
    dataDirectory: root,
    ...standardKeeper(),
    providers: [
      {
        ...provider,
        models: {
          ...provider.models,
          async catalogue(options) {
            const listed = await catalogue(options)
            if (hidden === undefined) return listed
            const { defaultModelId, ...rest } = listed
            return {
              ...rest,
              ...(defaultModelId === undefined || defaultModelId === hidden
                ? {}
                : { defaultModelId }),
              models: listed.models.filter(model => model.id !== hidden)
            }
          }
        }
      }
    ]
  }).then(manager => watchCaseRequests(withTreeReports(manager), {}))
  const selection = async (manager: Awaited<typeof opened>) => {
    const listed = await manager.listCatalogue({ provider: id })
    const small = entry.model
    const model = listed.models.find(item =>
      typeof small === 'string' ? item.id === small : small.test(item.id)
    )
    assert.ok(model, `Small model unavailable for ${id}`)
    const effortOption = model.options.find(option => option.id === 'effort')
    const efforts =
      effortOption?.kind === 'select'
        ? effortOption.choices.filter(
            choice => choice.unavailable === undefined
          )
        : []
    const effort =
      entry.effort ??
      efforts.find(choice => choice.id !== effortOption?.default)?.id ??
      efforts[0]?.id
    const permission = permissionChoices(model).find(
      choice => choice.id === 'full'
    )?.id
    const selection = Catalogue.resolve(listed, {
      model: model.id,
      settings: {
        ...(effort === undefined ? {} : { effort }),
        ...(permission === undefined ? {} : { permission })
      }
    })
    const variant = model.options
      .flatMap(option =>
        option.kind === 'select'
          ? option.choices.filter(
              choice => choice.id === selection.settings[option.id]
            )
          : []
      )
      .find(choice => choice.vendorId !== undefined)
    return { selection, vendorModel: variant?.vendorId ?? selection.model }
  }
  return {
    open: opened,
    selection,
    hide(model: string) {
      hidden = model
    }
  }
}

const modelRefusal = async (
  provider: string,
  attempt: () => Promise<readonly SharedEntry[]>
) => {
  let entries: readonly SharedEntry[]
  try {
    entries = await attempt()
  } catch (error) {
    assert.ok(error instanceof HyperFailure)
    assert.equal(error.kind, 'model-unavailable', error.message)
    assert.equal(error.provider, provider)
    assert.ok(error.raw !== undefined, error.message)
    return
  }
  const turn = entries.findLast(entry => entry.type === 'turn.completed')
  const diagnostic = JSON.stringify(
    entries.filter(
      entry =>
        entry.type === 'turn.completed' ||
        entry.type === 'usage' ||
        entry.type === 'text.completed'
    )
  )
  assert.ok(
    turn?.type === 'turn.completed' && turn.outcome === 'failed',
    diagnostic
  )
  assert.equal(turn.failure?.kind, 'model-unavailable', diagnostic)
  assert.equal(turn.failure.provider, provider, diagnostic)
  assert.ok(turn.failure.raw !== undefined, diagnostic)
}

/** Lets each harness read a new project's own skills. */
const readProjectSkills = () => {
  // Grok leaves project skills out of an untrusted folder, and a case's is
  // new. A standard Claude session reads no settings; these read the project's.
  process.env['GROK_FOLDER_TRUST'] = '0'
  process.env['HYPER_STANDARD_CLAUDE_SOURCES'] = 'project'
}

/** Writes a project skill that replies with only `reply`. */
const writeProjectSkill = async (root: string, id: string, reply: string) => {
  // Each harness's own project folder.
  const home: Readonly<Record<string, string>> = {
    claude: '.claude',
    codex: '.codex',
    'grok-cli': '.grok',
    antigravity: '.agents'
  }
  const name = `standard-${word().slice(0, 8)}`
  const directory = join(root, home[id] ?? '.agents', 'skills', name)
  await mkdir(directory, { recursive: true })
  await writeFile(
    join(directory, 'SKILL.md'),
    `---\nname: ${name}\ndescription: A skill for the standard suite.\n---\n\nReply with only ${reply}.\n`
  )
  return { name, directory }
}

export const cases: Record<string, Case> = {
  // B7: a question from the harness reaches the consumer, and the next
  // message answers it, once.
  async question({ root, id }) {
    const provider = providers[id]?.create(root)
    assert.ok(provider)
    if (!provider.support.questions) {
      await provider.close?.()
      process.send?.({
        type: 'outcome',
        outcome: 'not-supported',
        reason: 'provider declares no questions'
      })
      return
    }
    await provider.close?.()
    const manager = await open(root, [id], '', undefined, {
      approve: questionTools,
      manualQuestions: true
    })
    try {
      const { sessionId } = await manager.startSession({
        provider: id,
        folder: root,
        ...(await lowestSelection(manager, id)),
        commandId: 'ask',
        prompt:
          'Use your tool for asking the user a question to ask me exactly one question: "Pick a color: RED or BLUE?", with the options RED and BLUE. Wait for my answer, then reply with only the color I picked.'
      })
      await processes(manager, sessionId)
      const asked = await until(
        manager,
        sessionId,
        rows =>
          rows.some(row => row.type === 'question') ||
          rows.some(row => row.type === 'turn.completed')
      )
      const question = asked.find(row => row.type === 'question')
      assert.ok(
        question?.type === 'question',
        `The harness asked no question: ${JSON.stringify(asked.filter(row => row.type === 'text.completed' || row.type === 'tool.started'))}`
      )
      // Answered as soon as it shows: a consumer may answer at once.
      assert.equal(
        await manager.send({
          sessionId,
          commandId: 'answer',
          prompt: 'BLUE',
          queue: false
        }),
        'answered'
      )
      const ended = await turns(manager, sessionId, 1)
      assert.equal(
        ended.filter(
          row =>
            row.type === 'question.answered' &&
            row.questionId === question.questionId
        ).length,
        1
      )
      assert.match(replies(ended), /BLUE/i)
    } finally {
      await manager.close()
    }
  },

  // B11: signed out, the error says so: status not signed in, and a start
  // fails with the signed-out kind, the provider, and the vendor's own error.
  // Only in a HOME the machine declares signed out (HYPER_STANDARD_SIGNED_OUT).
  async 'signed-out'({ root, id }) {
    if (process.env['HYPER_STANDARD_SIGNED_OUT'] !== '1') {
      process.send?.({
        type: 'outcome',
        outcome: 'not-run',
        reason: 'needs a HOME with no sign-ins (HYPER_STANDARD_SIGNED_OUT=1)'
      })
      return
    }
    const manager = await open(root, [id], '')
    try {
      const status = await manager.status({ provider: id })
      if (status.status === 'not-installed') {
        process.send?.({
          type: 'outcome',
          outcome: 'not-run',
          reason: 'not installed on this machine'
        })
        return
      }
      assert.equal(status.status, 'not-signed-in', JSON.stringify(status))
      const entry = providers[id]
      const model = typeof entry?.model === 'string' ? entry.model : 'default'
      const signedOut = (failure: {
        kind: string
        provider?: string | undefined
        raw?: unknown
        message: string
      }) => {
        assert.ok(
          failure.kind === 'signed-out' || failure.kind === 'unauthorized',
          `${failure.kind}: ${failure.message}`
        )
        assert.equal(failure.provider, id)
        assert.ok(failure.raw !== undefined, failure.message)
      }
      try {
        const { sessionId } = await manager.startSession({
          provider: id,
          folder: root,
          model,
          settings: { permission: 'full' },
          commandId: 'hello',
          prompt: noTools('Reply with only OK.')
        })
        const ended = await turns(manager, sessionId, 1)
        const turn = ended.findLast(row => row.type === 'turn.completed')
        assert.ok(
          turn?.type === 'turn.completed' &&
            turn.outcome === 'failed' &&
            turn.failure !== undefined,
          'A signed-out start completed a turn'
        )
        signedOut(turn.failure)
      } catch (error) {
        if (!(error instanceof HyperFailure)) throw error
        signedOut(error)
      }
    } finally {
      await manager.close()
    }
  },

  // A1: on a signed-in machine status says ready, and asking starts nothing.
  async status({ root, id }) {
    const manager = await open(root, [id], '')
    try {
      const status = await manager.status({ provider: id })
      assert.equal(status.status, 'ready', JSON.stringify(status))
      assert.deepEqual(await manager.listSessions(), [])
      if ('plan' in status && status.plan)
        process.send?.({
          type: 'observed',
          name: 'plan',
          value: String(status.plan)
        })
    } finally {
      await manager.close()
    }
  },

  // B7: a harness's question about trusting the folder reaches the consumer
  // as an approval it doesn't wait on: the session doesn't wait, a turn runs
  // with it open, and declining it leaves the folder's own setup out. The
  // suite never trusts: a yes writes the person's real trust store.
  async 'folder-trust'({ root, id }) {
    if (id !== 'grok-cli') {
      process.send?.({
        type: 'outcome',
        outcome: 'not-supported',
        reason: 'no folder-trust question from this harness'
      })
      return
    }
    delete process.env['GROK_FOLDER_TRUST']
    const name = `standard-trust-${word().slice(0, 6)}`
    await mkdir(join(root, '.grok', 'commands'), { recursive: true })
    await writeFile(
      join(root, '.grok', 'commands', `${name}.md`),
      '---\ndescription: A project command for the standard suite.\n---\nReply with only MAPLE.\n'
    )
    const manager = await open(root, [id], '')
    try {
      const start = await startSelection(manager, id)
      const { sessionId } = await manager.startSession({
        provider: id,
        folder: root,
        model: start.model,
        settings: start.settings,
        commandId: 'open',
        prompt: ''
      })
      const rows = await until(manager, sessionId, entries =>
        entries.some(
          entry =>
            entry.type === 'approval.requested' &&
            entry.subject.kind === 'folder-trust'
        )
      )
      const asked = rows.find(
        entry =>
          entry.type === 'approval.requested' &&
          entry.subject.kind === 'folder-trust'
      )
      assert.ok(asked?.type === 'approval.requested')
      assert.equal(asked.blocking, false)
      assert.equal(asked.turnId, undefined)
      assert.ok(asked.request !== undefined, 'The harness request is missing')
      assert.ok(
        asked.subject.kind === 'folder-trust' &&
          asked.subject.gates.includes('skills'),
        `Unexpected gates: ${JSON.stringify(asked.subject)}`
      )
      const before = await manager.getSession({ sessionId })
      assert.notEqual(before.state, 'waiting')
      assert.deepEqual(before.openNonBlockingApprovalIds, [asked.approvalId])
      await manager.send({
        sessionId,
        commandId: 'hello',
        prompt: noTools('Reply with only MAPLE.')
      })
      await turns(manager, sessionId, 1)
      const after = await manager.getSession({ sessionId })
      assert.deepEqual(
        after.openNonBlockingApprovalIds,
        [asked.approvalId],
        'A turn closed the folder-trust question'
      )
      const answer = await manager.answerApproval({
        sessionId,
        approvalId: asked.approvalId,
        choiceId: 'decline',
        commandId: 'decline'
      })
      assert.equal(answer.outcome, 'declined')
      const list = await manager.listCommands({ sessionId })
      assert.equal(
        list.commands.some(command => command.name === name),
        false,
        'A declined folder still listed its project command'
      )
    } finally {
      await manager.close()
    }
  },

  // A4: the plan's limits come from the vendor, with its raw answer, or the
  // provider says there are none to report.
  async limits({ root, id }) {
    const manager = await open(root, [id], '')
    try {
      const limits = await manager.planLimits({ provider: id })
      if (limits === null) {
        process.send?.({
          type: 'outcome',
          outcome: 'not-supported',
          reason: 'no plan limits to report'
        })
        return
      }
      accountLimitsSchema.parse(limits)
      assert.ok(limits.raw !== null, 'The limits carry no vendor answer')
      process.send?.({
        type: 'observed',
        name: 'limits',
        value: `${limits.windows.length} window(s)`
      })
    } finally {
      await manager.close()
    }
  },

  // A6: a skill written into the project shows in the harness's own list, as
  // a project entry with the text that runs it; a provider that lists
  // nothing, or not without a session, says so by its stated error. Parts:
  // the list with no session, and a skill written after the session started.
  async commands({ root, id }) {
    const entry = providers[id]
    assert.ok(entry)
    readProjectSkills()
    const support = entry.create(root).support.commands
    const part = (name: string, outcome: string, reason?: string) =>
      process.send?.({ type: 'part', name, outcome, reason })
    const written: string[] = []
    const write = async () => {
      const { name, directory } = await writeProjectSkill(root, id, 'MAPLE')
      written.push(directory)
      return name
    }
    const refusal = async (
      call: Promise<unknown>,
      capability: string
    ): Promise<void> => {
      const error = await call.then(
        () => undefined,
        (cause: unknown) => cause
      )
      assert.ok(error instanceof HyperFailure, `Expected a refusal: ${error}`)
      assert.equal(error.kind, 'unsupported-by-provider')
      assert.equal(error.capability, capability)
    }
    const find = (list: CommandList, name: string) => {
      commandListSchema.parse(list)
      assert.ok(list.raw !== null, 'The list carries no vendor answer')
      return list.commands.find(command => command.name === name)
    }
    const listed = (list: CommandList, name: string) => {
      const found = find(list, name)
      assert.ok(found, `The project skill ${name} is not listed`)
      assert.equal(found.source, entry.noCommandSources ? undefined : 'project')
      assert.match(found.invoke ?? '', new RegExp(`^[/$]${name}$`))
      return list.commands.length
    }
    const first = await write()
    try {
      const manager = await open(root, [id], '')
      try {
        const withoutSession = manager.listCommands({
          provider: id,
          folder: root
        })
        if (support === false) {
          await refusal(withoutSession, 'commands')
          process.send?.({
            type: 'outcome',
            outcome: 'not-supported',
            reason: 'provider declares no commands'
          })
          return
        }
        if (support.withoutSession) {
          const total = listed(await withoutSession, first)
          assert.deepEqual(await manager.listSessions(), [])
          process.send?.({
            type: 'observed',
            name: 'commands',
            value: `${total} without a session`
          })
          part('without-session', 'pass')
        } else {
          await refusal(withoutSession, 'commands.withoutSession')
          part(
            'without-session',
            'not-supported',
            'provider declares no commands without a session'
          )
        }
        // The turn only has to reply, so it runs at the lowest level.
        const { sessionId } = await manager.startSession({
          provider: id,
          folder: root,
          ...(await lowestSelection(manager, id)),
          commandId: 'hello',
          prompt: noTools('Reply with only MAPLE.')
        })
        await processes(manager, sessionId)
        await turns(manager, sessionId, 1)
        const total = listed(await manager.listCommands({ sessionId }), first)
        process.send?.({
          type: 'observed',
          name: 'session commands',
          value: String(total)
        })
        // A skill written while the session's agent runs is in its next list.
        if (entry.noCommandChanges) {
          part('late-skill', 'not-supported', 'harness announces no change')
          return
        }
        const late = await write()
        const startedAt = Date.now()
        for (;;) {
          const list = await manager.listCommands({ sessionId })
          if (find(list, late) !== undefined) {
            listed(list, late)
            break
          }
          assert.ok(
            Date.now() - startedAt < 60_000,
            `The skill ${late} written after the session started is not listed`
          )
          await new Promise(resolve => setTimeout(resolve, 1_000))
        }
        part('late-skill', 'pass')
      } finally {
        await manager.close()
      }
    } finally {
      // A not-supported outcome keeps the case's folder, so the skills go here.
      for (const directory of written)
        await rm(directory, { recursive: true, force: true })
    }
  },

  // A6: a skill the harness runs from `$name` in a message's text runs from
  // the middle of a sentence. The marker is only in the skill's own file, and
  // the turn uses no tool, so the harness itself gave the skill to the model.
  async 'skill-from-text'({ root, id }) {
    const entry = providers[id]
    assert.ok(entry)
    readProjectSkills()
    const notSupported = (reason: string): void => {
      process.send?.({ type: 'outcome', outcome: 'not-supported', reason })
    }
    const provider = entry.create(root)
    const commands = provider.support.commands
    await provider.close?.()
    if (commands === false) return notSupported('provider declares no commands')
    if (!commands.withoutSession)
      return notSupported('provider declares no commands without a session')
    const marker = `SKILL${word().slice(0, 10).toUpperCase()}`
    const written = await writeProjectSkill(root, id, marker)
    try {
      const manager = await open(root, [id], '')
      try {
        const list = await manager.listCommands({
          provider: id,
          folder: root
        })
        const skill = list.commands.find(
          command => command.name === written.name
        )
        assert.ok(skill, `The project skill ${written.name} is not listed`)
        if (!skill.invoke?.startsWith('$'))
          return notSupported('the harness runs no skill from $name')
        const { sessionId } = await manager.startSession({
          provider: id,
          folder: root,
          ...(await lowestSelection(manager, id)),
          commandId: 'skill',
          prompt: noTools(`For this reply, use ${skill.invoke} please.`)
        })
        await processes(manager, sessionId)
        const entries = await turns(manager, sessionId, 1)
        const diagnostic = JSON.stringify(entries, null, 2)
        assert.ok(replies(entries).includes(marker), diagnostic)
        assert.equal(count(entries, 'tool.started'), 0, diagnostic)
      } finally {
        await manager.close()
      }
    } finally {
      // A not-supported outcome keeps the case's folder, so the skill goes here.
      await rm(written.directory, { recursive: true, force: true })
    }
  },

  // A5: a request this run made shows in the harness's own usage history,
  // marked as Hyper's.
  async 'usage-history'({ root, id }) {
    const manager = await open(root, [id], '')
    try {
      const since = Date.now()
      const { sessionId } = await manager.startSession({
        provider: id,
        folder: root,
        ...(await lowestSelection(manager, id)),
        commandId: 'hello',
        prompt: noTools('Reply with only OK.')
      })
      await processes(manager, sessionId)
      await turns(manager, sessionId, 1)
      const first = await manager.usageHistory({ timeZone: 'UTC', since })
      if (!first.sources.some(source => source.provider === id)) {
        process.send?.({
          type: 'outcome',
          outcome: 'not-supported',
          reason: 'provider reads no usage history'
        })
        return
      }
      // The harness writes its history file on its own schedule.
      for (let attempt = 0; ; attempt++) {
        const history =
          attempt === 0
            ? first
            : await manager.usageHistory({ timeZone: 'UTC', since })
        const mine = history.rows.filter(
          row => row.provider === id && row.inHyper && row.requests > 0
        )
        if (mine.length > 0) {
          assert.ok(
            mine.some(row => row.tokens.input + row.tokens.output > 0),
            JSON.stringify(mine)
          )
          return
        }
        assert.ok(
          attempt < 30,
          `No usage recorded: ${JSON.stringify(history.rows)}`
        )
        await new Promise(resolve => setTimeout(resolve, 2_000))
      }
    } finally {
      await manager.close()
    }
  },

  // E2: a long idle doesn't end the agent; the same agent answers after it.
  async idle({ root, id }) {
    const manager = await open(root, [id], '')
    try {
      const { sessionId } = await manager.startSession({
        provider: id,
        folder: root,
        ...(await lowestSelection(manager, id)),
        commandId: 'hello',
        prompt: noTools('Reply with only OK.')
      })
      const { agent } = await processes(manager, sessionId)
      await turns(manager, sessionId, 1)
      const before = await recordOf(agent)
      assert.ok(before)
      await new Promise(resolve => setTimeout(resolve, idleMs()))
      assert.ok(await alive(before), 'The agent ended while idle')
      const after = await promptTurn(
        manager,
        sessionId,
        'after-idle',
        noTools('Reply with only AWAKE.')
      )
      assert.match(replies(after), /AWAKE/i)
      assert.equal(
        (await manager.getSession({ sessionId })).process?.pid,
        agent
      )
    } finally {
      await manager.close()
    }
  },

  async reply({ root, id }) {
    const manager = await open(root, [id], '')
    try {
      const { sessionId } = await manager.startSession({
        provider: id,
        folder: root,
        ...(await lowestSelection(manager, id)),
        commandId: 'hello',
        // The reply word is not in the prompt, so an echo of it carries no reply.
        prompt: noTools(
          'Reply with only the word MAP followed by LE, as one word.'
        )
      })
      await processes(manager, sessionId)
      const entries = await turns(manager, sessionId, 1)
      // A model may say what it is about to do first ("I'll check…"): the
      // reply is its last line, and that line is the word alone.
      const lines = replies(entries)
        .split('\n')
        .map(line => line.trim())
        .filter(line => line.length > 0)
      assert.match(lines.at(-1) ?? '', /^MAPLE[.!]?$/i)
      assertHistory(entries, ['hello'])
      // B3: the harness's own frames are there too, carrying the reply. A
      // harness may stream the word in pieces ("MAP", "LE"), so the frames'
      // streamed text is also read together, in order.
      const raw: unknown[] = []
      await manager.read({ sessionId, raw: true }, entry => {
        if (entry.type === 'raw') raw.push(entry.frame)
      })
      assert.ok(
        raw.some(frame => /MAPLE/i.test(JSON.stringify(frame))) ||
          /MAPLE/i.test(raw.map(frame => streamedText(frame)).join('')),
        'No raw frame carries the reply'
      )
    } finally {
      await manager.close()
    }
  },

  async 'unlisted-model'({ root, id }) {
    const fixture = modelCase(root, id)
    const manager = await fixture.open
    try {
      const { selection, vendorModel } = await fixture.selection(manager)
      fixture.hide(selection.model)
      const { sessionId } = await manager.startSession({
        sessionId: 'unlisted',
        provider: id,
        folder: root,
        ...selection,
        prompt: noTools('Reply only OK.'),
        commandId: 'hello'
      })
      await processes(manager, sessionId)
      const entries = await turns(manager, sessionId, 1)
      assert.match(replies(entries), /^OK[.!]?$/i)
      let actual: string | undefined
      await manager.read({ sessionId, raw: true }, entry => {
        if (entry.type === 'raw')
          actual = harnessModel(id, entry.frame) ?? actual
      })
      if (actual === undefined) process.send?.({ type: 'model-unconfirmed' })
      else assert.equal(actual, vendorModel, 'Harness-reported model')
      const reported = await manager.getSession({ sessionId })
      assert.equal(reported.model, selection.model)
      for (const [name, value] of Object.entries(selection.settings))
        assert.equal(reported.settings[name], value, `Reported ${name}`)
    } finally {
      await manager.close()
    }
  },

  async 'missing-model'({ root, id }) {
    const fixture = modelCase(root, id)
    const manager = await fixture.open
    try {
      const { selection } = await fixture.selection(manager)
      const model = `hyper-missing-${word().slice(0, 12)}`
      const missing = { sessionId: 'missing-model' }
      await modelRefusal(id, async () => {
        await manager.startSession({
          ...missing,
          provider: id,
          folder: root,
          ...selection,
          model,
          prompt: noTools('Reply only OK.'),
          commandId: 'missing-start'
        })
        return turns(manager, missing.sessionId, 1)
      })
      const session = await manager.startSession({
        sessionId: 'change-model',
        provider: id,
        folder: root,
        ...selection,
        prompt: noTools('Reply only OK.'),
        commandId: 'hello'
      })
      await processes(manager, session.sessionId)
      assert.match(
        replies(await turns(manager, session.sessionId, 1)),
        /^OK[.!]?$/i
      )
      await modelRefusal(id, async () => {
        await manager.changeSelection({
          ...session,
          model,
          settings: selection.settings
        })
        await manager.send({
          queue: false,
          ...session,
          commandId: 'missing-change',
          prompt: noTools('Reply only OK.')
        })
        return turns(manager, session.sessionId, 2)
      })
    } finally {
      await manager.close()
    }
  },

  async helper({ root, id }) {
    const helperWord = `HELPER${word().slice(0, 10).toUpperCase()}`
    const mainWord = `MAIN${word().slice(0, 10).toUpperCase()}`
    let manager = await open(root, [id], '')
    try {
      const session = await manager.startSession({
        provider: id,
        folder: root,
        // Full: the sub-agent runs a shell command with no one to approve it.
        ...(await startSelection(manager, id)),
        ...(providers[id]?.helperModel === undefined
          ? {}
          : { model: providers[id].helperModel }),
        commandId: 'helper-turn',
        prompt: `Start exactly one foreground sub-agent, with run_in_background false. Ask it to run the shell command node say.mjs ${helperWord} and reply with that word. Wait for it to finish. Then reply with only ${mainWord}; do not repeat the helper's word.`
      })
      await processes(manager, session.sessionId)
      const entries = await until(
        manager,
        session.sessionId,
        events =>
          events.some(event => event.type === 'turn.completed') &&
          events.some(event => event.type === 'helper.completed')
      )
      const relevant = (events: readonly SharedEntry[]) =>
        events.filter(event =>
          [
            'helper.started',
            'helper.completed',
            'tool.started',
            'tool.completed',
            'text.delta',
            'text.completed',
            'turn.started',
            'turn.completed'
          ].includes(event.type)
        )
      const diagnostic = JSON.stringify(relevant(entries), null, 2)
      const starts = entries.filter(event => event.type === 'helper.started')
      const ends = entries.filter(event => event.type === 'helper.completed')
      assert.equal(starts.length, 1, diagnostic)
      assert.equal(ends.length, 1, diagnostic)
      const helperId = starts[0]?.helperId
      assert.ok(helperId, diagnostic)
      assert.equal(ends[0]?.helperId, helperId, diagnostic)
      assert.equal(ends[0]?.outcome, 'completed', diagnostic)
      const commands = entries.filter(
        event =>
          event.type === 'tool.started' &&
          event.helperId === helperId &&
          JSON.stringify(event).includes(helperWord)
      )
      const rawOnly = providers[id]?.rawHelperActivity === true
      if (rawOnly) {
        assert.equal(commands.length, 0, diagnostic)
        assert.ok(
          !entries.some(
            event =>
              (event.type === 'text.completed' ||
                event.type === 'text.delta') &&
              event.text.includes(helperWord)
          ),
          diagnostic
        )
        const raw: SharedEntry[] = []
        await manager.read({ ...session, raw: true }, event => {
          raw.push(event)
        })
        assert.ok(
          raw.some(
            event =>
              event.type === 'raw' &&
              JSON.stringify(event.frame).includes(helperWord)
          ),
          JSON.stringify(
            raw.filter(event => event.type === 'raw'),
            null,
            2
          )
        )
      } else assert.equal(commands.length, 1, diagnostic)
      assert.ok(
        !entries.some(
          event =>
            event.type === 'tool.started' &&
            event.kind === 'command' &&
            event.helperId === undefined &&
            JSON.stringify(event).includes(helperWord)
        ),
        diagnostic
      )
      const streamed = new Map<string, string>()
      for (const event of entries)
        if (event.type === 'text.delta' && event.helperId === undefined)
          streamed.set(
            event.itemId ?? 'no-item',
            (streamed.get(event.itemId ?? 'no-item') ?? '') + event.text
          )
      assert.ok(
        [...streamed.values()].every(text => !text.includes(helperWord)),
        diagnostic
      )
      const mainTexts = entries.flatMap(event =>
        event.type === 'text.completed' && event.helperId === undefined
          ? [event.text]
          : []
      )
      assert.ok(
        mainTexts.some(text => text.includes(mainWord)),
        diagnostic
      )
      assert.ok(!mainTexts.some(text => text.includes(helperWord)), diagnostic)
      const mainStarts = entries.filter(event => event.type === 'turn.started')
      const mainEnds = entries.filter(event => event.type === 'turn.completed')
      assert.equal(mainStarts.length, 1, diagnostic)
      assert.equal(mainEnds.length, 1, diagnostic)
      assert.equal(mainEnds[0]?.turnId, mainStarts[0]?.turnId, diagnostic)
      assert.equal(mainEnds[0]?.outcome, 'completed', diagnostic)
      await manager.close()
      manager = await open(root, [id], '')
      const replayed: SharedEntry[] = []
      await manager.read(session, event => {
        replayed.push(event)
      })
      assert.deepEqual(relevant(replayed), relevant(entries), diagnostic)
      const nextWord = `NEXT${word().slice(0, 10).toUpperCase()}`
      const after = await promptTurn(
        manager,
        session.sessionId,
        'next',
        noTools(`Reply with only ${nextWord}.`)
      )
      assert.ok(
        after.some(
          event =>
            event.type === 'text.completed' &&
            event.helperId === undefined &&
            event.text.includes(nextWord)
        ),
        JSON.stringify(after, null, 2)
      )
    } finally {
      await manager.close()
    }
  },

  async 'live-tools'({ root, id }) {
    // The host tools are an MCP server. An account whose admin blocks ours
    // (HYPER_STANDARD_ACCOUNT_LIMITS <id>:mcp) cannot run this case.
    const mcpBlocked = (process.env['HYPER_STANDARD_ACCOUNT_LIMITS'] ?? '')
      .split(',')
      .map(item => item.trim())
      .includes(`${id}:mcp`)
    if (mcpBlocked) {
      process.send?.({
        type: 'outcome',
        outcome: 'not-on-account',
        reason: 'MCP servers are not allowed on this account'
      })
      return
    }
    const started = Promise.withResolvers<void>()
    const released = Promise.withResolvers<void>()
    const calls: string[] = []
    const firstWord = word()
    const heldWord = word()
    const call = async (tool: string) => {
      calls.push(tool)
      if (tool === replacementTool) {
        started.resolve()
        await released.promise
        return heldWord
      }
      return firstWord
    }
    const openManager = () =>
      open(root, [id], firstWord, call, {
        approve: new RegExp(`${originalTool}|${replacementTool}`)
      })
    let manager = await openManager()
    try {
      const selection = await lowestSelection(manager, id)
      const session = await manager.startSession({
        provider: id,
        folder: root,
        ...selection,
        hostTools: [originalTool],
        prompt: noTools('Say ready.'),
        commandId: 'first'
      })
      await turns(manager, session.sessionId, 1)
      // The mode is what Hyper reports for this incarnation, not a fixed
      // fact of the provider: an idle change says next-message, or now with
      // the same agent (live) or a new one (restart). The case then holds
      // the busy change to that report.
      const beforeIdle = (await manager.getSession(session)).process
      assert.ok(beforeIdle, 'The agent is not running before the tool change')
      // The same process means the same pid and the same start.
      const idleRecord = await recordOf(beforeIdle.pid)
      const idle = await manager.setHostTools({
        ...session,
        hostTools: [replacementTool]
      })
      assert.ok(idle.changed && 'applies' in idle, JSON.stringify(idle))
      const before = await manager.getSession(session)
      const mode: 'live-now' | 'next-message' | 'restart' =
        idle.applies === 'next-message'
          ? 'next-message'
          : before.process?.pid === beforeIdle.pid &&
              JSON.stringify((await recordOf(beforeIdle.pid))?.start) ===
                JSON.stringify(idleRecord?.start)
            ? 'live-now'
            : 'restart'
      process.send?.({ type: 'observed', name: 'host tools', value: mode })
      await manager.send({
        queue: false,
        ...session,
        commandId: 'held',
        prompt: `Call ${replacementTool} once, then reply with its exact result.`
      })
      // Wait for the call, or for that turn to end. A turn that finishes
      // without the call fails here. The case does not sit until its deadline.
      const heldTurn = turns(manager, session.sessionId, 2)
      const called = await Promise.race([
        started.promise.then(() => true),
        heldTurn.then(() => false)
      ])
      assert.ok(called, `The prompted turn ended without ${replacementTool}`)
      const live = mode !== 'restart'
      if (live) {
        assert.deepEqual(
          await manager.setHostTools({ ...session, hostTools: [originalTool] }),
          { changed: true, applies: idle.applies }
        )
        assert.deepEqual(
          (await manager.getSession(session)).process,
          before.process
        )
      } else {
        assert.deepEqual(
          await manager.setHostTools({
            ...session,
            hostTools: [originalTool],
            ifBusy: 'skip'
          }),
          { changed: false, skippedBusy: true }
        )
        await assert.rejects(
          manager.setHostTools({ ...session, hostTools: [originalTool] }),
          /idle/i
        )
      }
      released.resolve()
      const held = await heldTurn
      assert.ok(
        replies(held).includes(heldWord),
        'The held call did not return its original result'
      )
      assert.deepEqual(calls, [replacementTool])
      if (!live)
        assert.deepEqual(
          await manager.setHostTools({ ...session, hostTools: [originalTool] }),
          { changed: true, applies: 'now' }
        )
      await manager.detach()
      manager = await openManager()
      assert.deepEqual((await manager.getSession(session)).hostTools, [
        originalTool
      ])
      const next = await promptTurn(
        manager,
        session.sessionId,
        'next',
        `Call ${originalTool} once, then reply with its exact result.`
      )
      assert.ok(
        replies(next).includes(firstWord),
        'The new tool result is missing'
      )
      assert.deepEqual(calls, [replacementTool, originalTool])
    } finally {
      released.resolve()
      await manager.close().catch(() => undefined)
    }
  },

  // B3: an image an MCP tool returns is on that call's `tool.completed`,
  // byte for byte.
  async 'tool-image'({ root, id, mcp }) {
    const provider = providers[id]?.create(root)
    assert.ok(provider)
    const supported = provider.support.toolImages !== false
    await provider.close?.()
    const blocked = (process.env['HYPER_STANDARD_ACCOUNT_LIMITS'] ?? '')
      .split(',')
      .map(item => item.trim())
      .includes(`${id}:mcp`)
    if (!supported || blocked) {
      process.send?.({
        type: 'outcome',
        outcome: supported ? 'not-on-account' : 'not-supported',
        reason: supported
          ? 'MCP servers are not allowed on this account'
          : 'provider declares no tool images'
      })
      return
    }
    const picture = picturePng()
    const manager = await open(root, [id], '', undefined, {
      approve: /picturecheck|read_picture/
    })
    try {
      const session = await manager.startSession({
        provider: id,
        folder: root,
        ...(await lowestSelection(manager, id)),
        mcpServers: [
          {
            name: 'picturecheck',
            command: process.execPath,
            // Beside the word fixture, in the source folder.
            args: [join(dirname(mcp), 'mcp-image.fixture.mjs'), picture],
            env: null
          }
        ],
        prompt:
          'Call the picturecheck read_picture tool once, then reply with the word done.'
      })
      const entries = await turns(manager, session.sessionId, 1)
      const images = entries.flatMap(entry =>
        entry.type === 'tool.completed' ? (entry.images ?? []) : []
      )
      // The bytes inline, or the path of the file the harness saved them to
      // (Antigravity), which this check reads; Hyper passes the path on.
      const carried = images.filter(image =>
        image.data !== undefined
          ? image.data === picture
          : image.path !== undefined &&
            existsSync(image.path) &&
            readFileSync(image.path).toString('base64') === picture
      )
      assert.equal(carried.length, 1, 'The picture is not on its tool result')
      if (carried[0]?.data !== undefined)
        assert.deepEqual(carried[0], { data: picture, mediaType: 'image/png' })
    } finally {
      await manager.close().catch(() => undefined)
    }
  },

  // B3: a page an MCP server declares for its tool (an MCP App) is on that
  // call's `tool.completed`, with the result's `_meta` as the server sent it.
  // The page can be read, and the tool called for it, with no turn and
  // nothing added to the conversation.
  async 'tool-ui'({ root, id, mcp }) {
    const provider = providers[id]?.create(root)
    assert.ok(provider)
    const support = provider.support.toolUi
    await provider.close?.()
    const blocked = (process.env['HYPER_STANDARD_ACCOUNT_LIMITS'] ?? '')
      .split(',')
      .map(item => item.trim())
      .includes(`${id}:mcp`)
    if (support === false || blocked) {
      process.send?.({
        type: 'outcome',
        outcome: support === false ? 'not-supported' : 'not-on-account',
        reason:
          support === false
            ? 'provider declares no tool pages'
            : 'MCP servers are not allowed on this account'
      })
      return
    }
    const uri = 'ui://pagecheck/card.html'
    const manager = await open(root, [id], '', undefined, {
      approve: /pagecheck|show_card/
    })
    try {
      const session = await manager.startSession({
        provider: id,
        folder: root,
        ...(await lowestSelection(manager, id)),
        mcpServers: [
          {
            name: 'pagecheck',
            command: process.execPath,
            // Beside the word fixture, in the source folder.
            args: [join(dirname(mcp), 'mcp-ui.fixture.mjs')],
            env: null
          }
        ],
        prompt:
          'Call the show_card tool of the pagecheck MCP server once with the title Hello, then reply with the word done. Do not read, list or search any files or folders; if the tool is not available, reply with the word missing.'
      })
      const entries = await turns(manager, session.sessionId, 1)
      const shown = entries.find(
        entry => entry.type === 'tool.completed' && entry.page !== undefined
      )
      assert.ok(
        shown?.type === 'tool.completed',
        'No tool call carries the page'
      )
      assert.ok(shown.page?.kind === 'resource', 'The page is not a resource')
      const { declaration, ...page } = shown.page
      assert.deepEqual(page, {
        kind: 'resource',
        server: 'pagecheck',
        tool: 'show_card',
        uri
      })
      // Passed whole where the harness passes the tool's declaration.
      if (declaration !== undefined)
        assert.deepEqual(declaration, {
          ui: { resourceUri: uri, visibility: ['model', 'app'] }
        })
      assert.deepEqual(shown.resultMeta, { 'pagecheck/result': 'Hello' })
      let before: string | null = null
      await manager.read(session, entry => {
        before = entry.id
      })
      if (support.readResource) {
        const read = await manager.readResource({
          sessionId: session.sessionId,
          server: 'pagecheck',
          uri
        })
        assert.deepEqual(
          read.contents.map(item => ({ ...item })),
          [
            {
              uri,
              mediaType: 'text/html;profile=mcp-app',
              text: '<!doctype html><html><body><h1 id="card">PAGE CHECK</h1></body></html>',
              meta: { ui: { prefersBorder: true } }
            }
          ]
        )
      }
      if (support.callTool) {
        const called = await manager.callTool({
          sessionId: session.sessionId,
          server: 'pagecheck',
          tool: 'show_card',
          arguments: { title: 'From host' }
        })
        assert.ok(
          JSON.stringify(called.content).includes('Card shown: From host'),
          'The tool result is missing'
        )
      }
      const later: SharedEntry[] = []
      await manager.read(
        { sessionId: session.sessionId, after: before },
        entry => {
          later.push(entry)
        }
      )
      assert.deepEqual(
        later.filter(
          entry =>
            entry.type === 'turn.started' || entry.type === 'tool.started'
        ),
        [],
        'A page call started a turn or a tool call'
      )
    } finally {
      await manager.close().catch(() => undefined)
    }
  },

  async inputs({ root, id, mcp }) {
    const entry = providers[id]
    assert.ok(entry)
    const mcpWord = word()
    const hostWord = word()
    const replacementWord = word()
    const marker = word()
    const calls: string[] = []
    const hostCall = (tool: string) => {
      calls.push(tool)
      return tool === replacementTool ? replacementWord : hostWord
    }
    const support = entry.create(root).support.hostTools
    const server = hostServerOf([id])
    // An account whose admin allows only some MCP servers refuses ours. The
    // machine declares it (HYPER_STANDARD_ACCOUNT_LIMITS <id>:mcp); the rest
    // of the case still runs, and the case is then not on this account.
    const mcpBlocked = (process.env['HYPER_STANDARD_ACCOUNT_LIMITS'] ?? '')
      .split(',')
      .map(item => item.trim())
      .includes(`${id}:mcp`)
    const startManager = () =>
      open(root, [id], hostWord, hostCall, {
        approve: new RegExp(
          `inputcheck|read_word|${originalTool}|${replacementTool}`
        )
      })
    let manager = await startManager()
    try {
      const selection = await lowestSelection(manager, id)
      const input = {
        provider: id,
        folder: root,
        ...selection,
        appendSystemPrompt: `Include ${marker} in every reply.`,
        ...(mcpBlocked
          ? {}
          : {
              mcpServers: [
                {
                  name: 'inputcheck',
                  command: process.execPath,
                  args: [mcp, mcpWord],
                  env: null
                }
              ]
            })
      }
      if (support === false)
        await assert.rejects(
          manager.startSession({
            ...input,
            prompt: '',
            hostTools: [originalTool]
          }),
          /host tool/i
        )
      const host = support !== false
      const request = {
        ...input,
        ...(host ? { hostTools: [originalTool] } : {}),
        prompt: `${mcpBlocked ? '' : 'Call the inputcheck read_word tool'}${host ? `${mcpBlocked ? 'Call' : ' and'} the ${server} read_host_word tool once` : ''}. Reply with the exact tool output(s).`
      }
      const session = await manager.startSession({
        ...request,
        commandId: 'first'
      })
      for (const [index, commandId] of ['first', 'second'].entries()) {
        if (index > 0)
          await manager.startSession({ ...request, ...session, commandId })
        await processes(manager, session.sessionId)
        const entries = await turns(manager, session.sessionId, index + 1)
        const reply =
          entries.findLast(item => item.type === 'text.completed')?.text ?? ''
        if (!mcpBlocked)
          assert.ok(reply.includes(mcpWord), 'MCP result missing')
        assert.ok(reply.includes(marker), 'Appended instruction missing')
        if (host) {
          const expected = Array.from({ length: index + 1 }, () => ({
            name: originalTool,
            output: hostWord
          }))
          assertHostTools(entries, expected)
          assert.deepEqual(
            calls,
            expected.map(({ name }) => name)
          )
          assert.ok(reply.includes(hostWord), 'Host-tool result missing')
        }
        const view = await manager.getSession(session)
        assert.equal(view.model, selection.model)
        for (const [key, value] of Object.entries(selection.settings))
          assert.equal(view.settings[key], value)
        if (index === 0) {
          await manager.close()
          manager = await startManager()
        }
      }
      if (mcpBlocked)
        process.send?.({
          type: 'outcome',
          outcome: 'not-on-account',
          reason: 'MCP servers are not allowed on this account'
        })
      if (!host) {
        assert.deepEqual(calls, [])
        return
      }
      const update = { ...session, hostTools: [replacementTool] }
      if (support === 'fixed') {
        await assert.rejects(
          manager.setHostTools(update),
          /tools.*can't be updated live/i
        )
        return
      }
      const before = await manager.getSession(session)
      assert.ok(before.vendorSessionId)
      const changed = await manager.setHostTools(update)
      assert.ok(
        changed.changed &&
          'applies' in changed &&
          ['now', 'next-message'].includes(changed.applies),
        JSON.stringify(changed)
      )
      await processes(manager, session.sessionId)
      assert.equal(
        (await manager.getSession(session)).vendorSessionId,
        before.vendorSessionId
      )
      const entries = await promptTurn(
        manager,
        session.sessionId,
        'replacement',
        `Call ${server} read_replacement_word once. Call read_host_word only if it is still available. Reply with the exact output(s).`
      )
      assert.deepEqual(calls, [originalTool, originalTool, replacementTool])
      assertHostTools(entries, [
        { name: originalTool, output: hostWord },
        { name: originalTool, output: hostWord },
        { name: replacementTool, output: replacementWord }
      ])
      assert.ok(
        entries
          .findLast(entry => entry.type === 'text.completed')
          ?.text.includes(replacementWord),
        'Replacement host-tool result missing'
      )
      assert.equal(
        (await manager.getSession(session)).vendorSessionId,
        before.vendorSessionId
      )
    } finally {
      await manager.close()
    }
  }
}
