import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, inject, test, vi } from 'vitest'
import type { PublicEntry } from '../../../events/schema.js'
import { createSessionManagerForKeeper } from '../../../manager/index.js'
import {
  testAgentEnvironment,
  testSocketRoot,
  testTempRoot
} from '../../../test/temp-root.js'
import { catalogueSchema } from '../../catalogue.js'
import { codex } from '../index.js'

const binary = inject('hyperKeeperBinary')
const script = `
const fs=require('node:fs'),rl=require('node:readline').createInterface({input:process.stdin});
const say=x=>process.stdout.write(JSON.stringify(x)+'\\n');let steer;
rl.on('line',line=>{const x=JSON.parse(line);
if(x.method==='initialize')say({id:x.id,result:{}});
if(x.method==='account/rateLimits/read')say({id:x.id,result:{rateLimits:null}});
if(x.method==='thread/start')say({id:x.id,result:{thread:{id:'thread'}}});
if(x.method==='turn/start'){say({id:x.id,result:{turn:{id:'turn'}}});say({method:'turn/started',params:{threadId:'thread',turn:{id:'turn'}}})}
if(x.method==='turn/steer'){steer=x.params.clientUserMessageId;say({id:x.id,result:{turnId:'turn'}})}
if(x.method==='turn/interrupt'){say({id:x.id,result:{}});say({method:'turn/completed',params:{threadId:'thread',turn:{id:'turn',status:'interrupted'}}});const t=setInterval(()=>{if(!fs.existsSync('late'))return;clearInterval(t);say({method:'item/completed',params:{threadId:'thread',turnId:'turn',item:{type:'userMessage',id:'echo',clientId:steer,content:[{type:'text',text:'steer'}]}}})},10)}
});`

/** A manager over a stand-in Codex that runs `agent`, in a fresh temp folder. */
const fixture = async (agent: string) => {
  if (binary === null) throw new Error('Keeper unavailable')
  const root = await mkdtemp(join(testTempRoot(), 'hyper-stopped-steer-'))
  const base = codex({ clientName: 'fixture', dataDirectory: root })
  const launchSpec: typeof base.agent.launchSpec = () => ({
    command: process.execPath,
    args: ['-e', agent],
    cwd: root,
    env: testAgentEnvironment(),
    channels: [{ id: 'stdio', type: 'stdio' }]
  })
  const provider = {
    ...base,
    agent: { ...base.agent, launchSpec },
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
  return { root, options }
}

test.skipIf(binary === null)(
  'a stopped accepted steer remains visible and a late echo confirms it after detach',
  async () => {
    const { root, options } = await fixture(script)
    let manager = await createSessionManagerForKeeper(options)
    const session = { sessionId: 'session' }
    const read = async () => {
      const entries: PublicEntry[] = []
      await manager.read(session, e => {
        entries.push(e)
      })
      return entries
    }
    try {
      await manager.startSession({
        ...session,
        provider: 'codex',
        model: 'fixture',
        folder: root,
        prompt: 'first',
        commandId: 'first'
      })
      await vi.waitFor(async () =>
        expect((await manager.getSession(session)).activeTurnId).toBe('turn')
      )
      await expect(
        manager.send({
          queue: false,
          ...session,
          commandId: 'steer',
          prompt: 'steer'
        })
      ).resolves.toBe('steered')
      await expect(
        manager.stop({ ...session, commandId: 'stop' })
      ).resolves.toBe('stopped')
      let entries = await read()
      expect(
        entries.filter(
          e => e.type === 'message.user' && e.messageId === 'steer'
        )
      ).toEqual([expect.objectContaining({ text: 'steer', unconfirmed: true })])
      expect(
        entries.filter(
          e => e.type === 'message.resolved' && e.messageId === 'steer'
        )
      ).toEqual([expect.objectContaining({ outcome: 'unknown' })])
      await manager.detach()
      manager = await createSessionManagerForKeeper(options)
      entries = await read()
      expect(
        entries.filter(
          e => e.type === 'message.user' && e.messageId === 'steer'
        )
      ).toHaveLength(1)
      expect(
        entries.filter(
          e => e.type === 'message.resolved' && e.messageId === 'steer'
        )
      ).toEqual([expect.objectContaining({ outcome: 'unknown' })])
      const live: PublicEntry[] = []
      const unsubscribe = await manager.subscribe(
        { ...session, after: null },
        entry => {
          live.push(entry)
        }
      )
      await writeFile(join(root, 'late'), '')
      await vi.waitFor(async () =>
        expect(
          (await read())
            .filter(
              e => e.type === 'message.resolved' && e.messageId === 'steer'
            )
            .map(e => (e.type === 'message.resolved' ? e.outcome : undefined))
        ).toEqual(['unknown', 'delivered'])
      )
      await vi.waitFor(() =>
        expect(
          live.filter(
            e =>
              e.type === 'message.resolved' &&
              e.messageId === 'steer' &&
              e.outcome === 'delivered'
          )
        ).toHaveLength(1)
      )
      unsubscribe()
      entries = await read()
      expect(
        entries.filter(
          e => e.type === 'message.user' && e.messageId === 'steer'
        )
      ).toHaveLength(1)
    } finally {
      await manager.close()
      await rm(root, { recursive: true, force: true })
    }
  }
)

// Codex ends the turn but never answers the steer.
const silentSteer = `
const rl=require('node:readline').createInterface({input:process.stdin});
const say=x=>process.stdout.write(JSON.stringify(x)+'\\n');
rl.on('line',line=>{const x=JSON.parse(line);
if(x.method==='initialize')say({id:x.id,result:{}});
if(x.method==='account/rateLimits/read')say({id:x.id,result:{rateLimits:null}});
if(x.method==='thread/start')say({id:x.id,result:{thread:{id:'thread'}}});
if(x.method==='turn/start'){say({id:x.id,result:{turn:{id:'turn'}}});say({method:'turn/started',params:{threadId:'thread',turn:{id:'turn'}}})}
if(x.method==='turn/steer')say({method:'turn/completed',params:{threadId:'thread',turn:{id:'turn',status:'completed'}}});
});`

test.skipIf(binary === null)(
  'Stop with a steer still unanswered after its turn ended stops it',
  async () => {
    const { root, options } = await fixture(silentSteer)
    const manager = await createSessionManagerForKeeper(options)
    const session = { sessionId: 'session' }
    try {
      await manager.startSession({
        ...session,
        provider: 'codex',
        model: 'fixture',
        folder: root,
        prompt: 'first',
        commandId: 'first'
      })
      await vi.waitFor(async () =>
        expect((await manager.getSession(session)).activeTurnId).toBe('turn')
      )
      const steer = manager.send({
        queue: false,
        ...session,
        commandId: 'steer',
        prompt: 'steer'
      })
      steer.catch(() => {})
      await vi.waitFor(async () =>
        expect((await manager.getSession(session)).activeTurnId).toBe(null)
      )
      await expect(
        manager.stop({ ...session, commandId: 'stop' })
      ).resolves.toBe('stopped')
      await expect(steer).rejects.toThrow(/Stop ended the wait/)
    } finally {
      await manager.close()
      await rm(root, { recursive: true, force: true })
    }
  }
)
