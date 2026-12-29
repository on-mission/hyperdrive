import { registerHooks } from 'node:module'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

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
const { testAgentEnvironment, testSocketRoot } = await import(
  '../../../test/temp-root.js'
)
const { createSessionManagerForKeeper } = await import(
  '../../../manager/index.js'
)
const { claude } = await import('../index.js')
const [root, binary, role] = process.argv.slice(2) as [string, string, string]
const provider = claude({ clientName: 'Hyper' })
provider.agent.launchSpec = () => ({
  command: process.execPath,
  args: [join(root, 'agent.cjs')],
  cwd: root,
  env: testAgentEnvironment(),
  channels: [{ id: 'stdio', type: 'stdio' }]
})
const manager = await createSessionManagerForKeeper({
  nodeBinary: process.execPath,
  dataDirectory: join(root, 'data'),
  socketRoot: testSocketRoot(root),
  keeperBinary: binary,
  providers: [provider]
})
const session = { sessionId: 'session' }
try {
  if (role === 'a') {
    await manager.startSession({
      ...session,
      provider: 'claude',
      model: 'claude-haiku-5-5',
      folder: root,
      commandId: 'first',
      prompt: 'first'
    })
    for (
      let i = 0;
      i < 500 && (await manager.getSession(session)).activeTurnId === null;
      i++
    )
      await delay(10)
    void manager
      .send({
        ...session,
        commandId: 'follow',
        prompt: 'follow',
        queue: false
      })
      .catch(() => undefined)
    const { stat } = await import('node:fs/promises')
    for (let i = 0; i < 500; i++) {
      try {
        await stat(join(root, 'steer-id'))
        break
      } catch {
        await delay(10)
      }
    }
    const stopping = manager.stop({ ...session, commandId: 'stop' })
    void stopping.catch(() => undefined)
    for (let i = 0; i < 500; i++) {
      try {
        await stat(join(root, 'first-ended'))
        if ((await manager.getSession(session)).activeTurnId === null) break
      } catch {}
      await delay(10)
    }
    process.send?.({ type: 'ready-to-kill' })
    await new Promise(() => {})
  } else {
    let done = false
    const stopping = manager
      .stop({ ...session, commandId: 'stop' })
      .then(value => {
        done = true
        return value
      })
    await delay(150)
    process.send?.({ type: done ? 'early' : 'waiting' })
    const result = await stopping
    process.send?.({ type: 'done', result })
    const { stat } = await import('node:fs/promises')
    for (;;) {
      try {
        await stat(join(root, 'finish'))
        break
      } catch {
        await delay(10)
      }
    }
    const steer = await (await import('node:fs/promises')).readFile(
      join(root, 'steer-id'),
      'utf8'
    )
    const starts: string[] = []
    await manager.read(session, entry => {
      if (entry.type === 'turn.started' && entry.turnId === steer)
        starts.push(entry.turnId)
    })
    process.send?.({ type: 'shown', count: starts.length })
  }
} finally {
  await manager.close()
  process.disconnect?.()
}
