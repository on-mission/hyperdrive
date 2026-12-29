import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, inject, test, vi } from 'vitest'
import { createTestSessionManager } from '../../../test/session-manager.js'
import {
  testAgentEnvironment,
  testSocketRoot,
  testTempRoot
} from '../../../test/temp-root.js'
import { claude } from '../../claude/index.js'
import { codex } from '../index.js'

const keeper = inject('hyperKeeperBinary')
// The stand-ins never run a vendor program, not even to read models.
const emptyCatalogue = (provider: string) => async () => ({
  provider,
  plan: null,
  fetchedAt: 1,
  models: []
})

test.skipIf(keeper === null).each(['running', 'gone'] as const)(
  'switch launches with the latest saved target options when %s',
  async status => {
    if (keeper === null) return
    const root = await mkdtemp(join(testTempRoot(), 'hyper-switch-options-'))
    const frames = join(root, 'claude-options')
    const first = codex({ clientName: 'Hyper' })
    first.agent.launchSpec = () => ({
      command: process.execPath,
      args: [
        '-e',
        `const r=require('node:readline').createInterface({input:process.stdin});const say=x=>process.stdout.write(JSON.stringify(x)+'\\n');r.on('line',line=>{const x=JSON.parse(line);if(x.method==='initialize')return say({id:x.id,result:{}});if(x.method==='config/read')return say({id:x.id,result:{config:{}}});if(x.method==='experimentalFeature/list')return say({id:x.id,result:{data:[],nextCursor:null}});if(x.method==='account/rateLimits/read')return say({id:x.id,result:{rateLimits:null}});if(x.method==='thread/start'||x.method==='thread/resume')return say({id:x.id,result:{thread:{id:'thread'}}});if(x.method==='turn/start'){const t='turn-'+x.id;say({id:x.id,result:{turn:{id:t}}});say({method:'turn/started',params:{threadId:'thread',turn:{id:t}}});say({method:'turn/completed',params:{threadId:'thread',turn:{id:t,status:'completed'}}})}})`
      ],
      cwd: root,
      env: testAgentEnvironment(),
      channels: [{ type: 'stdio', id: 'stdio' }]
    })
    const second = claude({ clientName: 'Hyper' })
    second.agent.launchSpec = () => ({
      command: process.execPath,
      args: [
        '-e',
        `const fs=require('node:fs');const r=require('node:readline').createInterface({input:process.stdin});const say=x=>process.stdout.write(JSON.stringify(x)+'\\n');r.on('line',line=>{const x=JSON.parse(line);if(x.kind==='start'){fs.writeFileSync(${JSON.stringify(frames)},JSON.stringify(x.options));say({kind:'started'});say({kind:'message',message:{type:'system',subtype:'init',session_id:'vendor'}})}if(x.kind==='input'){say({kind:'message',message:{type:'command_lifecycle',command_uuid:x.message.uuid,state:'started'}});say({kind:'message',message:{type:'result',subtype:'success',is_error:false,user_message_uuids:[x.message.uuid],result:'ok'}})}})`
      ],
      cwd: root,
      env: testAgentEnvironment(),
      channels: [{ type: 'stdio', id: 'stdio' }]
    })
    const manager = await createTestSessionManager({
      dataDirectory: join(root, 'data'),
      socketRoot: testSocketRoot(root),
      keeperBinary: keeper,
      providers: [
        {
          ...first,
          models: { ...first.models, catalogue: emptyCatalogue('codex') }
        },
        {
          ...second,
          models: { ...second.models, catalogue: emptyCatalogue('claude') }
        }
      ]
    })
    try {
      const { sessionId } = await manager.startSession({
        provider: 'codex',
        model: 'gpt-6-luna',
        folder: root,
        prompt: 'hi',
        harnessOptions: {
          codex: { review_model: 'A' },
          claude: { maxTurns: 3 }
        }
      })
      await vi.waitFor(async () =>
        expect(
          (await manager.getSession({ sessionId })).lastTurn
        ).not.toBeNull()
      )
      await manager.changeSelection({
        sessionId,
        model: 'gpt-6-luna',
        harnessOptions: {
          codex: { review_model: 'A' },
          claude: { maxTurns: 5 }
        }
      })
      await manager.changeSelection({ sessionId, model: 'gpt-6-sol' })
      expect((await manager.getSession({ sessionId })).harnessOptions).toEqual({
        codex: { review_model: 'A' },
        claude: { maxTurns: 5 }
      })
      if (status === 'gone') {
        await manager.stopEverything()
        await manager.changeSelection({
          sessionId,
          model: 'gpt-6-luna',
          harnessOptions: {
            codex: { review_model: 'A2' },
            claude: { maxTurns: 5 }
          }
        })
      }
      const target = {
        sessionId,
        provider: 'claude',
        model: 'claude-haiku-5-5'
      }
      const { throughEventId } = await manager.planSwitch(target)
      await manager.switchSession({
        ...target,
        throughEventId,
        handoff: 'history'
      })
      if (status === 'gone')
        await manager.send({ queue: false, sessionId, prompt: 'continue' })
      await vi.waitFor(async () =>
        expect(JSON.parse(await readFile(frames, 'utf8'))).toMatchObject({
          maxTurns: 5
        })
      )
      expect(
        (await manager.getSession({ sessionId })).harnessOptions?.['claude']
      ).toEqual({ maxTurns: 5 })
    } finally {
      await manager.close()
      await rm(root, { recursive: true, force: true })
    }
  },
  15000
)
