import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, inject, test, vi } from 'vitest'
import { DurableSessionStore } from '../../../host/session-store.js'
import { createSessionManagerForKeeper } from '../../../manager/index.js'
import {
  testAgentEnvironment,
  testSocketRoot,
  testTempRoot
} from '../../../test/temp-root.js'
import { catalogueSchema } from '../../catalogue.js'
import { codex } from '../index.js'

const keeperBinary = inject('hyperKeeperBinary')
const script = `
const fs=require('node:fs');const rl=require('node:readline').createInterface({input:process.stdin});
const say=x=>process.stdout.write(JSON.stringify(x)+'\\n');let active=null;
function finish(id){const turn='turn-'+id;active=turn;if(id!=='command/first/0')say({id,result:{turn:{id:turn}}});say({method:'turn/started',params:{threadId:'thread',turn:{id:turn}}});if(id!=='command/first/0'||fs.existsSync('finish-first')){say({method:'turn/completed',params:{threadId:'thread',turn:{id:turn,status:'completed'}}});if(id==='command/first/0')fs.writeFileSync('first-ended','');active=null}}
rl.on('line',line=>{const x=JSON.parse(line);fs.appendFileSync('wire',line+'\\n');
if(x.method==='initialize')return say({id:x.id,result:{}});
if(x.method==='account/rateLimits/read')return say({id:x.id,result:{rateLimits:null}});
if(x.method==='thread/start'||x.method==='thread/resume')return say({id:x.id,result:{thread:{id:'thread'}}});
if(x.method==='turn/start'){if(x.id==='command/first/0'){say({id:x.id,result:{turn:{id:'turn-'+x.id}}});fs.writeFileSync('first-written','');const t=setInterval(()=>{if(!fs.existsSync('release-first'))return;clearInterval(t);finish(x.id)},5);return}if(fs.existsSync('hold-next')){fs.writeFileSync('next-written','');return}finish(x.id);return}
if(x.method==='turn/steer'){say({id:x.id,result:{}});return}
if(x.method==='turn/interrupt'){say({id:x.id,result:{}});if(active)say({method:'turn/completed',params:{threadId:'thread',turn:{id:active,status:'interrupted'}}});active=null;return}
});`

const setup = async () => {
  if (keeperBinary === null) throw new Error('Keeper unavailable')
  const root = await mkdtemp(join(testTempRoot(), 'hyper-resend-'))
  const base = codex({ clientName: 'fixture', dataDirectory: root })
  const provider = {
    ...base,
    agent: {
      ...base.agent,
      launchSpec: () => ({
        command: process.execPath,
        args: ['-e', script],
        cwd: root,
        env: testAgentEnvironment(),
        channels: [{ type: 'stdio' as const, id: 'stdio' as const }]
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
              id: 'fixture',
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
    nodeBinary: process.execPath,
    dataDirectory: join(root, 'data'),
    socketRoot: testSocketRoot(root),
    keeperBinary,
    providers: [provider]
  }
  return {
    root,
    options,
    manager: await createSessionManagerForKeeper(options)
  }
}
const writes = async (root: string) =>
  (await readFile(join(root, 'wire'), 'utf8'))
    .trim()
    .split('\n')
    .map(
      line =>
        JSON.parse(line) as {
          id?: string
          method?: string
          params?: { input?: unknown }
        }
    )

test.skipIf(keeperBinary === null)(
  'a written but unanswered prompt is never written again after detach',
  async () => {
    const { root, options, manager: initial } = await setup()
    let manager = initial
    const session = { sessionId: 'session' }
    try {
      await writeFile(join(root, 'finish-first'), '')
      await writeFile(join(root, 'release-first'), '')
      await manager.startSession({
        ...session,
        provider: 'codex',
        model: 'fixture',
        folder: root,
        prompt: 'first',
        commandId: 'first'
      })
      await vi.waitFor(
        async () =>
          expect((await manager.getSession(session)).activeTurnId).toBeNull(),
        { timeout: 10000 }
      )
      await writeFile(join(root, 'hold-next'), '')
      const message = {
        ...session,
        commandId: 'retry',
        prompt: 'preface\n\nhello',
        queue: false
      }
      const sending = manager.send(message)
      void sending.catch(() => undefined)
      await vi.waitFor(() => stat(join(root, 'next-written')), {
        timeout: 10000
      })
      expect(['queued', 'handed-over']).toContain(await sending)
      await manager.detach()
      manager = await createSessionManagerForKeeper(options)
      expect(
        (await writes(root)).filter(x => x.id === 'command/retry/0')
      ).toHaveLength(1)
      expect(await manager.send(message)).toBe('handed-over')
      expect(
        (await writes(root)).filter(x => x.id === 'command/retry/0')
      ).toHaveLength(1)
    } finally {
      await manager.close().catch(() => undefined)
      await rm(root, { recursive: true, force: true })
    }
  },
  20000
)

test.skipIf(keeperBinary === null).each(['two'] as const)(
  'waiting act-now sends: %s',
  async () => {
    const { root, options, manager: initial } = await setup()
    let manager = initial
    const session = { sessionId: 'session' }
    const intent = Promise.withResolvers<void>()
    const seen: string[] = []
    const originalAppend = DurableSessionStore.prototype.appendHistory
    const spy = vi
      .spyOn(DurableSessionStore.prototype, 'appendHistory')
      .mockImplementation(function (
        this: ReturnType<typeof DurableSessionStore.open>,
        id,
        entries
      ) {
        const result = originalAppend.call(this, id, entries)
        seen.push(JSON.stringify(entries))
        if (JSON.stringify(entries).includes('"commandId":"retry"'))
          intent.resolve()
        return result
      })
    try {
      const first = manager.startSession({
        ...session,
        provider: 'codex',
        model: 'fixture',
        folder: root,
        prompt: 'first',
        commandId: 'first'
      })
      void first.catch(() => undefined)
      await vi.waitFor(() => stat(join(root, 'first-written')), {
        timeout: 10000
      })
      const message = {
        ...session,
        commandId: 'retry',
        prompt: 'preface\n\nhello',
        queue: false
      }
      const sending = manager.send(message)
      void sending.catch(() => undefined)
      await intent.promise
      const secondMessage = {
        ...session,
        commandId: 'retry-two',
        prompt: 'second preface\n\nsecond',
        queue: false
      }
      const second = manager.send(secondMessage)
      void second.catch(() => undefined)

      expect(
        seen.some(entry => entry.includes('"commandId":"retry-two"'))
      ).toBe(false)
      let deadline: ReturnType<typeof setTimeout> | undefined
      try {
        await Promise.race([
          manager.detach(),
          new Promise<never>((_, reject) => {
            deadline = setTimeout(
              () => reject(new Error('detach did not finish promptly')),
              5000
            )
          })
        ])
      } finally {
        clearTimeout(deadline)
      }
      await expect(sending).rejects.toMatchObject({ kind: 'hyper-unavailable' })
      await expect(second).rejects.toMatchObject({
        kind: 'hyper-unavailable'
      })
      manager = await createSessionManagerForKeeper(options)
      expect(
        (await writes(root)).filter(
          x => x.id === 'command/retry/0' || x.id === 'command/retry-two/0'
        )
      ).toHaveLength(0)
      await writeFile(join(root, 'finish-first'), '')
      await writeFile(join(root, 'release-first'), '')
      await vi.waitFor(() => stat(join(root, 'first-ended')), {
        timeout: 10000
      })
      await vi.waitFor(
        async () => {
          let completed = false
          await manager.read(session, entry => {
            if (
              entry.type === 'turn.completed' &&
              entry.turnId === 'turn-command/first/0'
            )
              completed = true
          })
          expect(completed).toBe(true)
        },
        { timeout: 10000 }
      )
      expect(
        (await writes(root)).filter(
          x => x.id === 'command/retry/0' || x.id === 'command/retry-two/0'
        )
      ).toHaveLength(0)
      await manager.send(message)
      await vi.waitFor(
        async () => {
          const confirmed: string[] = []
          await manager.read(session, entry => {
            if (entry.type === 'turn.confirmed') confirmed.push(entry.commandId)
          })
          expect(confirmed).toContain('retry')
        },
        { timeout: 10000 }
      )
      await expect(manager.send(message)).resolves.toBe('started')
      await manager.send(secondMessage)
      await vi.waitFor(
        async () => {
          const confirmed: string[] = []
          await manager.read(session, entry => {
            if (entry.type === 'turn.confirmed') confirmed.push(entry.commandId)
          })
          expect(confirmed).toContain('retry-two')
        },
        { timeout: 10000 }
      )
      await expect(manager.send(secondMessage)).resolves.toBe('started')
      const delivered = (await writes(root)).filter(
        x => x.id === 'command/retry/0' || x.id === 'command/retry-two/0'
      )
      expect(delivered.map(x => x.id)).toEqual([
        'command/retry/0',
        'command/retry-two/0'
      ])
      expect(JSON.stringify(delivered[0]?.params?.input)).toContain('preface')
      expect(JSON.stringify(delivered[1]?.params?.input)).toContain(
        'second preface'
      )
    } finally {
      spy.mockRestore()
      await manager.close().catch(() => undefined)
      await rm(root, { recursive: true, force: true })
    }
  },
  20000
)
