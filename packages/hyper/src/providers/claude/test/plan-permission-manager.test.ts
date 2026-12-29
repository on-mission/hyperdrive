import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, inject, test, vi } from 'vitest'
import type { PublicEntry } from '../../../events/schema.js'
import { createTestSessionManager } from '../../../test/session-manager.js'
import {
  testAgentEnvironment,
  testSocketRoot,
  testTempRoot
} from '../../../test/temp-root.js'
import { cursorCatalogue } from '../../cursor/catalogue.js'
import { cursor } from '../../cursor/index.js'
import { claude } from '../index.js'

const keeperBinary = inject('hyperKeeperBinary')
const script = String.raw`
const fs = require('node:fs');
const rl = require('node:readline').createInterface({input:process.stdin});
const say = x => process.stdout.write(JSON.stringify(x)+'\n');
rl.on('line', line => { const x=JSON.parse(line);
 if(x.kind==='start') { say({kind:'started'}); say({kind:'message',message:{type:'system',subtype:'init',session_id:'vendor',mcp_servers:[]}}); }
 if(x.kind==='input') { const id=x.message.uuid; say({kind:'message',message:{type:'command_lifecycle',command_uuid:id,state:'started'}}); say({kind:'message',message:{type:'result',subtype:'success',is_error:false,result:'done',user_message_uuids:[id]}}); }
 if(x.kind==='control') { if(x.method==='setPermissionMode') fs.appendFileSync('modes',String(x.value)+'\n'); say({kind:'control-result',id:x.id,result:x.method==='setPermissionMode'?{mode:x.value}:null}); }
});`

test.skipIf(keeperBinary === null)(
  'leaving plan keeps the stored full permission',
  async () => {
    const root = await mkdtemp(join(testTempRoot(), 'hyper-claude-plan-'))
    const provider = claude({ clientName: 'Hyper' })
    provider.agent.launchSpec = () => ({
      command: process.execPath,
      args: ['-e', script],
      cwd: root,
      env: testAgentEnvironment(),
      channels: [{ id: 'stdio', type: 'stdio' }]
    })
    const models = {
      ...provider.models,
      catalogue: async () => ({
        provider: 'claude',
        plan: null,
        fetchedAt: 1,
        models: []
      })
    }
    const manager = await createTestSessionManager({
      dataDirectory: join(root, 'data'),
      socketRoot: testSocketRoot(root, 's'),
      keeperBinary: keeperBinary!,
      providers: [{ ...provider, models }]
    })
    try {
      const session = await manager.startSession({
        provider: 'claude',
        model: 'model',
        folder: root,
        prompt: 'hello',
        settings: { permission: 'full', interaction: 'plan' }
      })
      await vi.waitFor(async () => {
        const entries: PublicEntry[] = []
        await manager.read(session, entry => {
          entries.push(entry)
        })
        expect(entries.some(entry => entry.type === 'turn.completed')).toBe(
          true
        )
      })
      await manager.changeSelection({
        ...session,
        model: 'model',
        settings: { interaction: 'plan' }
      })
      expect((await manager.getSession(session)).settings).toMatchObject({
        permission: 'full',
        interaction: 'plan'
      })
      await manager.changeSelection({
        ...session,
        model: 'model',
        settings: { interaction: 'default' }
      })
      expect(
        (await readFile(join(root, 'modes'), 'utf8')).trim().split('\n')
      ).toEqual(['plan', 'bypassPermissions'])
    } finally {
      await manager.close()
      await rm(root, { recursive: true, force: true })
    }
  }
)

test.skipIf(keeperBinary === null)(
  'switching Claude in plan mode to Cursor leaves unsupported interaction behind',
  async () => {
    const root = await mkdtemp(join(testTempRoot(), 'hyper-claude-cursor-'))
    const source = claude({ clientName: 'Hyper' })
    source.agent.launchSpec = () => ({
      command: process.execPath,
      args: ['-e', script],
      cwd: root,
      env: testAgentEnvironment(),
      channels: [{ id: 'stdio', type: 'stdio' }]
    })
    const target = cursor({ clientName: 'Hyper' })
    target.agent.launchSpec = () => ({
      command: process.execPath,
      args: [
        '-e',
        String.raw`const rl=require('node:readline').createInterface({input:process.stdin}); const say=x=>console.log(JSON.stringify(x)); rl.on('line',line=>{const x=JSON.parse(line); if(x.kind==='open')say({kind:'opened',agentId:'cursor-vendor'}); if(x.kind==='prompt')say({kind:'turn-finished',status:'finished',error:null}); if(x.kind==='end-work')say({kind:'work-ended'});});`
      ],
      cwd: root,
      env: testAgentEnvironment(),
      channels: [{ id: 'stdio', type: 'stdio' }]
    })
    const sourceModels = {
      ...source.models,
      catalogue: async () => ({
        provider: 'claude',
        plan: null,
        fetchedAt: 1,
        models: []
      })
    }
    const targetModels = {
      ...target.models,
      catalogue: async () =>
        cursorCatalogue([{ id: 'composer', displayName: 'Composer' }], {
          toolApproval: true
        })
    }
    const manager = await createTestSessionManager({
      dataDirectory: join(root, 'data'),
      socketRoot: testSocketRoot(root, 's'),
      keeperBinary: keeperBinary!,
      providers: [
        { ...source, models: sourceModels },
        { ...target, models: targetModels }
      ]
    })
    try {
      const session = await manager.startSession({
        provider: 'claude',
        model: 'model',
        folder: root,
        prompt: 'hello',
        settings: { permission: 'full', interaction: 'plan' }
      })
      await vi.waitFor(async () => {
        const entries: PublicEntry[] = []
        await manager.read(session, entry => {
          entries.push(entry)
        })
        expect(entries.some(entry => entry.type === 'turn.completed')).toBe(
          true
        )
      })
      const targetRequest = {
        ...session,
        provider: 'cursor',
        model: 'composer'
      }
      const handoff = await manager.handoff(targetRequest)
      const switched = await manager.switchSession({
        ...targetRequest,
        throughEventId: handoff.throughEventId,
        handoff: 'context'
      })
      expect(switched.selection.settings).toEqual({ permission: 'full' })
      await manager.send({
        queue: false,
        ...session,
        commandId: 'cursor-prompt',
        prompt: 'continue'
      })
    } finally {
      await manager.close()
      await rm(root, { recursive: true, force: true })
    }
  }
)
