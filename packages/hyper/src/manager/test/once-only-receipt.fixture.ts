import { registerHooks } from 'node:module'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

const [root, binary, role] = process.argv.slice(2) as [string, string, string]
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      specifier.startsWith('.') &&
      specifier.endsWith('.js') &&
      !context.parentURL?.includes('/node_modules/')
    )
      return nextResolve(`${specifier.slice(0, -3)}.ts`, context)
    return nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    const loaded = nextLoad(url, context)
    if (role !== 'a' || !url.endsWith('/manager/routing.ts')) return loaded
    const source = String(loaded.source)
    const marker =
      "      record(\n        sessionId,\n        {\n          type: 'command',\n          command: 'send',\n          state: 'settled',\n          commandId: id,\n          result"
    if (!source.includes(marker)) throw new Error('Receipt gate not found')
    return {
      ...loaded,
      source: source.replace(
        marker,
        "      if (id === 'original') { process.send?.({type: 'before-result'}); process.kill(process.pid, 'SIGSTOP') }\n" +
          marker
      )
    }
  }
})
const { testAgentEnvironment } = await import('../../test/temp-root.js')
const { createSessionManager, codex, TurnId } = await import('../../index.js')
const { catalogueSchema } = await import('../../providers/catalogue.js')
const base = codex({ clientName: 'fixture', dataDirectory: join(root, 'data') })
const provider = {
  ...base,
  agent: {
    ...base.agent,
    launchSpec: () => ({
      command: process.execPath,
      args: [join(import.meta.dirname, 'once-only-agent.cjs'), root, 'receipt'],
      cwd: root,
      env: testAgentEnvironment(),
      channels: [{ type: 'stdio' as const, id: 'stdio' }]
    })
  },
  models: {
    ...base.models,
    catalogue: async () =>
      catalogueSchema.parse({
        provider: 'codex',
        plan: null,
        fetchedAt: 1,
        models: [
          {
            id: 'fixture-model',
            maker: 'Test',
            family: null,
            version: null,
            displayName: 'Fixture',
            recommended: true,
            contextWindow: null,
            options: []
          }
        ]
      })
  }
}
const options = {
  dataDirectory: join(root, 'data'),
  keeperBinary: binary,
  providers: [provider]
}
let manager = await createSessionManager(options)
const session = { sessionId: 'session' }
if (role === 'a') {
  await manager.startSession({
    ...session,
    provider: 'codex',
    model: 'fixture-model',
    folder: root,
    prompt: ''
  })
  await manager.send({
    queue: false,
    ...session,
    commandId: 'original',
    prompt: 'hello'
  })
  throw new Error('The receipt gate did not stop the first host')
}
try {
  const waitTurns = async (count: number) => {
    for (let i = 0; i < 500; i++) {
      const conversation = await manager.readConversation(session)
      if (
        conversation.turns.filter(turn => turn.outcome === 'completed')
          .length === count
      )
        return
      await delay(10)
    }
    throw new Error(`Expected ${count} completed turns`)
  }
  await waitTurns(1)
  await manager.send({
    queue: false,
    ...session,
    commandId: 'second',
    prompt: 'second'
  })
  await waitTurns(2)
  await manager.summarize({
    ...session,
    direction: 'up',
    at: { turnId: TurnId.nth(2) },
    summary: 'Remember hello.'
  })
  await manager.detach()
  manager = await createSessionManager(options)
  const result = await manager.send({
    queue: false,
    ...session,
    commandId: 'original',
    prompt: 'hello'
  })
  process.send?.({ type: 'done', result })
} finally {
  await manager.close()
  process.disconnect?.()
}
