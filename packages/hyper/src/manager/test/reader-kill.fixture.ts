import { statSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { join } from 'node:path'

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
  }
})
const { testAgentEnvironment } = await import('../../test/temp-root.js')
const { createSessionManager, codex } = await import('../../index.js')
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
const manager = await createSessionManager({
  dataDirectory: join(root, 'data'),
  keeperBinary: binary,
  providers: [provider]
})
const session = { sessionId: 'session' }
if (role === 'a') {
  await manager.startSession({
    ...session,
    provider: 'codex',
    model: 'fixture-model',
    folder: root,
    prompt: ''
  })
  const seen: string[] = []
  await manager.subscribe({ ...session, after: null, raw: true }, entry => {
    seen.push(entry.type)
  })
  await manager.send({
    queue: false,
    ...session,
    commandId: 'prompt',
    prompt: 'hello'
  })
  for (let i = 0; i < 500; i++) {
    if (seen.includes('turn.completed')) {
      await new Promise<void>(resolve => setImmediate(resolve))
      process.send?.({
        type: 'ready',
        anchor: (await manager.getSession(session)).lastEntryId
      })
      break
    }
    await new Promise(resolve => setTimeout(resolve, 10))
  }
} else process.send?.({ type: 'ready' })
process.on('message', async (message: { type: string; anchor?: string }) => {
  try {
    if (message.type === 'read') {
      const all: string[] = [],
        suffix: string[] = []
      const cachePath = join(
        root,
        'data',
        'sessions',
        'session',
        'session.sqlite'
      )
      const before = statSync(cachePath, { bigint: true }).mtimeNs
      await manager.read(
        { ...session, raw: true, after: message.anchor! },
        entry => {
          suffix.push(entry.id)
        }
      )
      const cacheUsed = before === statSync(cachePath, { bigint: true }).mtimeNs
      await manager.read({ ...session, raw: true }, entry => {
        all.push(entry.id)
      })
      process.send?.({
        type: 'read',
        cacheUsed,
        equal:
          JSON.stringify(suffix) ===
          JSON.stringify(all.slice(all.lastIndexOf(message.anchor!) + 1)),
        found: all.includes(message.anchor!)
      })
    }
    if (message.type === 'close') {
      await manager.close()
      process.disconnect?.()
    }
  } catch (error) {
    process.send?.({ type: 'error', message: String(error) })
  }
})
