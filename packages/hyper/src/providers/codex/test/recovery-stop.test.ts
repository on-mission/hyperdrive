import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, inject, test, vi } from 'vitest'
import { createSessionManagerForKeeper } from '../../../manager/index.js'
import {
  testAgentEnvironment,
  testSocketRoot,
  testTempRoot
} from '../../../test/temp-root.js'
import { catalogueSchema } from '../../catalogue.js'
import { codex } from '../index.js'

const keeperBinary = inject('hyperKeeperBinary')
const fixture = `
const {createInterface}=require('node:readline');
const {writeFileSync,existsSync,appendFileSync}=require('node:fs');
const say=x=>process.stdout.write(JSON.stringify(x)+'\\n');
let turns=0;
let resumed=false;
createInterface({input:process.stdin}).on('line',line=>{
 const m=JSON.parse(line);
 if(m.method==='initialize') say({id:m.id,result:{}});
 if(m.method==='account/rateLimits/read') say({id:m.id,result:{rateLimits:null}});
 if(m.method==='thread/start'){appendFileSync('starts','thread/start\\n');say({id:m.id,result:{thread:{id:'root'}}});}
 if(m.method==='turn/start') {
   if(resumed && existsSync('gone')) {const turn='next-'+(++turns);appendFileSync('delivered',JSON.stringify(m.params)+'\\n');say({id:m.id,result:{turn:{id:turn}}});say({method:'turn/started',params:{threadId:'root',turn:{id:turn}}});say({method:'turn/completed',params:{threadId:'root',turn:{id:turn,status:'completed',error:null,items:[]}}});return;}
   if(++turns===1 && existsSync('ordinary-refusal')) {
     writeFileSync('recovery-waiting','');
     const timer=setInterval(()=>{if(!existsSync('release-recovery'))return;clearInterval(timer);say({id:m.id,error:{code:-32602,message:'unknown model'}})},10);
   } else if(turns===1) say({id:m.id,error:{code:-32600,message:'thread not found'}});
   else {say({id:m.id,result:{turn:{id:'turn'}}}); say({method:'turn/started',params:{threadId:'root',turn:{id:'turn'}}});}
 }
 if(m.method==='thread/resume') {
   writeFileSync('recovery-waiting','');
   const timer=setInterval(()=>{if(!existsSync('release-recovery'))return;clearInterval(timer);
     if(existsSync('missing-recovery')){writeFileSync('gone','');say({id:m.id,error:{code:-32600,message:'no rollout found for thread id root'}})}
     else if(existsSync('fail-recovery'))say({id:m.id,error:{code:-32000,message:'reload refused'}});
     else {resumed=true;say({id:m.id,result:{thread:{id:'root'}}});}
   },10);
 }
 if(m.method==='turn/interrupt') {say({id:m.id,result:{}});say({method:'turn/completed',params:{threadId:'root',turn:{id:'turn',status:'interrupted',error:null}}});}
});`

const testProvider = (root: string, program = fixture) => {
  const base = codex({ clientName: 'recovery-test' })
  const provider = {
    ...base,
    agent: {
      ...base.agent,
      launchSpec: () => ({
        command: process.execPath,
        args: ['-e', program],
        cwd: root,
        channels: [{ id: 'stdio' as const, type: 'stdio' as const }],
        env: testAgentEnvironment()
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
              id: 'gpt-6.1-terra',
              maker: 'Test',
              family: null,
              version: null,
              displayName: 'test',
              recommended: false,
              contextWindow: null,
              options: [
                {
                  id: 'permission',
                  label: 'Permission',
                  kind: 'select',
                  apply: { when: 'anytime', unset: 'omit', scope: 'session' },
                  choices: [{ id: 'supervised', label: 'Supervised' }]
                }
              ]
            }
          ]
        })
    }
  }
  return provider
}
test
  .skipIf(keeperBinary === null)
  .each(['success', 'failure', 'ordinary'] as const)(
  'stop waits for a gated %s recovery',
  async scenario => {
    const root = await mkdtemp(join(testTempRoot(), 'hxrs-'))
    const provider = testProvider(root)
    const manager = await createSessionManagerForKeeper({
      nodeBinary: process.execPath,
      dataDirectory: join(root, 'data'),
      socketRoot: testSocketRoot(root),
      keeperBinary: keeperBinary!,
      providers: [provider]
    })
    try {
      const session = await manager.startSession({
        provider: 'codex',
        model: 'gpt-6.1-terra',
        settings: { permission: 'supervised' },
        folder: root,
        prompt: '',
        commandId: 'initial'
      })
      if (scenario === 'ordinary')
        await writeFile(join(root, 'ordinary-refusal'), '')
      const sending = manager.send({
        ...session,
        commandId: 'prompt',
        queue: true,
        prompt: 'hello'
      })
      await vi.waitFor(() => stat(join(root, 'recovery-waiting')), {
        timeout: 15000
      })
      let finished = false
      const stop = manager
        .stop({ ...session, commandId: 'stop' })
        .then(result => {
          finished = true
          return result
        })
      await new Promise(resolve => setTimeout(resolve, 100))
      expect(finished).toBe(false)
      if (scenario === 'failure')
        await writeFile(join(root, 'fail-recovery'), '')
      await writeFile(join(root, 'release-recovery'), '')
      const result = await Promise.race([
        stop,
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('stop timed out')), 3000)
        )
      ])
      if (scenario === 'success') expect(result).toBe('stopped')
      if (scenario !== 'success') {
        const entries: Array<{ type: string; outcome?: string | undefined }> =
          []
        await manager.read(session, entry => {
          entries.push(entry)
        })
        expect(
          entries.filter(
            entry =>
              entry.type === 'turn.completed' && entry.outcome === 'failed'
          )
        ).toHaveLength(1)
      }
      await Promise.race([
        sending,
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('send timed out')), 3000)
        )
      ])
    } finally {
      await writeFile(join(root, 'release-recovery'), '').catch(() => {})
      await manager.close().catch(() => {})
      await rm(root, { recursive: true, force: true })
    }
  },
  30000
)

test.skipIf(keeperBinary === null).each(['missing', 'restored'] as const)(
  'a missing Codex thread fails the prompt and keeps its handle when it is %s',
  async scenario => {
    const root = await mkdtemp(join(testTempRoot(), 'hxrg-'))
    const manager = await createSessionManagerForKeeper({
      nodeBinary: process.execPath,
      dataDirectory: join(root, 'data'),
      socketRoot: testSocketRoot(root),
      keeperBinary: keeperBinary!,
      providers: [testProvider(root)]
    })
    try {
      const session = await manager.startSession({
        provider: 'codex',
        model: 'gpt-6.1-terra',
        settings: { permission: 'supervised' },
        folder: root,
        prompt: '',
        commandId: 'initial'
      })
      await manager.send({
        ...session,
        commandId: 'first',
        queue: true,
        prompt: 'first'
      })
      await vi.waitFor(() => stat(join(root, 'recovery-waiting')), {
        timeout: 15000
      })
      await writeFile(join(root, 'missing-recovery'), '')
      await writeFile(join(root, 'release-recovery'), '')
      const rows = async () => {
        const result: Array<{
          type: string
          outcome?: string | undefined
          messageId?: string
          error?: string
        }> = []
        await manager.read(session, row => {
          result.push(row)
        })
        return result
      }
      await vi.waitFor(
        async () => {
          expect(
            (await rows()).filter(row => row.type === 'turn.completed')
          ).toEqual([
            expect.objectContaining({
              outcome: 'failed',
              error: 'no rollout found for thread id root'
            })
          ])
        },
        { timeout: 15000 }
      )
      expect((await manager.getSession(session)).vendorSessionId).toBe('root')

      const second = {
        ...session,
        commandId: 'second',
        prompt: 'second',
        queue: false
      }
      if (scenario === 'missing') {
        await expect(manager.send(second)).rejects.toThrow(
          'no rollout found for thread id root'
        )
        expect(
          (await rows()).filter(row => row.type === 'turn.completed')
        ).toHaveLength(1)
        await expect(stat(join(root, 'delivered'))).rejects.toMatchObject({
          code: 'ENOENT'
        })
      } else {
        await rm(join(root, 'missing-recovery'))
        await manager.send(second)
        await vi.waitFor(
          async () =>
            expect(
              (await rows())
                .filter(row => row.type === 'turn.completed')
                .map(row => row.outcome)
            ).toEqual(['failed', 'completed']),
          { timeout: 15000 }
        )
        const delivered = (await readFile(join(root, 'delivered'), 'utf8'))
          .trim()
          .split('\n')
          .map(line => JSON.parse(line))
        expect(delivered).toEqual([
          expect.objectContaining({
            threadId: 'root',
            input: [expect.objectContaining({ text: 'second' })]
          })
        ])
      }
      expect(await readFile(join(root, 'starts'), 'utf8')).toBe(
        'thread/start\n'
      )
      expect((await manager.getSession(session)).vendorSessionId).toBe('root')
    } finally {
      await writeFile(join(root, 'release-recovery'), '').catch(() => {})
      await manager.close().catch(() => {})
      await rm(root, { recursive: true, force: true })
    }
  },
  60000
)
