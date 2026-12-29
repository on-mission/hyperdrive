import { registerHooks } from 'node:module'
import { join } from 'node:path'

const [root, binary, role, scenario] = process.argv.slice(2) as [
  string,
  string,
  string,
  string
]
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
    if (
      role !== 'a' ||
      scenario !== 'reload-gate' ||
      !url.endsWith('/host/pump.ts')
    )
      return loaded
    const source = String(loaded.source)
    const marker = '        wrote = true\n        try {'
    if (!source.includes(marker)) throw new Error('Retry gate not found')
    return {
      ...loaded,
      source: source.replace(
        marker,
        "        if (id.includes('recovery%2Fprompt%2Fturn')) { process.send?.({type: 'before-retry'}); process.kill(process.pid, 'SIGSTOP') }\n" +
          marker
      )
    }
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
      args: [join(import.meta.dirname, 'once-only-agent.cjs'), root, scenario],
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
  await manager.send({
    queue: false,
    ...session,
    commandId: 'prompt',
    prompt: 'hello'
  })
}
process.send?.({ type: 'ready' })
process.on('message', async (message: string) => {
  try {
    if (message === 'detach') {
      await manager.detach()
      process.send?.({ type: 'detached' })
      process.disconnect?.()
    }
    if (message === 'stop')
      process.send?.({
        type: 'stopped',
        result: await manager.stop({ ...session, commandId: 'stop' })
      })
    if (message === 'close') {
      await manager.close()
      process.send?.({ type: 'closed' })
      process.disconnect?.()
    }
  } catch (error) {
    process.send?.({ type: 'error', message: String(error) })
  }
})
