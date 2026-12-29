import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { CatalogueModel, SharedEntry } from '../index.js'
import { createSessionManager, type SessionManager } from '../index.js'
import { standardKeeper } from './keeper.js'
import { alive, type ProcessRecord, parentOf, recordOf, treeOf } from './os.js'
import { providers } from './providers.js'

/** The host-tool server name the providers in this run need; the first one that names it. */
export const hostServerOf = (ids: readonly string[]): string =>
  ids.map(id => providers[id]?.hostServer).find(name => name !== undefined) ??
  'standard_host'

// Keepers this run has seen, by identity: a Keeper that ended may come back
// as someone else's pid, so only those still alive are walked.
const keepers = new Map<number, ProcessRecord>()
const rememberKeeper = async (pid: number) => {
  const record = await recordOf(pid)
  if (record !== undefined) keepers.set(pid, record)
}

/**
 * Sends the parent test every process under this run's Keepers, to check
 * after the case: the Keepers seen so far, and those of every session the
 * manager has a running agent for (a second host learns them here).
 */
export const reportTree = async (
  manager?: Pick<SessionManager, 'listSessions'>
) => {
  if (process.send === undefined) return
  for (const session of (await manager?.listSessions()) ?? []) {
    if (session.process == null) continue
    const keeper = await parentOf(session.process.pid)
    if (keeper !== undefined && keeper > 1) await rememberKeeper(keeper)
  }
  const living: number[] = []
  for (const [pid, record] of keepers) if (await alive(record)) living.push(pid)
  if (living.length === 0) return
  process.send({ type: 'tree', records: await treeOf(living) })
}

/** Reports the process tree before every close and detach of `manager`. */
export const withTreeReports = <Manager extends SessionManager>(
  manager: Manager
): Manager => {
  const close = manager.close.bind(manager)
  const detach = manager.detach.bind(manager)
  manager.close = async () => {
    await reportTree(manager).catch(() => undefined)
    return close()
  }
  manager.detach = async () => {
    await reportTree(manager).catch(() => undefined)
    return detach()
  }
  return manager
}

export const open = async (
  dataDirectory: string,
  ids: readonly string[],
  hostWord: string,
  hostCall: (_tool: string) => string | Promise<string> = () => hostWord
) => {
  const manager = await createSessionManager({
    dataDirectory,
    providers: ids.map(id => {
      const entry = providers[id]
      assert.ok(entry, `Unknown standard provider: ${id}`)
      return entry.create(dataDirectory)
    }),
    ...standardKeeper(),
    hostTools: {
      name: hostServerOf(ids),
      tools: [
        {
          name: 'read_host_word',
          description: 'Read the host test word',
          input: z.object({})
        },
        {
          name: 'read_replacement_word',
          description: 'Read the replacement test word',
          input: z.object({})
        }
      ],
      helpers: 'allow',
      call: async ({ tool }) => ({ text: await hostCall(tool) })
    }
  })
  return withTreeReports(manager)
}

export const count = (
  entries: readonly SharedEntry[],
  type: SharedEntry['type']
) => entries.filter(entry => entry.type === type).length

export const until = async (
  manager: SessionManager,
  sessionId: string,
  predicate: (entries: readonly SharedEntry[]) => boolean
) => {
  const entries: SharedEntry[] = []
  const done = Promise.withResolvers<SharedEntry[]>()
  const unsubscribe = await manager.subscribe(
    { sessionId, after: null },
    entry => {
      entries.push(entry)
      if (predicate(entries)) done.resolve(entries.slice())
    }
  )
  try {
    return await done.promise
  } finally {
    unsubscribe()
  }
}

export const turns = (
  manager: SessionManager,
  sessionId: string,
  total: number
) =>
  until(
    manager,
    sessionId,
    entries => count(entries, 'turn.completed') >= total
  )

export const promptTurn = async (
  manager: SessionManager,
  sessionId: string,
  commandId: string,
  text: string
) => {
  await manager.send({ queue: false, sessionId, commandId, prompt: text })
  return until(manager, sessionId, entries => {
    const message = entries.findIndex(
      entry => entry.type === 'message.user' && entry.messageId === commandId
    )
    if (message < 0) return false
    const start = entries
      .slice(message + 1)
      .find(entry => entry.type === 'turn.started')
    return (
      start !== undefined &&
      entries.some(
        entry =>
          entry.type === 'turn.completed' && entry.turnId === start.turnId
      )
    )
  })
}

export const replies = (entries: readonly SharedEntry[]) =>
  entries
    .flatMap(entry => (entry.type === 'text.completed' ? [entry.text] : []))
    .join('\n')

export const assertHistory = (
  entries: readonly SharedEntry[],
  commands: readonly string[]
) => {
  assert.deepEqual(
    entries.flatMap(entry =>
      entry.type === 'message.user' ? [entry.messageId] : []
    ),
    commands
  )
  const started = entries
    .filter(entry => entry.type === 'turn.started')
    .map(entry => entry.turnId)
  const completed = entries
    .filter(entry => entry.type === 'turn.completed')
    .map(entry => entry.turnId)
  assert.equal(started.length, commands.length)
  assert.equal(new Set(started).size, started.length)
  assert.deepEqual(completed, started)
  assert.equal(new Set(entries.map(entry => entry.id)).size, entries.length)
}

export const catalogueFor = async (manager: SessionManager, id: string) => {
  const entry = providers[id]
  assert.ok(entry)
  const catalogue = await manager.listCatalogue({ provider: id })
  const { models } = catalogue
  const model = models.find(({ id }) =>
    typeof entry.model === 'string' ? id === entry.model : entry.model.test(id)
  )
  assert.ok(model, `Small model unavailable for ${id}`)
  return { catalogue, model }
}

export const modelFor = async (manager: SessionManager, id: string) =>
  (await catalogueFor(manager, id)).model.id

export const permissionFor = (model: Pick<CatalogueModel, 'options'>) =>
  model.options.find(
    option =>
      option.kind === 'select' &&
      (option.role === 'permission' || option.id === 'permission')
  )

export const permissionChoices = (model: Pick<CatalogueModel, 'options'>) => {
  const option = permissionFor(model)
  return option?.kind === 'select'
    ? option.choices.filter(choice => choice.unavailable === undefined)
    : []
}

export const cautiousPermission = (
  model: Pick<CatalogueModel, 'options'>,
  except?: unknown
) => {
  const choices = permissionChoices(model).filter(
    choice => choice.id !== except
  )
  for (const level of ['supervised', 'accept-edits', 'auto']) {
    if (choices.some(choice => choice.id === level)) return level
  }
  return choices.find(choice => choice.id !== 'full')?.id ?? choices[0]?.id
}

export const selectionSettings = (
  model: Pick<CatalogueModel, 'options'>,
  current: Readonly<Record<string, string | boolean>>,
  sameModel: boolean
): Record<string, string | boolean> => {
  const permission = permissionFor(model)
  if (
    permission !== undefined &&
    (!sameModel || permission.apply.when === 'anytime')
  ) {
    const next = cautiousPermission(model, current[permission.id] ?? 'full')
    if (
      next !== undefined &&
      (next !== 'full' || permissionChoices(model).length > 1)
    )
      return { [permission.id]: next }
  }
  if (sameModel) {
    for (const option of model.options) {
      if (option === permission || option.apply.when !== 'anytime') continue
      if (option.kind === 'boolean' && option.unavailable === undefined)
        return { [option.id]: !(current[option.id] ?? option.default) }
      if (option.kind === 'select') {
        const next = option.choices.find(
          choice =>
            choice.unavailable === undefined &&
            choice.id !== (current[option.id] ?? option.default)
        )
        if (next !== undefined) return { [option.id]: next.id }
      }
    }
  }
  return {}
}

export const startSelection = async (manager: SessionManager, id: string) => {
  const entry = providers[id]
  assert.ok(entry)
  const { model } = await catalogueFor(manager, id)
  const permission = permissionFor(model)
  const level =
    permissionChoices(model).find(choice => choice.id === 'full')?.id ??
    cautiousPermission(model)
  return {
    model: model.id,
    settings: {
      ...(permission === undefined || level === undefined
        ? {}
        : { [permission.id]: level }),
      ...(entry.effort === undefined ? {} : { effort: entry.effort })
    }
  }
}

/**
 * The lowest permission level the model offers, with the entry's effort.
 * For a case whose turn runs no tool, or only its own tools with
 * `approveOwnTools` answering their approvals. Full only when the model
 * offers nothing else.
 */
export const lowestSelection = async (manager: SessionManager, id: string) => {
  const entry = providers[id]
  assert.ok(entry)
  const { model } = await catalogueFor(manager, id)
  const permission = permissionFor(model)
  const level = cautiousPermission(model)
  return {
    model: model.id,
    settings: {
      ...(permission === undefined || level === undefined
        ? {}
        : { [permission.id]: level }),
      ...(entry.effort === undefined ? {} : { effort: entry.effort })
    }
  }
}

/**
 * Answers a session's approvals for a case at the lowest level: approves,
 * once, a request that names one of the case's own tools (`own`, matched
 * against the request and its summary), and declines, once, every other.
 * Returns the unsubscribe.
 */
export const approveOwnTools = (
  manager: SessionManager,
  sessionId: string,
  own: RegExp
) =>
  manager.subscribe({ sessionId, after: null }, entry => {
    if (entry.type !== 'approval.requested') return
    const mine = own.test(
      JSON.stringify({ subject: entry.subject, request: entry.request })
    )
    const choice = entry.choices.find(
      next =>
        next.effect === (mine ? 'approve' : 'decline') &&
        next.scope === 'once' &&
        next.unavailable === undefined
    )
    if (choice === undefined) return
    void manager
      .answerApproval({
        sessionId,
        approvalId: entry.approvalId,
        choiceId: choice.id,
        commandId: `own-${randomUUID()}`
      })
      .catch(() => undefined)
  })

export const processes = async (manager: SessionManager, sessionId: string) => {
  const view = await manager.getSession({ sessionId })
  assert.ok(view.process, 'Agent process is missing')
  const agent = view.process.pid
  const keeper = (await parentOf(agent)) ?? 0
  assert.ok(keeper > 1, 'Keeper process is missing')
  await rememberKeeper(keeper)
  process.send?.({ type: 'processes', agent, keeper })
  await reportTree()
  return { agent, keeper }
}

export const word = () => randomUUID().replaceAll('-', '')
