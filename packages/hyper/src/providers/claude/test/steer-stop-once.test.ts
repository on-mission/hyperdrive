import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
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

test.skipIf(keeperBinary === null).each(['late echo', 'cancelled'] as const)(
  'Claude unacknowledged steer at Stop: %s',
  async scenario => {
    if (keeperBinary === null) throw new Error('Keeper unavailable')
    const root = await mkdtemp(join(testTempRoot(), 'hyper-claude-steer-stop-'))
    const script = `
const fs=require('node:fs'); const rl=require('node:readline').createInterface({input:process.stdin});
const say=x=>process.stdout.write(JSON.stringify(x)+'\\n'); const msg=x=>say({kind:'message',message:x}); let steer;
rl.on('line',line=>{const x=JSON.parse(line);
 if(x.kind==='start')say({kind:'started'});
 if(x.kind==='input'&&x.route==='prompt'){
   fs.appendFileSync('writes','prompt:'+x.message.uuid+'\\n');
   msg({type:'command_lifecycle',command_uuid:x.message.uuid,state:'started'});
   msg({type:'stream_event',event:{type:'message_start',message:{id:'fixture-message'}}});
   if(x.message.uuid!=='first')msg({type:'result',subtype:'success',is_error:false,user_message_uuids:[x.message.uuid],result:'done'});
 }
 if(x.kind==='input'&&x.route==='steer'){steer=x.message.uuid;fs.appendFileSync('writes','steer:'+steer+'\\n');fs.writeFileSync('steer-entered','')}
 if(x.kind==='control'&&x.method==='interrupt'){
   say({kind:'control-result',id:x.id,result:{}});
   if(${JSON.stringify(scenario)}==='cancelled')msg({type:'command_lifecycle',command_uuid:steer,state:'cancelled'});
   msg({type:'result',subtype:'error_during_execution',is_error:true,errors:['interrupted']});
   if(${JSON.stringify(scenario)}==='late echo'){
     const gate=setInterval(()=>{if(!fs.existsSync('echo'))return;clearInterval(gate);msg({type:'user',uuid:steer,message:{content:[{type:'text',text:'report'}]}})},10)
   }
 }
})`
    const provider = claude({ clientName: 'Hyper' })
    provider.agent.launchSpec = () => ({
      command: process.execPath,
      args: ['-e', script],
      cwd: root,
      env: testAgentEnvironment(),
      channels: [{ id: 'stdio', type: 'stdio' }]
    })
    const manager = await createSessionManager({
      dataDirectory: join(root, 'data'),
      socketRoot: testSocketRoot(root),
      keeperBinary,
      providers: [provider]
    })
    const session = { sessionId: 'session' }
    try {
      await manager.startSession({
        ...session,
        provider: 'claude',
        model: 'claude-haiku-5-5',
        folder: root,
        commandId: 'first',
        prompt: 'first'
      })
      await vi.waitFor(async () =>
        expect((await manager.getSession(session)).activeTurnId).not.toBeNull()
      )
      const sending = manager.send({
        ...session,
        commandId: 'report',
        prompt: 'report',
        queue: false
      })
      void sending.catch(() => undefined)
      await vi.waitFor(() => stat(join(root, 'steer-entered')))
      const stopping = manager.stop({ ...session, commandId: 'stop' })
      if (scenario === 'late echo') await writeFile(join(root, 'echo'), '')
      await stopping
      await new Promise(resolve => setTimeout(resolve, 200))
      const writes = (await readFile(join(root, 'writes'), 'utf8'))
        .trim()
        .split('\n')
      const entries: PublicEntry[] = []
      await manager.read({ ...session, raw: true }, e => {
        entries.push(e)
      })
      if (scenario === 'late echo')
        expect(writes.filter(line => line.startsWith('prompt:'))).toEqual([
          'prompt:first'
        ])
      else
        expect(
          entries.some(
            e =>
              e.type === 'raw' && JSON.stringify(e.frame).includes('cancelled')
          )
        ).toBe(true)
    } finally {
      await manager.close().catch(() => undefined)
      await rm(root, { recursive: true, force: true })
    }
  },
  15000
)

test
  .skipIf(keeperBinary === null)
  .each(['started', 'cancelled', 'reattach', 'late'] as const)(
  'Stop waits for a steer until Claude reports it %s',
  async outcome => {
    if (keeperBinary === null) throw new Error('Keeper unavailable')
    const root = await mkdtemp(
      join(testTempRoot(), 'hyper-claude-started-stop-')
    )
    // The end of the first turn and the steer's start go out in one write. Apart,
    // Stop may rightly finish in between, which the 'late' cases cover.
    const script = `
const fs=require('node:fs'); const rl=require('node:readline').createInterface({input:process.stdin});
let together=null;const say=x=>{const line=JSON.stringify(x)+'\\n';if(together===null)process.stdout.write(line);else together.push(line)};const msg=x=>say({kind:'message',message:x});let steer,interrupts=0;
rl.on('line',line=>{const x=JSON.parse(line);
 if(x.kind==='start')say({kind:'started'});
 if(x.kind==='input'&&x.route==='prompt'){msg({type:'command_lifecycle',command_uuid:x.message.uuid,state:'started'});msg({type:'stream_event',event:{type:'message_start',message:{id:'fixture'}}})}
 if(x.kind==='input'&&x.route==='steer'){steer=x.message.uuid;fs.writeFileSync('steer-id',steer);if(!['late'].includes(${JSON.stringify(outcome)}))msg({type:'command_lifecycle',command_uuid:steer,state:'queued'})}

 if(x.kind==='control'&&x.method==='interrupt'){
   interrupts++;fs.appendFileSync('interrupts','interrupt\\n');say({kind:'control-result',id:x.id,result:{}});
   if(interrupts===1&&['late'].includes(${JSON.stringify(outcome)})){msg({type:'result',subtype:'error_during_execution',is_error:true,errors:['interrupted']});fs.writeFileSync('first-ended','');const late=setInterval(()=>{if(!fs.existsSync('start-steer'))return;clearInterval(late);msg({type:'command_lifecycle',command_uuid:steer,state:'started'});say({kind:'callback',id:'approval-fixture',name:'permission',input:{toolName:'Bash',toolInput:{command:'echo fixture'},options:{toolUseID:'approval-tool'}}});fs.writeFileSync('started','')},10)}
   else if(interrupts===1){together=[];msg({type:'result',subtype:'error_during_execution',is_error:true,errors:['interrupted']});if(${JSON.stringify(outcome)}!=='cancelled'){msg({type:'command_lifecycle',command_uuid:steer,state:'started'});say({kind:'callback',id:'approval-fixture',name:'permission',input:{toolName:'Bash',toolInput:{command:'echo fixture'},options:{toolUseID:'approval-tool'}}})}else {const gate=setInterval(()=>{if(!fs.existsSync('finish'))return;clearInterval(gate);msg({type:'command_lifecycle',command_uuid:steer,state:'cancelled'})},10)}process.stdout.write(together.join(''));together=null;fs.writeFileSync('started','')}
   else {const gate=setInterval(()=>{if(!fs.existsSync('finish'))return;clearInterval(gate);msg({type:'result',subtype:'error_during_execution',is_error:true,errors:['interrupted']})},10)}
 }
})`
    const provider = claude({ clientName: 'Hyper' })
    provider.agent.launchSpec = () => ({
      command: process.execPath,
      args: ['-e', script],
      cwd: root,
      env: testAgentEnvironment(),
      channels: [{ id: 'stdio', type: 'stdio' }]
    })
    const options = {
      dataDirectory: join(root, 'data'),
      socketRoot: testSocketRoot(root),
      keeperBinary,
      providers: [provider]
    }
    let manager = await createSessionManager(options)
    const session = { sessionId: 'session' }
    try {
      await manager.startSession({
        ...session,
        provider: 'claude',
        model: 'claude-haiku-5-5',
        folder: root,
        commandId: 'first',
        prompt: 'first'
      })
      await vi.waitFor(async () =>
        expect((await manager.getSession(session)).activeTurnId).not.toBeNull()
      )
      const sending = manager.send({
        ...session,
        commandId: 'report',
        prompt: 'report',
        queue: false
      })
      void sending.catch(() => undefined)
      await vi.waitFor(() => stat(join(root, 'steer-id')))

      let stopped = false
      let stopping = manager
        .stop({ ...session, commandId: 'stop' })
        .then(value => {
          stopped = true
          return value
        })
      void stopping.catch(() => undefined)

      if (outcome === 'late') {
        await vi.waitFor(() => stat(join(root, 'first-ended')))
        await vi.waitFor(async () =>
          expect((await manager.getSession(session)).activeTurnId).toBeNull()
        )
        await new Promise(resolve => setTimeout(resolve, 100))

        await vi.waitFor(() => expect(stopped).toBe(true))
        await writeFile(join(root, 'start-steer'), '')
      }

      await vi.waitFor(() => stat(join(root, 'started')))
      if (outcome !== 'cancelled') {
        const steer = await readFile(join(root, 'steer-id'), 'utf8')
        await vi.waitFor(async () => {
          const current = await manager.getSession(session)
          expect(current.activeTurnId).toBe(steer)
          expect(current.openApprovalIds).toHaveLength(1)
        })
        await vi.waitFor(async () =>
          expect(
            (await readFile(join(root, 'interrupts'), 'utf8'))
              .trim()
              .split('\n')
          ).toHaveLength(2)
        )
      }
      expect(stopped).toBe(outcome === 'late')
      if (outcome === 'reattach') {
        await manager.detach()
        await expect(stopping).rejects.toMatchObject({
          kind: 'hyper-unavailable'
        })
        manager = await createSessionManager(options)
        stopped = false
        stopping = manager
          .stop({ ...session, commandId: 'stop' })
          .then(value => {
            stopped = true
            return value
          })
        await new Promise(resolve => setTimeout(resolve, 100))
        expect(stopped).toBe(false)
        expect(
          (await readFile(join(root, 'interrupts'), 'utf8')).trim().split('\n')
        ).toHaveLength(2)
      }
      await writeFile(join(root, 'finish'), '')
      await expect(
        Promise.race([
          stopping,
          new Promise(resolve => setTimeout(resolve, 1000, 'timed-out'))
        ])
      ).resolves.toBe('stopped')
      await vi.waitFor(async () =>
        expect((await manager.getSession(session)).openApprovalIds).toEqual([])
      )
    } finally {
      await writeFile(join(root, 'finish'), '')
      await manager.close().catch(() => undefined)
      await rm(root, { recursive: true, force: true })
    }
  },
  15000
)
