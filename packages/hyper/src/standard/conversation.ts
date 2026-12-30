import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { ConversationPart, SessionManager } from '../index.js'
import { Catalogue } from '../providers/catalogue.js'
import {
  catalogueFor,
  lowestSelection,
  modelFor,
  noTools,
  open,
  processes,
  promptTurn,
  replies,
  selectionSettings,
  startSelection,
  turns,
  until
} from './fixture.js'
import { harnessModel } from './model-evidence.js'
import { providers } from './providers.js'

/**
 * `select` defaults to full: the tools and turn-diff cases edit files and
 * run a shell command with no one to approve them. A case whose turns only
 * reply passes `lowestSelection`.
 */
const start = async (
  manager: SessionManager,
  root: string,
  id: string,
  select: typeof startSelection = startSelection
) => {
  const session = await manager.startSession({
    provider: id,
    folder: root,
    ...(await select(manager, id)),
    prompt: ''
  })
  await processes(manager, session.sessionId)
  return session
}

export const selection = async (root: string, id: string) => {
  const manager = await open(root, [id], '')
  try {
    const session = await start(manager, root, id, lowestSelection)
    await manager.send({
      queue: false,
      ...session,
      prompt: noTools('Reply with only OK.')
    })
    await turns(manager, session.sessionId, 1)
    const initial = await manager.getSession(session)
    assert.ok(initial.settings)
    const { catalogue, model } = await catalogueFor(manager, id)
    const other = catalogue.models.find(next => next.id !== initial.model)
    const target = other ?? model
    const settings = selectionSettings(
      target,
      initial.settings,
      other === undefined
    )
    const input = {
      ...session,
      model: target.id,
      ...(Object.keys(settings).length === 0 ? {} : { settings })
    }
    const provider = providers[id]?.create(root)
    assert.ok(provider)
    if (!provider.support.changeModel && other !== undefined) {
      await assert.rejects(
        manager.changeSelection(input),
        /model|selection|settings/i
      )
      process.send?.({
        type: 'outcome',
        outcome: 'not-supported',
        reason: 'provider declares no model change'
      })
      return
    }
    const expected = Catalogue.resolve(catalogue, {
      model: target.id,
      settings: Catalogue.carryOver(catalogue, {
        model: target.id,
        given: settings,
        stored: initial.settings
      })
    })
    if (other === undefined && Object.keys(settings).length === 0) {
      assert.equal(initial.model, expected.model)
      assert.deepEqual(initial.settings, expected.settings)
      process.send?.({
        type: 'outcome',
        outcome: 'not-run',
        reason: 'the catalogue offers no other model or setting to change to'
      })
      return
    }
    const selected = await manager.changeSelection(input)
    const view = await manager.getSession(session)
    assert.equal(selected.model, expected.model)
    assert.equal(view.model, expected.model)
    assert.ok(view.settings)
    for (const [key, value] of Object.entries(expected.settings)) {
      assert.equal(selected.settings[key], value, key)
      assert.equal(view.settings[key], value, key)
    }
    // The change applies: the next turn runs on it.
    assert.match(
      replies(
        await promptTurn(
          manager,
          session.sessionId,
          'after',
          noTools('Reply with only OK.')
        )
      ),
      /OK/i
    )
    let reported: string | undefined
    await manager.read({ ...session, raw: true }, entry => {
      if (entry.type === 'raw')
        reported = harnessModel(id, entry.frame) ?? reported
    })
    if (reported === undefined) process.send?.({ type: 'model-unconfirmed' })
    else
      process.send?.({
        type: 'observed',
        name: 'model after change',
        value: reported
      })
  } finally {
    await manager.close()
  }
}

export const toolEvents = async (root: string, id: string) => {
  const manager = await open(root, [id], '')
  try {
    const session = await start(manager, root, id)
    await manager.send({
      queue: false,
      ...session,
      prompt:
        'Use your file editing tool to create note.txt containing exactly JUNIPER. Then use a shell tool to run node say.mjs --file note.txt.'
    })
    const entries = await turns(manager, session.sessionId, 1)
    assert.equal(
      (await readFile(join(root, 'note.txt'), 'utf8')).trim(),
      'JUNIPER'
    )
    const ends = entries.filter(entry => entry.type === 'tool.completed')
    assert.ok(
      ends.some(entry => entry.output.includes('JUNIPER')),
      'Command output missing from tool events'
    )
    assert.ok(
      ends.some(entry =>
        entry.changes?.some(
          change =>
            JSON.stringify(change).includes('note.txt') &&
            JSON.stringify(change).includes('JUNIPER')
        )
      ),
      'File-change content missing from tool events'
    )
    for (const end of ends)
      assert.equal(
        entries.filter(
          entry =>
            entry.type === 'tool.started' && entry.toolCallId === end.toolCallId
        ).length,
        1
      )
  } finally {
    await manager.close()
  }
}

/**
 * A harness that sends a diff of the turn has it passed on as `turn.diff`,
 * for that turn and before the turn ends. A harness that sends none gets
 * none: Hyper never builds one.
 */
export const turnDiff = async (root: string, id: string) => {
  await writeFile(join(root, 'seed.txt'), 'ALDER\n')
  const manager = await open(root, [id], '')
  try {
    const provider = providers[id]?.create(root)
    assert.ok(provider)
    const session = await start(manager, root, id)
    await manager.send({
      queue: false,
      ...session,
      prompt:
        'Use your file editing tool, not a shell command, to do two things: change ALDER to BIRCH in seed.txt, and create added.txt containing exactly CEDAR.'
    })
    const entries = await turns(manager, session.sessionId, 1)
    assert.equal(
      (await readFile(join(root, 'seed.txt'), 'utf8')).trim(),
      'BIRCH'
    )
    assert.equal(
      (await readFile(join(root, 'added.txt'), 'utf8')).trim(),
      'CEDAR'
    )
    const diffs = entries.filter(entry => entry.type === 'turn.diff')
    if (!provider.support.turnDiff) {
      assert.equal(diffs.length, 0, 'A turn diff the harness never sent')
      process.send?.({
        type: 'outcome',
        outcome: 'not-supported',
        reason: 'provider declares no turn diff'
      })
      return
    }
    const started = entries.find(entry => entry.type === 'turn.started')
    const last = diffs.at(-1)
    assert.ok(started && last, 'No turn diff')
    for (const diff of diffs) assert.equal(diff.turnId, started.turnId)
    assert.ok(
      entries.indexOf(last) <
        entries.findIndex(entry => entry.type === 'turn.completed'),
      'The turn diff came after its turn ended'
    )
    assert.match(last.diff, /^diff --git /)
    for (const word of ['seed.txt', 'added.txt', 'BIRCH', 'CEDAR'])
      assert.ok(last.diff.includes(word), `${word} missing from the turn diff`)
  } finally {
    await manager.close()
  }
}

// A part of a case with its own result row (<case>:<part>).
const part = (name: string, outcome: string, reason?: string) =>
  process.send?.({ type: 'part', name, outcome, reason })

export const beginConversationStage = (name: string) => {
  const start = performance.now()
  const report = (value: string) =>
    process.send?.({ type: 'stage', name, value })
  report('started')
  return () => report(`finished in ${Math.round(performance.now() - start)} ms`)
}

export const conversations = async (
  root: string,
  id: string,
  other: string
) => {
  const beginStage = beginConversationStage
  const opened = beginStage('open manager')
  const manager = await open(root, [...new Set([id, other])], '')
  opened()
  // D2: a subscriber from the start sees every entry once, in order,
  // across what follows (restore, summarize).
  const live: string[] = []
  let unsubscribe = () => {}
  try {
    const startSession = beginStage('start session and subscribe')
    const session = await start(manager, root, id, lowestSelection)
    unsubscribe = await manager.subscribe(
      { sessionId: session.sessionId, after: null },
      entry => {
        live.push(entry.id)
      }
    )
    startSession()
    const provider = providers[id]?.create(root)
    assert.ok(provider)
    const say = async (
      commandId: string,
      text: string,
      sessionId = session.sessionId
    ) => {
      const replied = beginStage(`prompt ${commandId}`)
      const entries = await promptTurn(
        manager,
        sessionId,
        commandId,
        noTools(text)
      )
      replied()
      return entries
    }
    await say('first', 'Remember MAPLE. Reply with only OK.')
    await say('second', 'Remember ORCHID as a second word. Reply with only OK.')
    const readInitial = beginStage('read initial conversation')
    const first = (await manager.readConversation(session)).turns[0]
    assert.ok(first)
    readInitial()

    const asked = beginStage('ask')
    assert.match(
      (
        await manager.ask({
          ...session,
          prompt: noTools('What was the first word? Reply with only that word.')
        })
      ).text,
      /MAPLE/i
    )
    assert.equal((await manager.readConversation(session)).turns.length, 2)
    asked()

    // fork is its own result (D5): a provider may declare it has none.
    const forkedSession = beginStage('fork')
    if (provider.support.fork.latest) {
      const child = await manager.forkSession({
        ...session,
        ...(provider.support.fork.throughTurn ? { throughTurn: first.id } : {})
      })
      assert.notEqual(child.sessionId, session.sessionId)
      if ((await manager.getSession(child)).process !== null)
        await processes(manager, child.sessionId)
      const childTurns = (await manager.readConversation(child)).turns.length
      const forked = await say(
        'child-only',
        'Remember QUARTZ. Reply with only QUARTZ.',
        child.sessionId
      )
      await processes(manager, child.sessionId)
      assert.match(replies(forked), /QUARTZ/i)
      assert.equal(
        (await manager.readConversation(child)).turns.length,
        childTurns + 1
      )
      assert.equal((await manager.readConversation(session)).turns.length, 2)
      part('fork', 'pass')
    } else {
      await assert.rejects(manager.forkSession(session), /fork/i)
      part('fork', 'not-supported', 'provider declares no fork')
    }
    if (!provider.support.fork.throughTurn)
      await assert.rejects(
        manager.forkSession({ ...session, throughTurn: first.id }),
        /fork|through/i
      )
    forkedSession()

    const restoredSession = beginStage('restore')
    const restored = await manager.restoreTo({
      ...session,
      at: { messageId: 'second' }
    })
    assert.deepEqual(restored.discardedTurnIds, ['T2', 'T3'])
    assert.equal(restored.nativePrefix, provider.support.fork.throughTurn)
    if ((await manager.getSession(session)).process !== null)
      await processes(manager, session.sessionId)
    restoredSession()

    const afterRestore = await say(
      'third',
      'What word did I first ask you to remember? Reply with only that word.'
    )
    assert.match(
      afterRestore.findLast(row => row.type === 'text.completed')?.text ?? '',
      /^MAPLE[.!]?$/i
    )
    await say('fourth', 'Remember ASPEN. Reply with only OK.')
    const summarizedDown = beginStage('summarize down')
    const down = await manager.summarize({
      ...session,
      instructions: noTools('Keep every remembered word verbatim.'),
      // By message: a restore without a native fork adds a handoff turn.
      below: { messageId: 'third' }
    })
    assert.ok(down.collapsedTurnIds.length > 0)
    summarizedDown()
    await say('fifth', 'Remember ORCHID. Reply with only OK.')
    const summarizedUp = beginStage('summarize up')
    const pivot = (await manager.readConversation(session)).turns.at(-1)
    assert.ok(pivot)
    const up = await manager.summarize({
      ...session,
      instructions: noTools('Keep every remembered word verbatim.'),
      above: { turnId: pivot.id }
    })
    assert.ok(up.collapsedTurnIds.length > 0)
    summarizedUp()
    const summarized = await say(
      'after-summary',
      'What was the first word I asked you to remember? Reply with only that word.'
    )
    assert.match(
      summarized.findLast(row => row.type === 'text.completed')?.text ?? '',
      /^MAPLE[.!]?$/i
    )

    // D1: a ranged read equals that part of the whole read (the resume
    // cursor aside, which a ranged read gives per turn).
    const readTurns = beginStage('whole and ranged reads')
    const whole: ConversationPart[] = []
    for await (const item of manager.readTurns(session)) whole.push(item)
    const turnIds = whole.flatMap(item =>
      item.kind === 'turn' ? [item.id] : []
    )
    const from = turnIds.at(-2)
    const to = turnIds.at(-1)
    assert.ok(from && to, JSON.stringify(turnIds))
    const ranged: ConversationPart[] = []
    for await (const item of manager.readTurns({
      ...session,
      fromTurn: from,
      toTurn: to
    }))
      ranged.push(item)
    const strip = (items: readonly ConversationPart[]) =>
      items.map(({ throughEntryId: _cursor, ...rest }) => rest)
    const fromAt = whole.findIndex(
      item => item.kind === 'turn' && item.id === from
    )
    // A range through the last turn runs to the end of the conversation, so
    // it also holds a part placed after that turn's start, such as a summary
    // the harness wrote during or after it.
    assert.equal(to, turnIds.at(-1))
    assert.deepEqual(strip(ranged), strip(whole.slice(fromAt)))
    part('reads', 'pass')
    readTurns()

    const matchedLive = beginStage('live reader parity')
    const full: string[] = []
    await manager.read(session, entry => {
      full.push(entry.id)
    })
    await until(manager, session.sessionId, () => live.length >= full.length)
    assert.deepEqual(live.slice(0, full.length), full, 'live subscriber order')
    assert.equal(new Set(live).size, live.length, 'live subscriber duplicates')
    part('live-reader', 'pass')
    matchedLive()

    // switchSession is its own result (D6): it needs a second provider.
    if (other === id) {
      part('switch', 'not-run', 'only one provider in this run')
      return
    }
    for (const target of [other, id]) {
      const builtHandoff = beginStage(`prepare handoff for ${target}`)
      const args = {
        ...session,
        provider: target,
        model: await modelFor(manager, target)
      }
      const { mode, turns, included, omitted, text, throughEventId } =
        await manager.handoff(args)
      builtHandoff()
      const switchInput = {
        ...args,
        handoff: text,
        throughEventId,
        built: { mode, turns, included, omitted }
      }
      const switched = beginStage(`switch to ${target}`)
      if (providers[target]?.create(root).support.handoff.deliver === false) {
        await assert.rejects(manager.switchSession(switchInput), /handoff/i)
        part('switch', 'not-run', `${target} takes no handoff`)
        switched()
        return
      }
      const moved = await manager.switchSession(switchInput)
      assert.equal(moved.resumed, target === id)
      assert.equal((await manager.getSession(session)).provider, target)
      if ((await manager.getSession(session)).process !== null)
        await processes(manager, session.sessionId)
      assert.equal(moved.delivery.state, 'pending')
      switched()
      const recalled = await say(
        `recall-${target}`,
        'What was the first word I asked you to remember? Reply with only that word.'
      )
      assert.match(
        recalled.findLast(row => row.type === 'text.completed')?.text ?? '',
        /^MAPLE[.!]?$/i
      )
    }
    part('switch', 'pass')
  } finally {
    unsubscribe()
    const closed = beginStage('close manager')
    await manager.close()
    closed()
  }
}
