import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, inject, test, vi } from 'vitest'
import { z } from 'zod'
import type { SharedEntry } from '../../../events/schema.js'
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
const agent = `
const {createInterface}=require('node:readline');const {connect}=require('node:net');const {existsSync}=require('node:fs');
process.on('uncaughtException',e=>{require('node:fs').writeFileSync('agent-error',String(e.stack));process.exit(2)});const say=x=>process.stdout.write(JSON.stringify(x)+'\\n');let path;
createInterface({input:process.stdin}).on('line',line=>{const m=JSON.parse(line);
 if(m.method==='initialize')say({id:m.id,result:{}});
 if(m.method==='config/read')say({id:m.id,result:{config:{}}});
 if(m.method==='experimentalFeature/list')say({id:m.id,result:{data:[],nextCursor:null}});
 if(m.method==='account/rateLimits/read')say({id:m.id,result:{rateLimits:null}});
 if(m.method==='thread/start'){path=m.params.config['mcp_servers.test_app'].args.at(-1);say({id:m.id,result:{thread:{id:'root'}}})}
 if(m.method==='turn/start'){say({id:m.id,result:{turn:{id:'turn'}}});say({method:'turn/started',params:{threadId:'root',turn:{id:'turn'}}});const s=connect(path,()=>s.write(JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'wait',arguments:{},_meta:{threadId:'root',itemId:'item','x-codex-turn-metadata':{turn_id:'turn'}}}})+'\\n'));const timer=setInterval(()=>{if(existsSync('exit-now')){clearInterval(timer);process.exit(2)}},10)}
});`
test.skipIf(keeperBinary === null)(
  'an open Codex socket tool ends once when its agent exits',
  async () => {
    const root = await mkdtemp(join(testTempRoot(), 'hyper-exit-tool-'))
    const base = codex({ clientName: 'exit-tool-test' })
    const provider = {
      ...base,
      agent: {
        ...base.agent,
        launchSpec: (input: Parameters<typeof base.agent.launchSpec>[0]) =>
          ToolSocket.launch(
            {
              command: process.execPath,
              args: ['-e', agent],
              cwd: root,
              env: testAgentEnvironment(),
              channels: [{ type: 'stdio', id: 'stdio' }]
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
    const called = Promise.withResolvers<void>()
    const manager = await createSessionManagerForKeeper({
      nodeBinary: process.execPath,
      dataDirectory: join(root, 'data'),
      socketRoot: testSocketRoot(root, 'sock'),
      keeperBinary: keeperBinary!,
      providers: [provider],
      hostTools: {
        name: 'test_app',
        helpers: 'allow',
        tools: [{ name: 'wait', description: 'Wait', input: z.object({}) }],
        call: async ({ signal }) => {
          called.resolve()
          await new Promise<void>(resolve =>
            signal.addEventListener('abort', () => resolve(), { once: true })
          )
          return { text: 'late' }
        }
      }
    })
    try {
      const session = await manager.startSession({
        provider: 'codex',
        model: 'gpt-6.1-terra',
        settings: { permission: 'supervised' },
        folder: root,
        hostTools: ['wait'],
        prompt: 'call tool',
        commandId: 'first'
      })
      await called.promise
      await writeFile(join(root, 'exit-now'), '')
      const rows = async () => {
        const out: SharedEntry[] = []
        await manager.read(session, e => {
          out.push(e)
        })
        return out
      }
      await vi.waitFor(
        async () =>
          expect((await rows()).some(x => x.type === 'turn.completed')).toBe(
            true
          ),
        { timeout: 15000 }
      )
      const events = await rows()
      const started = events.filter(
        (x): x is Extract<SharedEntry, { type: 'tool.started' }> =>
          x.type === 'tool.started' && x.name === 'wait'
      )
      const ended = events.filter(
        x =>
          x.type === 'tool.completed' && x.toolCallId === started[0]?.toolCallId
      )
      expect(started).toHaveLength(1)
      expect(ended).toHaveLength(1)
      expect(ended[0]).toMatchObject({ status: 'stopped' })
      expect(events.indexOf(ended[0]!)).toBeLessThan(
        events.findIndex(x => x.type === 'turn.completed')
      )
    } finally {
      await writeFile(join(root, 'exit-now'), '').catch(() => {})
      await manager.close().catch(() => {})
      await rm(root, { recursive: true, force: true })
    }
  },
  30000
)
