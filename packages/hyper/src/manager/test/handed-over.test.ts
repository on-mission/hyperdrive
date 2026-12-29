import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, inject, test, vi } from 'vitest'
import { catalogueSchema } from '../../providers/catalogue.js'
import { codex } from '../../providers/codex/index.js'
import {
  testAgentEnvironment,
  testSocketRoot,
  testTempRoot
} from '../../test/temp-root.js'
import { createSessionManagerForKeeper } from '../index.js'

const binary = inject('hyperKeeperBinary')

test
  .skipIf(binary === null)
  .each([
    'normal',
    'detach',
    'confirmed-detach',
    'notification-first',
    'reply-without-status',
    'exit',
    'exit-restart',
    'agent'
  ] as const)('a written prompt reports evidence across %s', async mode => {
  if (binary === null) throw new Error('Keeper unavailable')
  const root = await mkdtemp(join(testTempRoot(), 'hyper-confirm-prompt-'))
  const script = `
const fs=require('node:fs');const rl=require('node:readline').createInterface({input:process.stdin});
const say=x=>process.stdout.write(JSON.stringify(x)+'\\n');
const mode=${JSON.stringify(mode)};
rl.on('line',line=>{const x=JSON.parse(line);const rpc=result=>say({id:x.id,result});
if(x.method==='initialize')return rpc({});
if(x.method==='account/rateLimits/read')return rpc({rateLimits:null});
if(x.method==='thread/start'||x.method==='thread/resume')return rpc({thread:{id:'thread'}});
if(x.method==='turn/start'){fs.appendFileSync('writes','one\\n');const notify=()=>say({method:'turn/started',params:{threadId:'thread',turn:{id:'turn',status:'inProgress'}}});const wait=setInterval(()=>{if(fs.existsSync('exit'))process.exit(0);if(!fs.existsSync('confirm'))return;clearInterval(wait);if(mode==='notification-first'){notify();fs.writeFileSync('first-frame','');const gate=setInterval(()=>{if(!fs.existsSync('second-frame'))return;clearInterval(gate);rpc({turn:{id:'turn'}})},5)}else if(mode==='reply-without-status'){rpc({turn:{id:'turn'}});fs.writeFileSync('first-frame','');const gate=setInterval(()=>{if(!fs.existsSync('second-frame'))return;clearInterval(gate);notify()},5)}else{rpc({turn:{id:'turn',status:'inProgress'}});notify()}},5);return}
if(x.method==='turn/interrupt'){rpc({});say({method:'turn/completed',params:{threadId:'thread',turn:{id:'turn',status:'interrupted'}}})}
});`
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
        channels: [{ id: 'stdio' as const, type: 'stdio' as const }]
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
    keeperBinary: binary,
    providers: [provider]
  }
  let manager = await createSessionManagerForKeeper(options)
  const session = { sessionId: 'session' }
  const send = () =>
    manager.send({
      ...session,
      commandId: 'probe',
      prompt: 'hello',
      queue: mode === 'agent'
    })
  try {
    await manager.startSession({
      ...session,
      provider: 'codex',
      model: 'fixture',
      folder: root,
      prompt: ''
    })
    const first = send().then(
      value => ({ value }),
      error => ({ error })
    )
    await vi.waitFor(() => stat(join(root, 'writes')), { timeout: 15_000 })
    if (mode === 'agent') expect(await first).toEqual({ value: 'queued' })
    if (mode === 'detach') {
      await manager.detach()
      await first
      manager = await createSessionManagerForKeeper(options)
      expect(await send()).toBe('handed-over')
      const events: string[] = []
      await manager.read(session, event => {
        if (event.type === 'turn.confirmed') events.push(event.commandId)
      })
      expect(events).toEqual([])
    }
    if (mode === 'exit' || mode === 'exit-restart') {
      await writeFile(join(root, 'exit'), '')
      await first
      await vi.waitFor(
        async () =>
          expect((await manager.getSession(session)).process).toBeNull(),
        { timeout: 15_000 }
      )
      await expect(send()).rejects.toMatchObject({ delivery: 'unknown' })
      if (mode === 'exit-restart') {
        await rm(join(root, 'exit'))
        const next = manager.send({
          queue: false,
          ...session,
          commandId: 'next',
          prompt: 'next'
        })
        await vi.waitFor(
          async () =>
            expect(
              (await readFile(join(root, 'writes'), 'utf8')).trim().split('\n')
            ).toHaveLength(2),
          { timeout: 15_000 }
        )
        await writeFile(join(root, 'confirm'), '')
        await next
        await expect(send()).rejects.toMatchObject({ delivery: 'unknown' })
      }
    } else {
      await writeFile(join(root, 'confirm'), '')
      if (mode === 'notification-first' || mode === 'reply-without-status') {
        await vi.waitFor(() => stat(join(root, 'first-frame')), {
          timeout: 15_000
        })
        const events: string[] = []
        await manager.read(session, event => {
          if (event.type === 'turn.confirmed') events.push(event.commandId)
        })
        expect(events).toEqual([])
        await writeFile(join(root, 'second-frame'), '')
      }
      await first
      await vi.waitFor(
        async () => {
          const events: string[] = []
          await manager.read(session, event => {
            if (event.type === 'turn.confirmed') events.push(event.commandId)
          })
          expect(events).toEqual(['probe'])
        },
        { timeout: 15_000 }
      )
      if (mode === 'confirmed-detach') {
        await manager.detach()
        manager = await createSessionManagerForKeeper(options)
        const events: string[] = []
        await manager.read(session, event => {
          if (event.type === 'turn.confirmed') events.push(event.commandId)
        })
        expect(events).toEqual(['probe'])
      }
      expect(await send()).toBe(mode === 'agent' ? 'queued' : 'started')
    }
    expect(
      (await readFile(join(root, 'writes'), 'utf8')).trim().split('\n')
    ).toEqual(mode === 'exit-restart' ? ['one', 'one'] : ['one'])
  } finally {
    await manager.close()
    await rm(root, { recursive: true, force: true })
  }
})
