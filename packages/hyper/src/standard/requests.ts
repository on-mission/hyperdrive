import { randomUUID } from 'node:crypto'
import { isAsyncQuestionId } from '../events/session-types.js'
import type { SessionManager, SharedEntry } from '../index.js'

export type RequestPolicy = {
  manualApprovals?: boolean
  manualQuestions?: boolean
  approve?: RegExp
}

type Request = Extract<SharedEntry, { type: 'approval.requested' | 'question' }>
type Observation = (message: string) => void
type Reporter = {
  declined: Observation
  failed: (error: Error) => void
  stopping?: () => boolean
}
type RequestManager = Pick<
  SessionManager,
  'getSession' | 'answerApproval' | 'declineQuestion'
>

const subjectOf = (entry: Request): string => {
  if (entry.type === 'question')
    return entry.questions.map(ask => ask.text).join(' / ')
  const { subject } = entry
  switch (subject.kind) {
    case 'command':
      return subject.command
    case 'file-change':
    case 'file-read':
      return subject.paths.join(', ')
    case 'network':
      return subject.url ?? subject.host
    case 'access':
      return subject.description
    case 'mcp-tool':
      return subject.tool
    case 'folder-trust':
      return subject.folder
    case 'other': {
      const request = entry.request
      if (
        request &&
        typeof request === 'object' &&
        !Array.isArray(request) &&
        typeof request['command'] === 'string'
      )
        return request['command']
      return subject.title
    }
  }
}

/** Observe one case session. Answer outside the subscription callback. */
export const requestListener = (
  manager: RequestManager,
  sessionId: string,
  policy: RequestPolicy,
  report: Reporter
): ((entry: SharedEntry) => void) => {
  const seen = new Set<string>()
  const declines = new Map<string, Promise<string | undefined>[]>()
  const answer = async (
    entry: Request,
    approve: boolean
  ): Promise<string | undefined> => {
    const kind = entry.type === 'question' ? 'question' : 'approval'
    const request = `unexpected ${kind}: ${subjectOf(entry)}`
    const commandId = `standard-${randomUUID()}`
    try {
      if (entry.type === 'question') {
        await manager.declineQuestion({
          sessionId,
          questionId: entry.questionId,
          commandId
        })
      } else {
        const choice = entry.choices.find(
          item =>
            item.effect === (approve ? 'approve' : 'decline') &&
            item.scope === 'once' &&
            item.unavailable === undefined
        )
        if (choice === undefined)
          throw new Error(
            `The harness offered no one-time ${approve ? 'approval' : 'decline'} choice.`
          )
        const result = await manager.answerApproval({
          sessionId,
          approvalId: entry.approvalId,
          commandId,
          choiceId: choice.id
        })
        if (result.outcome !== (approve ? 'approved' : 'declined'))
          throw new Error(`The request ended as ${result.outcome}.`)
      }
      if (approve) return
      const message = `declined an ${request}`
      report.declined(message)
      return message
    } catch (error) {
      // Catch-up can include already settled requests, including choices
      // answered by the previous host. Only a still-open request can block.
      const view = await manager
        .getSession({ sessionId })
        .catch(() => undefined)
      const pending =
        entry.type === 'question'
          ? view?.pendingQuestionId === entry.questionId
          : view?.openApprovalIds?.includes(entry.approvalId) === true
      if (pending)
        report.failed(
          new Error(
            `Could not ${approve ? 'approve expected tool' : `decline ${request}`}`,
            { cause: error }
          )
        )
      return undefined
    }
  }
  return entry => {
    if (entry.type === 'turn.completed') {
      if (entry.turnId === undefined) return
      const pending = declines.get(entry.turnId)
      declines.delete(entry.turnId)
      const expectedStop =
        report.stopping?.() === true && entry.outcome === 'stopped'
      if (
        pending !== undefined &&
        entry.outcome !== 'completed' &&
        !expectedStop
      )
        void Promise.all(pending).then(results => {
          const message = results.filter(item => item !== undefined).at(-1)
          if (message !== undefined)
            report.failed(
              new Error(`${message}. The turn ended as ${entry.outcome}.`)
            )
        })
      return
    }
    let approve = false
    if (entry.type === 'approval.requested') {
      if (entry.blocking === false || policy.manualApprovals) return
      approve =
        policy.approve?.test(
          JSON.stringify({
            subject: entry.subject,
            request: entry.request
          })
        ) === true
    } else if (entry.type === 'question') {
      if (policy.manualQuestions || isAsyncQuestionId(entry.questionId)) return
    } else return
    const key =
      entry.type === 'question'
        ? `question:${entry.questionId}`
        : `approval:${entry.approvalId}`
    if (seen.has(key)) return
    seen.add(key)
    const pending = answer(entry, approve)
    if (!approve && entry.turnId != null) {
      const turn = declines.get(entry.turnId) ?? []
      turn.push(pending)
      declines.set(entry.turnId, turn)
    }
  }
}

let activeCase:
  | { failed: Reporter['failed']; managers: Set<SessionManager> }
  | undefined

/** A terminal failure releases fixture waits even when they expect a later event. */
export const runWithRequestHandling = async (run: () => Promise<void>) => {
  const failure = Promise.withResolvers<never>()
  const managers = new Set<SessionManager>()
  activeCase = { failed: failure.reject, managers }
  try {
    await Promise.race([run(), failure.promise])
  } catch (error) {
    await Promise.allSettled([...managers].map(manager => manager.close()))
    throw error
  } finally {
    activeCase = undefined
  }
}

export const watchCaseRequests = async (
  manager: SessionManager,
  policy: RequestPolicy
) => {
  const context = activeCase
  if (context === undefined) return manager
  context.managers.add(manager)
  const watchers = new Map<string, Promise<() => void>>()
  const stops = new Set<string>()
  const watch = (sessionId: string) => {
    const existing = watchers.get(sessionId)
    if (existing !== undefined) return existing
    const subscription = manager.subscribe(
      {
        sessionId,
        after: null,
        types: ['approval.requested', 'question', 'turn.completed']
      },
      requestListener(manager, sessionId, policy, {
        declined: message =>
          process.send?.({ type: 'declined-request', value: message }),
        failed: context.failed,
        stopping: () => stops.delete(sessionId)
      })
    )
    watchers.set(sessionId, subscription)
    return subscription
  }
  const start = manager.startSession.bind(manager)
  manager.startSession = async input => {
    const session = await start(input)
    await watch(session.sessionId)
    return session
  }
  const fork = manager.forkSession.bind(manager)
  manager.forkSession = async input => {
    const session = await fork(input)
    await watch(session.sessionId)
    return session
  }
  const stop = manager.stop.bind(manager)
  manager.stop = async input => {
    stops.add(input.sessionId)
    try {
      const result = await stop(input)
      if (result === 'idle') stops.delete(input.sessionId)
      return result
    } catch (error) {
      stops.delete(input.sessionId)
      throw error
    }
  }
  const close = manager.close.bind(manager)
  manager.close = async input => {
    context.managers.delete(manager)
    return close(input)
  }
  const detach = manager.detach.bind(manager)
  manager.detach = async () => {
    await detach()
    context.managers.delete(manager)
  }
  for (const session of await manager.listSessions())
    if (session.failure?.code !== 'store-migration-failed')
      await watch(session.sessionId)
  return manager
}
