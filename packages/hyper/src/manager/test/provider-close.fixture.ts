import { type ChildProcess, spawn } from 'node:child_process'
import { once } from 'node:events'
import { registerHooks } from 'node:module'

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

const { createSessionManager } = await import('../../index.js')
const { fakeProvider } = await import('../../test/fake-provider.js')
const [dataDirectory, keeperBinary, method] = process.argv.slice(2)
if (
  !dataDirectory ||
  !keeperBinary ||
  (method !== 'close' && method !== 'detach')
)
  throw new Error('Missing provider-close fixture inputs.')

let child: ChildProcess | undefined
const base = fakeProvider()
const provider = {
  ...base,
  models: {
    async catalogue() {
      if (child === undefined) {
        child = spawn(process.execPath, ['-e', 'process.stdin.resume()'])
        await once(child, 'spawn')
        process.send?.({ pid: child.pid })
      }
      return { provider: base.id, plan: null, fetchedAt: 0, models: [] }
    }
  },
  async close() {
    if (child === undefined) return
    const held = child
    child = undefined
    const exited = once(held, 'exit')
    held.stdin?.end()
    await exited
  }
}

const options = { dataDirectory, keeperBinary, providers: [provider] }
for (const shutdown of [method, 'close'] as const) {
  const manager = await createSessionManager(options)
  await manager.listCatalogue({ providerId: provider.id })
  await manager[shutdown]()
}
