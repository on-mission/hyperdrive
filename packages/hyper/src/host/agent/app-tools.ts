import type { DeclaredToolSet } from '../../events/values.js'
import type { RequestId } from '../../keeper/record.js'
import type { HostToolResult, OpenRequest } from '../../providers/contract.js'

type Tool = Extract<OpenRequest, { kind: 'tool-call' }>
type RunningTool = { controller: AbortController; cancelled: boolean }

/** Runs the app's tools for one agent and hands back their answers. */
export const createAppTools = (input: {
  run: (
    id: RequestId,
    call: Tool,
    signal: AbortSignal
  ) => Promise<HostToolResult>
  declaredTool: (name: string) => DeclaredToolSet['tools'][number] | undefined
  finish: (id: RequestId, result: HostToolResult) => Promise<unknown>
  reply: (id: RequestId, result: HostToolResult) => Promise<unknown>
  failed: (error: unknown) => void
}) => {
  const tools = new Map<RequestId, RunningTool>()
  const cancel = (id: RequestId) => {
    const running = tools.get(id)
    if (running !== undefined) {
      running.cancelled = true
      running.controller.abort()
    }
  }
  return {
    open(id: RequestId, what: Tool) {
      const controller = new AbortController()
      const running: RunningTool = { controller, cancelled: false }
      tools.set(id, running)
      void Promise.resolve()
        .then(async () => {
          let result: HostToolResult
          try {
            // Without toolId, a provider's call may predate a live tool change.
            const selected =
              what.toolId === undefined
                ? input.declaredTool(what.tool)
                : undefined
            result =
              what.available === false ||
              (what.toolId === undefined && selected === undefined)
                ? { text: `No such tool: ${what.tool}`, failed: true }
                : await input.run(
                    id,
                    what.toolId === undefined
                      ? { ...what, toolId: selected!.id ?? selected!.name }
                      : what,
                    controller.signal
                  )
          } catch (error) {
            result = { text: String(error), failed: true }
          }
          if (running.cancelled) return
          await input.finish(id, result)
          if (running.cancelled) return
          await input.reply(id, result)
        })
        .catch(error => {
          if (!running.cancelled) input.failed(error)
        })
        .finally(() => {
          if (tools.get(id) === running) tools.delete(id)
        })
    },
    cancel,
    cancelAll() {
      for (const id of tools.keys()) cancel(id)
    },
    /** Drop their answers but let them finish: the next host takes over. */
    forget() {
      for (const running of tools.values()) running.cancelled = true
    },
    any: () => tools.size > 0
  }
}
