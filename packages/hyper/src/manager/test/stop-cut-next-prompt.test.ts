import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, inject, test, vi } from 'vitest'
import { createSessionManagerForKeeper } from '../../manager/index.js'
import { claude } from '../../providers/claude/index.js'
import {
  testAgentEnvironment,
  testSocketRoot,
  testTempRoot
} from '../../test/temp-root.js'

const binary = inject('hyperKeeperBinary')
test.skipIf(binary === null).each(['act-now', 'agent'] as const)(
  'a %s message sent during a stopped follow-up cut runs once afterwards',
  async sender => {
    if (binary === null) throw new Error('Keeper unavailable')
    const root = await mkdtemp(join(testTempRoot(), 'hyper-stop-cut-next-'))
    const script = `
const fs=require('node:fs');const rl=require('node:readline').createInterface({input:process.stdin});const say=x=>process.stdout.write(JSON.stringify(x)+'\\n');const msg=x=>say({kind:'message',message:x});let steer,interrupts=0,nextSteer;
rl.on('line',line=>{const x=JSON.parse(line);if(x.kind==='start')say({kind:'started'});if(x.kind==='input'&&x.route==='prompt'){fs.appendFileSync('writes',x.message.uuid+'\\n');msg({type:'command_lifecycle',command_uuid:x.message.uuid,state:'started'});msg({type:'stream_event',event:{type:'message_start',message:{id:x.message.uuid}}});if(x.message.uuid==='next'){fs.writeFileSync('ran-next','');msg({type:'result',subtype:'success',is_error:false,user_message_uuids:['next'],result:'done'})}}if(x.kind==='input'&&x.route==='steer'){if(x.message.message.content==='next'){nextSteer=x.message.uuid;fs.appendFileSync('writes','next\\n');msg({type:'command_lifecycle',state:'queued',command_uuid:nextSteer})}else{steer=x.message.uuid;msg({type:'command_lifecycle',state:'queued',command_uuid:steer});fs.writeFileSync('queued','')}}if(x.kind==='control'&&x.method==='interrupt'){say({kind:'control-result',id:x.id,result:{}});if(++interrupts===1){msg({type:'result',subtype:'error_during_execution',is_error:true,user_message_uuids:['first']});msg({type:'command_lifecycle',state:'started',command_uuid:steer})}else{fs.writeFileSync('cut','');const gate=setInterval(()=>{if(!fs.existsSync('end-cut'))return;clearInterval(gate);msg({type:'result',subtype:'error_during_execution',is_error:true,user_message_uuids:[steer]});if(nextSteer){fs.writeFileSync('ran-next','');msg({type:'command_lifecycle',state:'started',command_uuid:nextSteer});msg({type:'stream_event',user_message_uuids:[nextSteer],event:{type:'message_start',message:{id:nextSteer}}});msg({type:'result',subtype:'success',is_error:false,user_message_uuids:[nextSteer],result:'done'})}},5)}}});`
    const provider = claude({ clientName: 'Hyper' })
    provider.agent.launchSpec = () => ({
      command: process.execPath,
      args: ['-e', script],
      cwd: root,
      env: testAgentEnvironment(),
      channels: [{ type: 'stdio', id: 'stdio' }]
    })
    const manager = await createSessionManagerForKeeper({
      nodeBinary: process.execPath,
      dataDirectory: join(root, 'data'),
      socketRoot: testSocketRoot(root),
      keeperBinary: binary,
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
      const steer = manager.send({
        ...session,
        commandId: 'steer',
        prompt: 'follow',
        queue: false
      })
      void steer.catch(() => undefined)
      await vi.waitFor(() => stat(join(root, 'queued')))
      const stop = manager.stop({ ...session, commandId: 'stop' })
      await vi.waitFor(() => stat(join(root, 'cut')))
      const next = manager.send({
        ...session,
        commandId: 'next',
        prompt: 'next',
        queue: sender !== 'act-now'
      })
      void next.catch(() => undefined)
      if (sender === 'agent') await expect(next).resolves.toBe('queued')
      if (sender === 'act-now')
        await vi.waitFor(async () =>
          expect(
            (await readFile(join(root, 'writes'), 'utf8')).trim().split('\n')
          ).toEqual(['first', 'next'])
        )
      else
        expect(
          (await readFile(join(root, 'writes'), 'utf8')).trim().split('\n')
        ).toEqual(['first'])
      await writeFile(join(root, 'end-cut'), '')
      await expect(stop).resolves.toBe('stopped')
      if (sender === 'act-now') await expect(next).resolves.toBe('steered')
      await vi.waitFor(() => stat(join(root, 'ran-next')))
      await vi.waitFor(async () =>
        expect(
          (await readFile(join(root, 'writes'), 'utf8')).trim().split('\n')
        ).toEqual(['first', 'next'])
      )
    } finally {
      await writeFile(join(root, 'end-cut'), '').catch(() => undefined)
      await manager.close().catch(() => undefined)
      await rm(root, { recursive: true, force: true })
    }
  },
  15000
)
