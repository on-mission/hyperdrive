import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, inject, test, vi } from 'vitest'
import { CommandInbox } from '../../../host/commands.js'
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
const fs=require('node:fs');const rl=require('node:readline').createInterface({input:process.stdin});
const say=x=>process.stdout.write(JSON.stringify(x)+'\\n');const reply=(id,result)=>say({id,result});
rl.on('line',line=>{const x=JSON.parse(line);fs.appendFileSync('wire',line+'\\n');
if(x.method==='initialize')return reply(x.id,{});
if(x.method==='account/rateLimits/read')return reply(x.id,{rateLimits:null});
if(x.method==='thread/start'||x.method==='thread/resume')return reply(x.id,{thread:{id:'thread'}});
if(x.method==='turn/start'&&x.id==='command/first/0'){reply(x.id,{turn:{id:'first'}});say({method:'turn/started',params:{threadId:'thread',turn:{id:'first'}}});say({method:'item/completed',params:{threadId:'thread',turnId:'first',item:{type:'agentMessage',id:'question',text:'Continue?',phase:'final_answer',delivery:'async',questions:[{title:'Continue?',options:[]}]}}});say({method:'turn/completed',params:{threadId:'thread',turn:{id:'first',status:'completed'}}});return}
if(x.method==='turn/start'&&x.id==='command/answer/0'){fs.appendFileSync('answer-writes','answer\\n');const gate=setInterval(()=>{if(!fs.existsSync('confirm'))return;clearInterval(gate);reply(x.id,{turn:{id:'answer-turn'}});say({method:'turn/started',params:{threadId:'thread',turn:{id:'answer-turn'}}});say({method:'turn/completed',params:{threadId:'thread',turn:{id:'answer-turn',status:'completed'}}})},5);return}
if(x.method==='turn/start'){const id='turn-'+x.id;reply(x.id,{turn:{id}});say({method:'turn/started',params:{threadId:'thread',turn:{id}}});say({method:'turn/completed',params:{threadId:'thread',turn:{id,status:'completed'}}});return}
});`

const settled = <T>(promise: Promise<T>) =>
  promise.then(
    value => ({ status: 'resolved' as const, value }),
    error => ({
      status: 'rejected' as const,
      kind: error?.kind,
      message: String(error?.message ?? error)
    })
  )
const count = async (root: string) =>
  (await readFile(join(root, 'wire'), 'utf8'))
    .split('\n')
    .filter(line => line.includes('"id":"command/answer/0"')).length

const optionsFor = (root: string) => {
  if (binary === null) throw new Error('Keeper unavailable')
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
  return {
    nodeBinary: process.execPath,
    dataDirectory: join(root, 'data'),
    socketRoot: testSocketRoot(root),
    keeperBinary: binary,
    providers: [provider]
  }
}

test.skipIf(binary === null).each(['intent', 'written'] as const)(
  'async answer at detach: %s',
  async stage => {
    if (binary === null) throw new Error('Keeper unavailable')
    const root = await mkdtemp(join(testTempRoot(), 'hyper-answer-detach-'))
    const options = optionsFor(root)
    let manager = await createSessionManagerForKeeper(options)
    const session = { sessionId: 'session' }
    const reached = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const originalSend = CommandInbox.prototype.send
    const sendSpy = vi
      .spyOn(CommandInbox.prototype, 'send')
      .mockImplementation(async function (this: CommandInbox, id, ...rest) {
        if (stage === 'intent' && id === 'answer') {
          reached.resolve()
          await release.promise
        }
        return originalSend.call(this, id, ...rest)
      })
    try {
      await manager.startSession({
        ...session,
        provider: 'codex',
        model: 'fixture',
        folder: root,
        prompt: 'first',
        commandId: 'first'
      })
      await vi.waitFor(
        async () => {
          const view = await manager.getSession(session)
          expect(view.pendingQuestionId).not.toBeNull()
          expect(view.activeTurnId).toBeNull()
        },
        { timeout: 10000 }
      )
      const message = {
        ...session,
        commandId: 'answer',
        prompt: 'YES',
        queue: false
      }
      const first = settled(manager.send(message))
      let firstSettled = false
      void first.then(() => {
        firstSettled = true
      })
      if (stage === 'intent') await reached.promise
      else
        await vi.waitFor(() => stat(join(root, 'answer-writes')), {
          timeout: 10000
        })
      expect(firstSettled).toBe(false)

      if (stage === 'intent') expect(await count(root)).toBe(0)
      if (process.env['HYPER_CRASH_STAGE'] === stage) {
        await writeFile(process.env['HYPER_CRASH_POINTER']!, root)
        process.kill(process.pid, 'SIGKILL')
      }
      const detaching = manager.detach()
      release.resolve()
      await detaching
      const firstResult = await first
      sendSpy.mockRestore()
      manager = await createSessionManagerForKeeper(options)
      const question = (await manager.getSession(session)).pendingQuestionId
      const before = await count(root)
      if (stage !== 'written') await writeFile(join(root, 'confirm'), '')
      const retry = await settled(manager.send(message))
      const after = await count(root)
      console.log(
        'RESULT',
        JSON.stringify({ stage, question, firstResult, before, retry, after })
      )
      expect(after).toBe(1)
      expect(question).not.toBeNull()
      if (stage === 'written') {
        expect(firstResult).toMatchObject({
          status: 'rejected',
          kind: 'hyper-unavailable'
        })
        expect(retry).toMatchObject({
          status: 'rejected',
          message: expect.stringMatching(/unknown/i)
        })
        {
          const released = await manager.releaseQueue({
            ...session,
            commandId: 'release'
          })
          // The send above already released the hold.
          expect(released).toBe('idle')
          expect(await count(root)).toBe(1)
          const stillOpen = (await manager.getSession(session))
            .pendingQuestionId
          expect(stillOpen).not.toBeNull()
          expect(await settled(manager.send(message))).toMatchObject({
            status: 'rejected',
            message: expect.stringMatching(/unknown/i)
          })
          console.log(
            'RELEASE',
            JSON.stringify({
              released,
              question: stillOpen,
              answerCount: await count(root)
            })
          )
        }
        await writeFile(join(root, 'confirm'), '')
        await vi.waitFor(
          async () =>
            expect(
              (await manager.getSession(session)).pendingQuestionId
            ).toBeNull(),
          { timeout: 10000 }
        )
        await vi.waitFor(
          async () => {
            expect(await settled(manager.send(message))).toEqual({
              status: 'resolved',
              value: 'answered'
            })
          },
          { timeout: 5000 }
        )
        const later = await settled(manager.send(message))
        console.log(
          'LATE',
          JSON.stringify({ stage, later, answerCount: await count(root) })
        )
        expect(later).toEqual({ status: 'resolved', value: 'answered' })
        expect(await count(root)).toBe(1)
      } else {
        expect(firstResult).toMatchObject({
          status: 'rejected',
          message: 'Session is closed.'
        })
        expect(before).toBe(0)
        expect(retry).toEqual({ status: 'resolved', value: 'answered' })
        expect((await manager.getSession(session)).pendingQuestionId).toBeNull()
      }
    } finally {
      release.resolve()
      sendSpy.mockRestore()
      await manager.close().catch(() => undefined)
      await rm(root, { recursive: true, force: true })
    }
  },
  20000
)

test.skipIf(process.env['HYPER_RECOVER_ROOT'] === undefined || binary === null)(
  'recover after host death',
  async () => {
    const root = process.env['HYPER_RECOVER_ROOT']!
    const stage = process.env['HYPER_RECOVER_STAGE']!
    const manager = await createSessionManagerForKeeper(optionsFor(root))
    const session = { sessionId: 'session' }
    try {
      const question = (await manager.getSession(session)).pendingQuestionId
      const before = await count(root)
      if (stage !== 'written') await writeFile(join(root, 'confirm'), '')
      const retry = await settled(
        manager.send({
          queue: false,
          ...session,
          commandId: 'answer',
          prompt: 'YES'
        })
      )
      const after = await count(root)
      console.log(
        'CRASH-RESULT',
        JSON.stringify({ stage, question, before, retry, after })
      )
      expect(after).toBe(1)
      if (stage === 'written') {
        expect(question).not.toBeNull()
        expect(retry).toMatchObject({
          status: 'rejected',
          message: expect.stringMatching(/unknown/i)
        })
        await writeFile(join(root, 'confirm'), '')
        await vi.waitFor(
          async () =>
            expect(
              (await manager.getSession(session)).pendingQuestionId
            ).toBeNull(),
          { timeout: 10000 }
        )
        await vi.waitFor(
          async () =>
            expect(
              await settled(
                manager.send({
                  queue: false,
                  ...session,
                  commandId: 'answer',
                  prompt: 'YES'
                })
              )
            ).toEqual({ status: 'resolved', value: 'answered' }),
          { timeout: 5000 }
        )
      } else expect(retry).toEqual({ status: 'resolved', value: 'answered' })
    } finally {
      await manager.close().catch(() => undefined)
      await rm(root, { recursive: true, force: true })
    }
  },
  20000
)
