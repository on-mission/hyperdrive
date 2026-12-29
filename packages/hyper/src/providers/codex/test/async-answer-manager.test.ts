import {
  mkdtemp,
  readFile,
  rename,
  rm,
  stat,
  writeFile
} from 'node:fs/promises'
import { join } from 'node:path'
import { expect, inject, test, vi } from 'vitest'
import { TableSessionLedger } from '../../../host/ledger.js'
import { createSessionManagerForKeeper } from '../../../manager/index.js'
import {
  testAgentEnvironment,
  testSocketRoot,
  testTempRoot
} from '../../../test/temp-root.js'
import { catalogueSchema } from '../../catalogue.js'
import { codex } from '../index.js'

const binary = inject('hyperKeeperBinary')
test
  .skipIf(binary === null)
  .each([
    'accepted',
    'retry-before-accepted',
    'end-accepted',
    'accepted-slow-ledger',
    'refused',
    'turn-end',
    'detach',
    'stop',
    'concurrent-answer',
    'concurrent-refusal'
  ] as const)(
  'async answer confirmation: %s',
  async outcome => {
    if (binary === null) throw new Error('Keeper unavailable')
    const root = await mkdtemp(join(testTempRoot(), 'hyper-async-answer-'))
    const dispositionReached = Promise.withResolvers<void>()
    const releaseDisposition = Promise.withResolvers<void>()
    const originalRecord = TableSessionLedger.prototype.recordCommandResult
    const recordSpy = vi
      .spyOn(TableSessionLedger.prototype, 'recordCommandResult')
      .mockImplementation(async function (
        this: TableSessionLedger,
        id,
        result
      ) {
        if (
          outcome === 'accepted-slow-ledger' &&
          id === 'answer' &&
          result.disposition === 'accepted'
        ) {
          dispositionReached.resolve()
          await releaseDisposition.promise
        }
        return originalRecord.call(this, id, result)
      })
    const script = `
const fs=require('node:fs');const rl=require('node:readline').createInterface({input:process.stdin});
const say=x=>process.stdout.write(JSON.stringify(x)+'\\n');const rpc=(id,result)=>say({id,result});
rl.on('line',line=>{const x=JSON.parse(line);
if(x.method==='initialize')return rpc(x.id,{});
if(x.method==='account/rateLimits/read')return rpc(x.id,{rateLimits:null});
if(x.method==='thread/start')return rpc(x.id,{thread:{id:'thread'}});
if(x.method==='turn/start') {rpc(x.id,{turn:{id:'first'}});say({method:'turn/started',params:{threadId:'thread',turn:{id:'first'}}});say({method:'item/completed',params:{threadId:'thread',turnId:'first',item:{type:'agentMessage',id:'question',text:'Continue?',phase:'final_answer',delivery:'async',questions:[{title:'Continue?',options:[]}]}}});say({method:'turn/completed',params:{threadId:'thread',turn:{id:'first',status:'completed'}}});const g=setInterval(()=>{if(!fs.existsSync('start-working'))return;clearInterval(g);say({method:'turn/started',params:{threadId:'thread',turn:{id:'working'}}})},10);return}
if(x.method==='turn/steer') {fs.appendFileSync('writes',JSON.stringify(x)+'\\n');const g=setInterval(()=>{if(!fs.existsSync('reply'))return;const mode=fs.readFileSync('reply','utf8');clearInterval(g);fs.writeFileSync('reply-observed',mode);if(mode==='accepted')rpc(x.id,{});else if(mode==='second-rejected'){if(x.id==='command/second-answer/0')say({id:x.id,error:{code:-32600,message:'second refused'}});else rpc(x.id,{})}else if(mode==='accepted-end'||mode==='end-accepted'){const a={id:x.id,result:{}};const b={method:'turn/completed',params:{threadId:'thread',turn:{id:'working',status:'completed'}}};const frames=mode==='accepted-end'?[a,b]:[b,a];process.stdout.write(frames.map(JSON.stringify).join('\\n')+'\\n')}else if(mode==='refused')say({id:x.id,error:{code:-32600,message:'fixture refusal'}});else if(mode==='turn-end'){say({method:'turn/completed',params:{threadId:'thread',turn:{id:'working',status:'completed'}}});}},10);return}
if(x.method==='turn/interrupt'){rpc(x.id,{});say({method:'turn/completed',params:{threadId:'thread',turn:{id:'working',status:'interrupted'}}});return}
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
        expect(
          (await manager.getSession(session)).pendingQuestionId
        ).not.toBeNull()
      )
      await writeFile(join(root, 'start-working'), '')
      await vi.waitFor(async () =>
        expect((await manager.getSession(session)).activeTurnId).toBe('working')
      )
      const sending = manager.send({
        queue: false,
        ...session,
        commandId: 'answer',
        prompt: 'Yes',
        metadata: { by: 'test' }
      })
      void sending.catch(() => undefined)
      await vi.waitFor(() => stat(join(root, 'writes')))
      let done = false
      let early: unknown
      void sending
        .then(
          value => {
            early = value
          },
          error => {
            early = error
          }
        )
        .finally(() => {
          done = true
        })
        .catch(() => undefined)
      await new Promise(resolve => setTimeout(resolve, 50))
      expect(done, `early result: ${String(early)}`).toBe(false)
      if (outcome === 'detach') {
        await manager.detach()
        await expect(sending).rejects.toMatchObject({
          kind: 'hyper-unavailable'
        })
        manager = await createSessionManagerForKeeper(options)
        if (outcome === 'detach')
          await expect(
            manager.send({
              queue: false,
              ...session,
              commandId: 'answer',
              prompt: 'Yes',
              metadata: { by: 'test' }
            })
          ).rejects.toThrow(/unknown/i)
      } else if (outcome === 'stop') {
        await expect(
          manager.stop({ ...session, commandId: 'stop' })
        ).resolves.toBe('stopped')
        await expect(sending).rejects.toThrow(/unknown/i)
      } else {
        let secondAnswer: Promise<unknown> | undefined
        if (outcome === 'retry-before-accepted')
          await expect(
            manager.send({
              queue: false,
              ...session,
              commandId: 'answer',
              prompt: 'Yes',
              metadata: { by: 'test' }
            })
          ).rejects.toThrow(/unknown/i)

        if (
          outcome === 'concurrent-answer' ||
          outcome === 'concurrent-refusal'
        ) {
          const second = manager.send({
            queue: false,
            ...session,
            commandId: 'second-answer',
            prompt: 'No'
          })
          secondAnswer = second
          void second.catch(() => undefined)
          await vi.waitFor(async () =>
            expect(
              (await readFile(join(root, 'writes'), 'utf8')).trim().split('\n')
            ).toHaveLength(2)
          )
        }
        await writeFile(
          join(root, 'reply-staged'),
          outcome === 'concurrent-refusal'
            ? 'second-rejected'
            : outcome === 'concurrent-answer' ||
                outcome === 'retry-before-accepted'
              ? 'accepted'
              : outcome === 'accepted-slow-ledger'
                ? 'accepted-end'
                : outcome
        )
        await rename(join(root, 'reply-staged'), join(root, 'reply'))
        await vi.waitFor(() => stat(join(root, 'reply-observed')))
        if (outcome === 'accepted-slow-ledger') {
          await dispositionReached.promise
          await new Promise(resolve => setTimeout(resolve, 80))
          expect(done).toBe(false)
          releaseDisposition.resolve()
        }
        if (
          outcome === 'accepted' ||
          outcome === 'retry-before-accepted' ||
          outcome === 'end-accepted' ||
          outcome === 'accepted-slow-ledger' ||
          outcome === 'concurrent-answer' ||
          outcome === 'concurrent-refusal'
        )
          await expect(sending).resolves.toBe('answered')
        else if (outcome === 'refused')
          await expect(sending).rejects.toThrow('fixture refusal')
        else await expect(sending).rejects.toThrow(/unknown/i)

        if (secondAnswer !== undefined) {
          if (outcome === 'concurrent-refusal')
            await expect(secondAnswer).rejects.toThrow('second refused')
          else await expect(secondAnswer).resolves.toBe('answered')
        }
        if (outcome === 'refused' || outcome === 'turn-end') {
          expect(
            (await manager.getSession(session)).pendingQuestionId
          ).not.toBeNull()
          await expect(
            manager.send({
              queue: false,
              ...session,
              commandId: 'answer',
              prompt: 'Yes',
              metadata: { by: 'test' }
            })
          ).rejects.toThrow(
            outcome === 'refused' ? 'fixture refusal' : /unknown/i
          )
        }
        if (
          [
            'accepted',
            'retry-before-accepted',
            'accepted-end',
            'end-accepted',
            'accepted-slow-ledger',
            'concurrent-answer',
            'concurrent-refusal'
          ].includes(outcome)
        ) {
          await expect(
            manager.send({
              queue: false,
              ...session,
              commandId: 'answer',
              prompt: 'Yes',
              metadata: { by: 'test' }
            })
          ).resolves.toBe('answered')
          expect(
            (await manager.getSession(session)).pendingQuestionId
          ).toBeNull()
        }
        {
          const answered: string[] = []
          const metadata: unknown[] = []
          await manager.read(session, entry => {
            if (entry.type !== 'question.answered') return
            answered.push(entry.text)
            if (entry.text === 'Yes') metadata.push(entry.metadata)
          })
          // The answer carries the metadata of the send that made it.
          for (const given of metadata) expect(given).toEqual({ by: 'test' })
          if (outcome === 'concurrent-answer') {
            expect(answered).toHaveLength(1)
            expect(['Yes', 'No']).toContain(answered[0])
          } else {
            expect(answered).toEqual(
              ['refused', 'turn-end'].includes(outcome) ? [] : ['Yes']
            )
          }
        }
      }
      expect(
        (await readFile(join(root, 'writes'), 'utf8')).trim().split('\n')
      ).toHaveLength(
        outcome === 'concurrent-answer' || outcome === 'concurrent-refusal'
          ? 2
          : 1
      )
    } finally {
      releaseDisposition.resolve()
      recordSpy.mockRestore()
      await writeFile(join(root, 'reply'), 'exit').catch(() => undefined)
      await manager.close().catch(() => undefined)
      await rm(root, { recursive: true, force: true })
    }
  },
  15000
)
