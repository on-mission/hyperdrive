import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, inject, test, vi } from 'vitest'
import type { PublicEntry } from '../../../events/schema.js'
import { createTestSessionManager as createSessionManager } from '../../../test/session-manager.js'
import {
  testAgentEnvironment,
  testSocketRoot,
  testTempRoot
} from '../../../test/temp-root.js'
import { claude } from '../index.js'

const keeperBinary = inject('hyperKeeperBinary')

test.skipIf(keeperBinary === null)(
  'public reopen reports a non-missing resume refusal',
  async () => {
    const root = await mkdtemp(
        join(testTempRoot(), 'hyper-claude-resume-refused-')
      ),
      provider = claude({ clientName: 'Hyper' })
    provider.agent.launchSpec = input => {
      const resume = input.mode === 'resume'
      const script = `const rl=require('node:readline').createInterface({input:process.stdin});const say=x=>process.stdout.write(JSON.stringify(x)+'\\n');rl.on('line',line=>{const x=JSON.parse(line);if(x.kind==='start'){if(${resume}){say({kind:'error',message:'Claude refused to resume this session.',error:{name:'SDKError',message:'Claude refused to resume this session.',code:'resume_refused'}});return}say({kind:'started'});say({kind:'message',message:{type:'system',subtype:'init',session_id:'vendor-session'}})}if(x.kind==='input'){say({kind:'message',message:{type:'command_lifecycle',command_uuid:x.message.uuid,state:'started'}});say({kind:'message',message:{type:'result',subtype:'success',is_error:false,user_message_uuids:[x.message.uuid],result:'ok'}})}})`
      return {
        command: process.execPath,
        args: ['-e', script],
        cwd: root,
        env: { ...testAgentEnvironment(), PATH: process.env['PATH'] ?? '' },
        channels: [{ id: 'stdio', type: 'stdio' }]
      }
    }
    const manager = await createSessionManager({
      dataDirectory: join(root, 'data'),
      socketRoot: testSocketRoot(root),
      keeperBinary: keeperBinary!,
      providers: [provider]
    })
    try {
      const input = {
        sessionId: 'resume-test',
        provider: 'claude',
        model: 'claude-haiku-5-5',
        settings: { permission: 'full' },
        folder: root
      }
      await manager.startSession({ ...input, commandId: 'first', prompt: 'hi' })
      await vi.waitFor(async () => {
        const entries: PublicEntry[] = []
        await manager.read({ sessionId: input.sessionId }, entry => {
          entries.push(entry)
        })
        expect(
          entries.some(e => e.type === 'turn.completed' && e.turnId === 'first')
        ).toBe(true)
      })
      await manager.stopEverything()
      await expect(
        manager.startSession({
          ...input,
          commandId: 'second',
          prompt: 'hi again'
        })
      ).rejects.toThrow('Claude refused to resume this session.')
    } finally {
      await manager.close()
      await rm(root, { recursive: true, force: true })
    }
  },
  15000
)

test.skipIf(keeperBinary === null)(
  'public queued prompt waits for the active turn',
  async () => {
    const root = await mkdtemp(join(testTempRoot(), 'hyper-claude-ready-')),
      provider = claude({ clientName: 'Hyper' })
    const script = `const rl=require('node:readline').createInterface({input:process.stdin});const say=x=>process.stdout.write(JSON.stringify(x)+'\\n');let first,ids=[];rl.on('line',line=>{const x=JSON.parse(line);if(x.kind==='start')setTimeout(()=>{say({kind:'started'});say({kind:'message',message:{type:'system',subtype:'init',session_id:'vendor-session'}})},100);if(x.kind==='input'){const id=x.message.uuid;say({kind:'observed-input',id,route:x.route});ids.push(id);say({kind:'message',message:{type:'command_lifecycle',command_uuid:id,state:'queued'}});say({kind:'message',message:{type:'command_lifecycle',command_uuid:id,state:'started'}});if(!first){first=id;const gate=setInterval(()=>{if(!require('node:fs').existsSync(${JSON.stringify(join(root, 'release-first'))}))return;clearInterval(gate);say({kind:'message',message:{type:'result',subtype:'success',is_error:false,user_message_uuids:ids,result:'ok'}})},10)}else say({kind:'message',message:{type:'result',subtype:'success',is_error:false,user_message_uuids:[id],result:'ok'}})}})`
    provider.agent.launchSpec = () => ({
      command: process.execPath,
      args: ['-e', script],
      cwd: root,
      env: { ...testAgentEnvironment(), PATH: process.env['PATH'] ?? '' },
      channels: [{ id: 'stdio', type: 'stdio' }]
    })
    const manager = await createSessionManager({
      dataDirectory: join(root, 'data'),
      socketRoot: testSocketRoot(root),
      keeperBinary: keeperBinary!,
      providers: [provider]
    })
    const read = async () => {
      const entries: PublicEntry[] = []
      await manager.read({ sessionId: 'ready', raw: true }, entry => {
        entries.push(entry)
      })
      return entries
    }
    try {
      const input = {
        sessionId: 'ready',
        provider: 'claude',
        model: 'claude-haiku-5-5',
        settings: { permission: 'full' },
        folder: root
      }
      await manager.startSession({ ...input, commandId: 'first', prompt: 'hi' })
      expect(
        await manager.send({
          sessionId: 'ready',
          commandId: 'queued',
          prompt: 'queued',
          queue: true
        })
      ).toBe('queued')
      // The queued message does not steer: the worker sees only the first
      // prompt while the first turn stays open.
      const observed = (entries: PublicEntry[], route: string) =>
        entries.filter(
          e =>
            e.type === 'raw' &&
            typeof e.frame === 'object' &&
            e.frame !== null &&
            !Array.isArray(e.frame) &&
            e.frame['kind'] === 'observed-input' &&
            e.frame['route'] === route
        )
      await new Promise(resolve => setTimeout(resolve, 300))
      expect(observed(await read(), 'prompt')).toHaveLength(1)
      expect(observed(await read(), 'steer')).toHaveLength(0)
      await writeFile(join(root, 'release-first'), '')
      await vi.waitFor(async () =>
        expect(
          (await read()).some(
            e => e.type === 'turn.completed' && e.turnId === 'first'
          )
        ).toBe(true)
      )
      await vi.waitFor(async () => {
        const entries = await read()
        expect(
          entries.filter(
            e => e.type === 'message.user' && e.messageId === 'queued'
          )
        ).toHaveLength(1)
        expect(observed(entries, 'prompt')).toHaveLength(2)
        expect(observed(entries, 'steer')).toHaveLength(0)
        expect(
          entries.some(
            e => e.type === 'turn.completed' && e.outcome === 'failed'
          )
        ).toBe(false)
      })
    } finally {
      await manager.close()
      await rm(root, { recursive: true, force: true })
    }
  },
  15000
)
