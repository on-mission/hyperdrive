import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, inject, test, vi } from 'vitest'
import { CommandInbox } from '../../host/commands.js'
import { createSessionManagerForKeeper } from '../../manager/index.js'
import { claude } from '../../providers/claude/index.js'
import {
  testAgentEnvironment,
  testSocketRoot,
  testTempRoot
} from '../../test/temp-root.js'

const binary = inject('hyperKeeperBinary')
test
  .skipIf(binary === null)
  .each([
    'act-now',
    'act-now-stop',
    'act-now-before-encode',
    'act-now-after-refusal',
    'act-now-approval',
    'act-now-priority'
  ] as const)(
  'a %s message waits when a vendor turn starts before its prompt is encoded',
  async sender => {
    if (binary === null) throw new Error('Keeper unavailable')
    const root = await mkdtemp(join(testTempRoot(), 'hyper-prompt-race-'))
    const script = `
const fs=require('node:fs');const rl=require('node:readline').createInterface({input:process.stdin});const say=x=>process.stdout.write(JSON.stringify(x)+'\\n');const msg=x=>say({kind:'message',message:x});let follow;
const gate=setInterval(()=>{if(fs.existsSync('start-other')&&!fs.existsSync('other-started')){fs.writeFileSync('other-started','');msg({type:'stream_event',event:{type:'message_start',message:{id:'other'}}});if(fs.existsSync('request-approval'))say({kind:'callback',id:'approval',name:'permission',input:{toolName:'Bash',toolInput:{command:'echo fixture'},options:{toolUseID:'approval-tool'}}})}if(fs.existsSync('end-other')&&!fs.existsSync('other-ended')){fs.writeFileSync('other-ended','');msg({type:'result',subtype:'success',is_error:false,result:'other done'})}},5);
rl.on('line',line=>{const x=JSON.parse(line);if(x.kind==='start')say({kind:'started'});if(x.kind==='input'&&x.route==='prompt'){fs.appendFileSync('prompt-writes',x.message.uuid+'\\n');msg({type:'command_lifecycle',command_uuid:x.message.uuid,state:'started'});msg({type:'stream_event',event:{type:'message_start',message:{id:x.message.uuid}}});if(x.message.uuid!=='first')msg({type:'result',subtype:'success',is_error:false,user_message_uuids:[x.message.uuid],result:'done'})}if(x.kind==='input'&&x.route==='steer'){follow=x.message.uuid;fs.writeFileSync('steer-written','');const g=setInterval(()=>{if(!fs.existsSync('end-first'))return;clearInterval(g);msg({type:'result',subtype:'success',is_error:false,result:'first done'});msg({type:'command_lifecycle',command_uuid:follow,state:'cancelled'})},5)}if(x.kind==='callback-result')say({kind:'callback-disposition',id:x.id,status:'accepted'});if(x.kind==='control'&&x.method==='interrupt'){say({kind:'control-result',id:x.id,result:{}});msg({type:'result',subtype:'error_during_execution',is_error:true,errors:['interrupted']})}});`
    const provider = claude({ clientName: 'Hyper' })
    const encode = provider.agent.driver.encode
    let encoded = false
    provider.agent.driver.encode = (state, command, id) => {
      const result = encode(state, command, id)
      if (id === 'follow' && command.type === 'prompt') encoded = true
      return result
    }
    provider.agent.launchSpec = () => ({
      command: process.execPath,
      args: ['-e', script],
      cwd: root,
      env: testAgentEnvironment(),
      channels: [{ type: 'stdio', id: 'stdio' }]
    })
    const original = CommandInbox.prototype.send
    let gated = false
    const beforeEncode = Promise.withResolvers<void>()
    const afterRefusal = Promise.withResolvers<void>()
    const releaseGate = Promise.withResolvers<void>()
    let manager: Awaited<ReturnType<typeof createSessionManagerForKeeper>>
    const spy = vi
      .spyOn(CommandInbox.prototype, 'send')
      .mockImplementation(async function (
        this: CommandInbox,
        ...args: Parameters<CommandInbox['send']>
      ) {
        if (!gated && args[0] === 'follow' && args[1].type === 'prompt') {
          gated = true
          await writeFile(join(root, 'start-other'), '')
          await vi.waitFor(async () =>
            expect(
              (await manager.getSession({ sessionId: 'session' })).activeTurnId
            ).toBe('vendor/other')
          )
          if (sender === 'act-now-before-encode') {
            beforeEncode.resolve()
            await releaseGate.promise
          }
        }
        const result = await original.apply(this, args)
        if (
          sender === 'act-now-after-refusal' &&
          args[0] === 'follow' &&
          args[1].type === 'prompt' &&
          result.refused?.code === 'turn-running'
        ) {
          afterRefusal.resolve()
          await releaseGate.promise
        }
        return result
      })
    const options = {
      nodeBinary: process.execPath,
      dataDirectory: join(root, 'data'),
      socketRoot: testSocketRoot(root),
      keeperBinary: binary,
      providers: [provider]
    }
    manager = await createSessionManagerForKeeper(options)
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
      if (sender === 'act-now-approval')
        await writeFile(join(root, 'request-approval'), '')
      const sending = manager.send({
        ...session,
        commandId: 'follow',
        prompt: 'follow',
        queue: false
      })
      void sending.catch(() => undefined)
      await vi.waitFor(() => stat(join(root, 'steer-written')))
      await writeFile(join(root, 'end-first'), '')
      await vi.waitFor(() => expect(gated).toBe(true))
      await vi.waitFor(async () =>
        expect((await manager.getSession(session)).activeTurnId).toBe(
          'vendor/other'
        )
      )
      if (
        sender === 'act-now-before-encode' ||
        sender === 'act-now-after-refusal'
      ) {
        await (sender === 'act-now-before-encode'
          ? beforeEncode.promise
          : afterRefusal.promise)
        await expect(
          manager.stop({ ...session, commandId: 'stop' })
        ).resolves.toBe('stopped')
        releaseGate.resolve()
        await expect(sending).rejects.toMatchObject({ kind: 'cancelled' })
        expect(
          (await readFile(join(root, 'prompt-writes'), 'utf8'))
            .trim()
            .split('\n')
        ).toEqual(['first'])
        return
      }
      await vi.waitFor(() => expect(encoded).toBe(true))
      if (sender === 'act-now-approval') {
        await vi.waitFor(async () =>
          expect(
            (await manager.getSession(session)).openApprovalIds
          ).toHaveLength(1)
        )
        const approvalId = (await manager.getSession(session))
          .openApprovalIds?.[0]
        if (approvalId === undefined) throw new Error('approval missing')
        await expect(
          manager.answerApproval({
            ...session,
            approvalId,
            commandId: 'approval-answer',
            response: {
              behavior: 'allow',
              updatedInput: { command: 'echo fixture' }
            }
          })
        ).resolves.toMatchObject({ outcome: 'responded' })
      }
      expect(
        (await readFile(join(root, 'prompt-writes'), 'utf8')).trim().split('\n')
      ).toEqual(['first'])
      if (sender === 'act-now-stop') {
        await expect(
          manager.stop({ ...session, commandId: 'stop' })
        ).resolves.toBe('stopped')
        await expect(sending).rejects.toMatchObject({ kind: 'cancelled' })
        expect(
          (await readFile(join(root, 'prompt-writes'), 'utf8'))
            .trim()
            .split('\n')
        ).toEqual(['first'])
        return
      }
      if (sender === 'act-now-priority')
        await expect(
          manager.send({
            ...session,
            commandId: 'follow2',
            prompt: 'follow2',
            queue: true
          })
        ).resolves.toBe('queued')
      await writeFile(join(root, 'end-other'), '')
      // The harness may confirm the turn just after send() has answered.
      expect(
        sender === 'act-now-priority' ? ['started', 'handed-over'] : ['queued']
      ).toContain(await sending)
      await vi.waitFor(async () =>
        expect(
          (await readFile(join(root, 'prompt-writes'), 'utf8'))
            .trim()
            .split('\n')
        ).toEqual(
          sender === 'act-now-priority'
            ? ['first', 'follow', 'follow2']
            : ['first', 'follow']
        )
      )
      await vi.waitFor(async () =>
        expect(
          await manager.send({
            queue: false,
            ...session,
            commandId: 'follow',
            prompt: 'follow'
          })
        ).toBe('started')
      )
      expect(
        (await readFile(join(root, 'prompt-writes'), 'utf8')).trim().split('\n')
      ).toEqual(
        sender === 'act-now-priority'
          ? ['first', 'follow', 'follow2']
          : ['first', 'follow']
      )
    } finally {
      releaseGate.resolve()
      spy.mockRestore()
      await writeFile(join(root, 'end-other'), '').catch(() => undefined)
      await manager.close().catch(() => undefined)
      await rm(root, { recursive: true, force: true })
    }
  },
  15000
)
