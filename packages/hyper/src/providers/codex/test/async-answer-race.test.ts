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
import { ToolSocket } from '../../tool-socket.js'
import { codex } from '../index.js'

const keeperBinary = inject('hyperKeeperBinary')
const script = `
const fs=require('node:fs');const net=require('node:net');let socketPath;const rl=require('node:readline').createInterface({input:process.stdin});
const say=x=>process.stdout.write(JSON.stringify(x)+'\\n');const rpc=(id,result)=>say({id,result});
fs.writeFileSync('agent-pid',String(process.pid));
const echo=(id,text)=>{for(const method of ['item/started','item/completed'])say({method,params:{threadId:'thread',turnId:'T',item:{id,type:'userMessage',content:[{type:'text',text}]}}})};
rl.on('line',line=>{const x=JSON.parse(line);fs.appendFileSync('wire',JSON.stringify(x)+'\\n');
if(x.method==='initialize')return rpc(x.id,{});
if(x.method==='config/read')return rpc(x.id,{config:{}});
if(x.method==='experimentalFeature/list')return rpc(x.id,{data:[],nextCursor:null});
if(x.method==='account/rateLimits/read')return rpc(x.id,{rateLimits:null});
if(x.method==='thread/start'||x.method==='thread/resume'){socketPath=x.params.config?.['mcp_servers.app']?.args?.at(-1);return rpc(x.id,{thread:{id:'thread'}})}
if(x.method==='turn/start'&&x.id==='command/first/0'){rpc(x.id,{turn:{id:'first'}});say({method:'turn/started',params:{threadId:'thread',turn:{id:'first'}}});say({method:'item/completed',params:{threadId:'thread',turnId:'first',item:{type:'agentMessage',id:'q',text:'Continue?',delivery:'async',questions:[{title:'Continue?',options:[]}]}}});say({method:'turn/completed',params:{threadId:'thread',turn:{id:'first',status:'completed'}}});return}
if(x.method==='turn/start'&&x.id==='command/answer/0'){fs.appendFileSync('answer-count','A\\n');rpc(x.id,{turn:{id:'T'}});const t=setInterval(()=>{if(!fs.existsSync('start-turn'))return;clearInterval(t);say({method:'turn/started',params:{threadId:'thread',turn:{id:'T'}}});fs.writeFileSync('turn-started','');echo('answer-item','Yes')},5);return}
if((x.method==='turn/start'||x.method==='turn/steer')&&JSON.stringify(x.params).includes('queued message')){fs.appendFileSync('follow-count','B\\n');rpc(x.id,x.method==='turn/start'?{turn:{id:'T'}}:{});echo('follow-item','queued message');if(process.argv[1]==='relay'){const socket=net.connect(socketPath,()=>socket.write(JSON.stringify({jsonrpc:'2.0',id:16,method:'tools/call',params:{name:'ping',arguments:{},_meta:{threadId:'thread',itemId:'item',callId:'tool-call','x-codex-turn-metadata':{turn_id:'T'}}}})+'\\n'));socket.on('data',data=>fs.writeFileSync('tool-replied',data));}else say({id:16,method:'item/tool/call',params:{threadId:'thread',turnId:'T',callId:'tool-call',tool:'ping',arguments:{}}});fs.writeFileSync('tool-requested','');const t=setInterval(()=>{if(!fs.existsSync('finish-turn'))return;clearInterval(t);say({method:'turn/completed',params:{threadId:'thread',turn:{id:'T',status:'completed'}}});fs.writeFileSync('turn-ended','')},5);return}
if(x.id===16&&x.result)fs.writeFileSync('tool-replied',JSON.stringify(x.result));
if(x.method==='turn/start'||x.method==='turn/steer'){fs.appendFileSync('later-writes',x.id+'\\n');const id='later';rpc(x.id,x.method==='turn/start'?{turn:{id}}:{});if(x.method==='turn/start')say({method:'turn/started',params:{threadId:'thread',turn:{id}}});say({method:'turn/completed',params:{threadId:'thread',turn:{id,status:'completed'}}});return}
});`

test.skipIf(keeperBinary === null).each([
  ['stdio', true],
  ['relay', true],
  ['heal', true]
] as const)(
  'async answer and queued message do not block a %s tool (forced race: %s)',
  async (mode, _forcedRace) => {
    const root = await mkdtemp(join(testTempRoot(), 'hyper-answer-race-'))
    const base = codex({ clientName: 'fixture', dataDirectory: root })
    let oldMode = mode === 'heal'
    let canRecover = false
    const provider = {
      ...base,
      agent: {
        ...base.agent,
        recoveredPromptStarts: (
          state: Parameters<
            NonNullable<typeof base.agent.recoveredPromptStarts>
          >[0]
        ) =>
          oldMode && !canRecover
            ? []
            : (base.agent.recoveredPromptStarts?.(state) ?? []),
        fold: {
          ...base.agent.fold,
          apply(
            state: Parameters<typeof base.agent.fold.apply>[0],
            entry: Parameters<typeof base.agent.fold.apply>[1],
            context: Parameters<typeof base.agent.fold.apply>[2]
          ) {
            const result = base.agent.fold.apply(state, entry, context)
            if (
              oldMode &&
              entry.kind === 'bytes' &&
              entry.dir === 'in' &&
              Buffer.from(entry.bytes)
                .toString()
                .includes('"method":"turn/completed"') &&
              result.state.previousTurn === 'T'
            )
              canRecover = true
            if (
              (mode !== 'heal' || oldMode) &&
              entry.kind === 'bytes' &&
              entry.dir === 'in' &&
              Buffer.from(entry.bytes)
                .toString()
                .includes('"id":"command/answer/0"')
            ) {
              result.state.turn = null
              return {
                ...result,
                out: result.out.filter(
                  output =>
                    !(
                      output.type === 'turn-started' &&
                      output.commandId === 'answer'
                    )
                )
              }
            }
            if (
              oldMode &&
              entry.kind === 'bytes' &&
              entry.dir === 'in' &&
              Buffer.from(entry.bytes)
                .toString()
                .includes('"id":"command/follow/0"')
            ) {
              result.state.promptTurns['T'] = 'follow'
              return {
                ...result,
                out: result.out.filter(
                  output =>
                    !(
                      output.type === 'turn-started' &&
                      output.commandId === 'follow'
                    )
                )
              }
            }
            return result
          }
        },
        launchSpec: (input: Parameters<typeof base.agent.launchSpec>[0]) =>
          ToolSocket.launch(
            {
              command: process.execPath,
              args: ['-e', script, mode],
              cwd: root,
              env: testAgentEnvironment(),
              channels: [{ id: 'stdio' as const, type: 'stdio' as const }]
            },
            input
          )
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
      if (!oldMode)
        await vi.waitFor(() => stat(join(root, 'tool-replied')), {
          timeout: 5000
        })
      await expect(
        manager.send({
          ...session,
          commandId: 'waiting',
          prompt: 'another queued agent message',
          queue: true
        })
      ).resolves.toBe('queued')
      await writeFile(join(root, 'finish-turn'), '')
      await vi.waitFor(() => stat(join(root, 'turn-ended')), { timeout: 5000 })
      await vi.waitFor(
        async () =>
          expect((await manager.getSession(session)).activeTurnId).toBeNull(),
        { timeout: 5000 }
      )
      if (oldMode) {
        oldMode = false
        await manager.send({
          queue: false,
          ...session,
          commandId: 'act-now-before-detach',
          prompt: 'continue without reopening'
        })
      }
      await vi.waitFor(
        async () => {
          const lines = (await readFile(join(root, 'wire'), 'utf8')).split('\n')
          expect(
            lines.filter(line => line.includes('another queued agent message'))
          ).toHaveLength(1)
        },
        { timeout: 5000 }
      )
      await manager.detach()
      oldMode = false
      manager = await createSessionManagerForKeeper(options)
      await manager.send({
        queue: false,
        ...session,
        commandId: 'act-now',
        prompt: 'next act-now message'
      })
      expect(
        (await readFile(join(root, 'answer-count'), 'utf8')).trim().split('\n')
      ).toEqual(['A'])
      expect(
        (await readFile(join(root, 'follow-count'), 'utf8')).trim().split('\n')
      ).toEqual(['B'])
    } finally {
      spy.mockRestore()
      await manager.close().catch(() => undefined)
      await rm(root, { recursive: true, force: true })
    }
  },
  20000
)
