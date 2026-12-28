import { fork } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, inject, test, vi } from 'vitest'
import { testTempRoot } from '../../../test/temp-root.js'

const binary = inject('hyperKeeperBinary')
const fixture = fileURLToPath(
  new URL('./late-stop-host.fixture.ts', import.meta.url)
)

test.skipIf(binary === null)(
  'SIGKILL after the original turn ends preserves the cut for a late silent steer',
  async () => {
    if (binary === null) throw new Error('Keeper unavailable')
    const root = await mkdtemp(join(testTempRoot(), 'hyper-late-steer-kill-'))
    const script = `
const fs=require('node:fs');const rl=require('node:readline').createInterface({input:process.stdin});const say=x=>process.stdout.write(JSON.stringify(x)+'\\n');const msg=x=>say({kind:'message',message:x});let steer,n=0;
rl.on('line',line=>{const x=JSON.parse(line);if(x.kind==='start')say({kind:'started'});if(x.kind==='input'&&x.route==='prompt'){msg({type:'command_lifecycle',command_uuid:x.message.uuid,state:'started'});msg({type:'stream_event',event:{type:'message_start',message:{id:'fixture'}}})}if(x.kind==='input'&&x.route==='steer'){steer=x.message.uuid;fs.writeFileSync('steer-id',steer)}if(x.kind==='control'&&x.method==='interrupt'){n++;fs.appendFileSync('interrupts','interrupt\\n');say({kind:'control-result',id:x.id,result:{}});if(n===1){msg({type:'result',subtype:'error_during_execution',is_error:true,errors:['interrupted']});fs.writeFileSync('first-ended','');const gate=setInterval(()=>{if(!fs.existsSync('start-steer'))return;clearInterval(gate);msg({type:'command_lifecycle',command_uuid:steer,state:'started'})},10)}else{const gate=setInterval(()=>{if(!fs.existsSync('finish'))return;clearInterval(gate);msg({type:'result',subtype:'error_during_execution',is_error:true,errors:['interrupted']})},10)}}});`
    await writeFile(join(root, 'agent.cjs'), script)
    const children: ReturnType<typeof fork>[] = []
    const spawn = (role: string) => {
      const child = fork(fixture, [root, binary, role], {
        execArgv: [],
        stdio: ['ignore', 'ignore', 'pipe', 'ipc']
      })
      children.push(child)
      const messages: { type: string; result?: string; count?: number }[] = []
      let stderr = ''
      child.on('message', value =>
        messages.push(value as (typeof messages)[number])
      )
      child.stderr?.on('data', value => {
        stderr += String(value)
      })
      const exited = once(child, 'exit')
      const wait = async (type: string) => {
        await vi.waitFor(
          () =>
            expect(
              messages.find(item => item.type === type),
              stderr
            ).toBeDefined(),
          { timeout: 8000 }
        )
        return messages.find(item => item.type === type)!
      }
      return { child, messages, exited, wait }
    }
    let b: ReturnType<typeof spawn> | undefined
    try {
      const a = spawn('a')
      await a.wait('ready-to-kill')
      a.child.kill('SIGKILL')
      await a.exited
      b = spawn('b')
      await b.wait('early')
      expect(await b.wait('done')).toMatchObject({ result: 'stopped' })
      await writeFile(join(root, 'start-steer'), '')
      await vi.waitFor(async () =>
        expect(
          (await readFile(join(root, 'interrupts'), 'utf8')).trim().split('\n')
        ).toHaveLength(2)
      )
      await writeFile(join(root, 'finish'), '')
      expect(await b.wait('shown')).toMatchObject({ count: 1 })
      await b.exited
    } finally {
      await writeFile(join(root, 'start-steer'), '').catch(() => undefined)
      await writeFile(join(root, 'finish'), '').catch(() => undefined)
      if (b?.child.connected) await b.exited.catch(() => undefined)
      for (const child of children)
        if (child.exitCode === null && child.signalCode === null)
          child.kill('SIGKILL')
      await rm(root, { recursive: true, force: true })
    }
  },
  30000
)
