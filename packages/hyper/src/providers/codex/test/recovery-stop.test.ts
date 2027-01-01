import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, inject, test, vi } from 'vitest'
import { z } from 'zod'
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
  .each(['new send', 'release of a persisted queue'] as const)(
  'an ephemeral fork survives a refused relaunch and reports a failure after its agent exits (%s)',
  async scenario => {
    const root = await mkdtemp(join(testTempRoot(), 'hx-ephemeral-'))
    const provider = testProvider(
      root,
      `
const read = require('node:readline').createInterface({input: process.stdin});
const {appendFileSync, existsSync, writeFileSync} = require('node:fs');
const say = frame => process.stdout.write(JSON.stringify(frame) + '\\n');
let threadId = 'root';
read.on('line', line => {
  const frame = JSON.parse(line);
  if (!frame.method) return;
  appendFileSync('methods', JSON.stringify(frame.method) + '\\n');
  const reply = result => say({id: frame.id, result});
  if (frame.method === 'initialize') reply({});
  if (frame.method === 'account/rateLimits/read') reply({rateLimits: null});
  if (frame.method === 'config/read') reply({config: {}});
  if (frame.method === 'thread/start') reply({thread: {id: threadId}});
  if (frame.method === 'thread/fork') {
    threadId = 'fork';
    reply({thread: {id: threadId, ephemeral: frame.params.ephemeral}});
  }
  if (frame.method === 'thread/resume')
    say({id: frame.id, error: {code: -32600, message: 'no rollout found for thread id fork'}});
  if (frame.method === 'turn/start') {
    const hold = frame.params.input.some(item => item.text === 'Hold');
    const turn = {id: (hold ? 'held-' : 'turn-') + threadId};
    reply({turn});
    say({method: 'turn/started', params: {threadId, turn}});
    if (hold) {
      process.on('exit', () => writeFileSync('fork-exited', String(process.pid)));
      setInterval(() => {
        if (existsSync('exit-fork')) process.exit(0);
      }, 10);
      return;
    }
    say({method: 'turn/completed', params: {threadId, turn: {...turn, status: 'completed', items: []}}});
  }
});
`
    )
    const options = {
      nodeBinary: process.execPath,
      dataDirectory: join(root, 'data'),
      socketRoot: testSocketRoot(root),
      keeperBinary: keeperBinary!,
      providers: [provider],
      hostTools: {
        name: 'test_tools',
        helpers: 'allow' as const,
        tools: [
          {
            name: 'test',
            description: 'Returns a test response.',
            input: z.object({}),
            permission: 'allow' as const
          }
        ],
        call: async () => ({ text: 'test' })
      }
    }
    let manager = await createSessionManagerForKeeper(options)
    try {
      const parent = await manager.startSession({
        provider: 'codex',
        model: 'gpt-6.1-terra',
        settings: { permission: 'supervised' },
        folder: root,
        prompt: 'Parent'
      })
      await vi.waitFor(async () =>
        expect((await manager.getSession(parent)).lastTurn?.outcome).toBe(
          'completed'
        )
      )
      const { sessionId, ephemeral } = await manager.forkSession({
        sessionId: parent.sessionId,
        copyHistory: false,
        ephemeral: true
      })
      expect(ephemeral).toBe(true)
      await expect(
        manager.setHostTools({ sessionId, hostTools: ['test'] })
      ).rejects.toMatchObject({
        kind: 'invalid-request',
        message: expect.stringContaining('ephemeral conversation')
      })
      expect((await manager.getSession({ sessionId })).hostTools).toEqual([])

      await manager.send({ sessionId, commandId: 'working', prompt: 'Child' })
      await vi.waitFor(async () =>
        expect(
          (await manager.getSession({ sessionId })).lastTurn?.outcome
        ).toBe('completed')
      )
      const lost =
        scenario === 'new send' ? ['lost'] : ['waiting-1', 'waiting-2']
      if (scenario === 'new send') {
        await manager.close()
        manager = await createSessionManagerForKeeper(options)
        await expect(
          manager.send({ sessionId, commandId: 'lost', prompt: 'Lost' })
        ).resolves.toBe('queued')
      } else {
        await manager.send({
          sessionId,
          commandId: 'hold',
          queue: false,
          prompt: 'Hold'
        })
        await vi.waitFor(async () =>
          expect((await manager.getSession({ sessionId })).activeTurnId).toBe(
            'held-fork'
          )
        )
        for (const commandId of lost)
          await expect(
            manager.send({ sessionId, commandId, prompt: 'Waiting' })
          ).resolves.toBe('queued')
        await manager.detach()
        await manager.close()
        try {
          await writeFile(join(root, 'exit-fork'), '')
          await vi.waitFor(async () => {
            const pid = Number(
              await readFile(join(root, 'fork-exited'), 'utf8')
            )
            expect(() => process.kill(pid, 0)).toThrow(
              expect.objectContaining({ code: 'ESRCH' })
            )
          })
        } finally {
          manager = await createSessionManagerForKeeper(options)
        }
        expect((await manager.getSession({ sessionId })).queueHold).toBe(
          'opened'
        )
        const release = { sessionId, commandId: 'release' }
        await expect(manager.releaseQueue(release)).resolves.toBe('released')
        await expect(manager.releaseQueue(release)).resolves.toBe('released')
        expect((await manager.getSession({ sessionId })).queueHold).toBeNull()
      }
      await vi.waitFor(async () => {
        const resolutions: unknown[] = []
        await manager.read({ sessionId }, item => {
          if (item.type === 'message.resolved' && lost.includes(item.messageId))
            resolutions.push(item)
        })
        expect(resolutions).toEqual(
          lost.map(messageId =>
            expect.objectContaining({
              messageId,
              outcome: 'failed',
              reason: expect.stringContaining('cannot be resumed'),
              failure: expect.objectContaining({ kind: 'conversation-missing' })
            })
          )
        )
      })
      expect(await readFile(join(root, 'methods'), 'utf8')).not.toContain(
        'thread/resume'
      )
    } finally {
      await manager.close()
      await rm(root, { recursive: true, force: true })
    }
  }
)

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
