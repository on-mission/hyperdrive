// Copy to an old checkout as write-old-stuck.test.ts to create takeover fixtures.
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, inject, test, vi } from 'vitest'
import { z } from 'zod'
import { CommandInbox } from '../../../host/commands.js'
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
const say=x=>process.stdout.write(JSON.stringify(x)+'\\n');const rpc=(id,result)=>say({id,result});
fs.writeFileSync('agent-pid',String(process.pid));
const echo=(id,text)=>{for(const method of ['item/started','item/completed'])say({method,params:{threadId:'thread',turnId:'T',item:{id,type:'userMessage',content:[{type:'text',text}]}}})};
rl.on('line',line=>{const x=JSON.parse(line);fs.appendFileSync('wire',JSON.stringify(x)+'\\n');
if(x.method==='initialize')return rpc(x.id,{});
if(x.method==='config/read')return rpc(x.id,{config:{}});
if(x.method==='experimentalFeature/list')return rpc(x.id,{data:[],nextCursor:null});
if(x.method==='account/rateLimits/read')return rpc(x.id,{rateLimits:null});
if(x.method==='thread/start'||x.method==='thread/resume')return rpc(x.id,{thread:{id:'thread'}});
if(x.method==='turn/start'&&x.id==='command/first/0'){rpc(x.id,{turn:{id:'first'}});say({method:'turn/started',params:{threadId:'thread',turn:{id:'first'}}});say({method:'item/completed',params:{threadId:'thread',turnId:'first',item:{type:'agentMessage',id:'q',text:'Continue?',delivery:'async',questions:[{title:'Continue?',options:[]}]}}});say({method:'turn/completed',params:{threadId:'thread',turn:{id:'first',status:'completed'}}});return}
if(x.method==='turn/start'&&x.id==='command/answer/0'){fs.appendFileSync('answer-count','A\\n');rpc(x.id,{turn:{id:'T'}});const t=setInterval(()=>{if(!fs.existsSync('start-turn'))return;clearInterval(t);say({method:'turn/started',params:{threadId:'thread',turn:{id:'T'}}});fs.writeFileSync('turn-started','');echo('answer-item','Yes')},5);return}
if((x.method==='turn/start'||x.method==='turn/steer')&&x.id==='command/follow/0'){fs.appendFileSync('follow-count','B\\n');rpc(x.id,x.method==='turn/start'?{turn:{id:'T'}}:{});echo('follow-item','queued message');say({id:16,method:'item/tool/call',params:{threadId:'thread',turnId:'T',callId:'tool-call',tool:'ping',arguments:{}}});fs.writeFileSync('tool-requested','');const t=setInterval(()=>{if(!fs.existsSync('finish-turn'))return;clearInterval(t);say({method:'turn/completed',params:{threadId:'thread',turn:{id:'T',status:'completed'}}});fs.writeFileSync('turn-ended','')},5);return}
if(x.method==='turn/interrupt'){rpc(x.id,{});fs.writeFileSync('finish-turn','');return}
if(x.id===16&&x.result)fs.writeFileSync('tool-replied',JSON.stringify(x.result));
if(x.method==='turn/start'||x.method==='turn/steer'){fs.appendFileSync('later-writes',x.id+'\\n');const id='later';rpc(x.id,x.method==='turn/start'?{turn:{id}}:{});if(x.method==='turn/steer')return;if(x.method==='turn/start')say({method:'turn/started',params:{threadId:'thread',turn:{id}}});say({method:'turn/completed',params:{threadId:'thread',turn:{id,status:'completed'}}});return}
});`

test.skipIf(keeperBinary === null)(
  'write an old stuck session',
  async () => {
    const root = await mkdtemp(join(testTempRoot(), 'hyper-answer-race-'))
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
    const original = CommandInbox.prototype.send
    let manager: Awaited<ReturnType<typeof createSessionManagerForKeeper>>
    const spy = vi
      .spyOn(CommandInbox.prototype, 'send')
      .mockImplementation(async function (
        this: CommandInbox,
        ...args: Parameters<CommandInbox['send']>
      ) {
        if (args[0] === 'follow' && args[1].type === 'prompt') {
          await writeFile(join(root, 'start-turn'), '')
          await vi.waitFor(
            async () =>
              expect(
                (await manager.getSession({ sessionId: 'session' }))
                  .activeTurnId
              ).toBe('T'),
            { timeout: 5000 }
          )
        }
        return original.apply(this, args)
      })
    const options = {
      nodeBinary: process.execPath,
      dataDirectory: join(root, 'data'),
      socketRoot: testSocketRoot(root),
      keeperBinary: keeperBinary!,
      providers: [provider],
      hostTools: {
        name: 'app',
        helpers: 'allow' as const,
        tools: [{ name: 'ping', description: 'Ping', input: z.object({}) }],
        call: async () => ({ text: 'pong' })
      }
    }
    manager = await createSessionManagerForKeeper(options)
    const session = { sessionId: 'session' }
    try {
      await manager.startSession({
        ...session,
        provider: 'codex',
        model: 'fixture',
        folder: root,
        hostTools: ['ping'],
        prompt: 'first',
        commandId: 'first'
      })
      await vi.waitFor(
        async () =>
          expect(
            (await manager.getSession(session)).pendingQuestionId
          ).not.toBeNull(),
        { timeout: 5000 }
      )
      await expect(
        manager.send({
          ...session,
          commandId: 'follow',
          prompt: 'queued message',
          queue: true
        })
      ).resolves.toBe('queued')
      await expect(
        manager.send({
          queue: false,
          ...session,
          commandId: 'answer',
          prompt: 'Yes'
        })
      ).resolves.toBe('answered')
      await writeFile(join(root, 'start-turn'), '')
      await vi.waitFor(() => stat(join(root, 'tool-requested')), {
        timeout: 5000
      })
      if (process.env['MID_MODE']) {
        await manager.send({
          ...session,
          commandId: 'waiting',
          prompt: 'waiting agent',
          queue: true
        })
        await new Promise(resolve => setTimeout(resolve, 300))
        await writeFile(process.env['MID_POINTER']!, root)
        if (process.env['MID_MODE'] === 'kill')
          process.kill(process.pid, 'SIGKILL')
        await manager.detach()
        if (process.env['FINISH_FIRST'] === 'yes') {
          await writeFile(join(root, 'finish-turn'), '')
          await vi.waitFor(() => stat(join(root, 'turn-ended')), {
            timeout: 5000
          })
        }
      } else {
        await writeFile(join(root, 'finish-turn'), '')
        await vi.waitFor(() => stat(join(root, 'turn-ended')), {
          timeout: 5000
        })
        await vi.waitFor(
          async () =>
            expect((await manager.getSession(session)).activeTurnId).toBeNull(),
          { timeout: 5000 }
        )
        await manager.detach()
      }
      console.log('OLD-STUCK-ROOT', root)
    } finally {
      spy.mockRestore()
      // Leave the fixture Keeper for the new manager to take over.
    }
  },
  30000
)
