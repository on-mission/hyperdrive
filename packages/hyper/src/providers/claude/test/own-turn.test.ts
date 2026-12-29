import { readFileSync } from 'node:fs'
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

// On a busy machine the stand-in can need more than Vitest's default second.
const waitFor = (check: () => Promise<void>) =>
  vi.waitFor(check, { timeout: 10_000 })

const keeperBinary = inject('hyperKeeperBinary')
test.skipIf(keeperBinary === null)(
  'Claude wake projects a vendor turn through detach and replay',
  async () => {
    const fixture = JSON.parse(
      readFileSync(new URL('./fixtures/own-turn.json', import.meta.url), 'utf8')
    ) as { before: unknown[]; after: unknown[] }
    const root = await mkdtemp(
      join(testTempRoot(), 'hyper-claude-own-turn-offline-')
    )
    const script = `const fs=require('node:fs');const rl=require('node:readline').createInterface({input:process.stdin});const say=x=>process.stdout.write(JSON.stringify(x)+'\\n');const msg=x=>say({kind:'message',message:x});let done=false;setInterval(()=>{if(done||!fs.existsSync(${JSON.stringify(join(root, 'continue'))}))return;done=true;for(const m of ${JSON.stringify(fixture.after)})msg(m)},10);rl.on('line',line=>{const x=JSON.parse(line);if(x.kind==='start')say({kind:'started'});if(x.kind==='input'){msg({type:'command_lifecycle',command_uuid:x.message.uuid,state:'started'});msg({type:'result',subtype:'success',is_error:false,user_message_uuids:[x.message.uuid],result:'done'});for(const m of ${JSON.stringify(fixture.before)})msg(m)}})`
    const make = () => {
      const provider = claude({ clientName: 'Hyper' })
      provider.agent.launchSpec = () => ({
        command: process.execPath,
        args: ['-e', script],
        cwd: root,
        env: { ...testAgentEnvironment(), PATH: process.env['PATH'] ?? '' },
        channels: [{ id: 'stdio', type: 'stdio' }]
      })
      return createSessionManager({
        dataDirectory: join(root, 'data'),
        socketRoot: testSocketRoot(root),
        keeperBinary: keeperBinary!,
        providers: [provider]
      })
    }
    let manager = await make()
    try {
      const session = { sessionId: 'own-turn' }
      await manager.startSession({
        ...session,
        provider: 'claude',
        model: 'claude-haiku-5-5',
        settings: {},
        folder: root,
        commandId: 'first',
        prompt: 'hi'
      })
      const read = async () => {
        const rows: PublicEntry[] = []
        await manager.read(session, event => {
          rows.push(event)
        })
        return rows
      }
      await waitFor(async () => {
        const view = await manager.getSession(session)
        expect(view.state).toBe('working')
        expect(view.activeTurnId).toBe('vendor/wake-message')
      })
      const before = await read()
      expect(before).toContainEqual(
        expect.objectContaining({
          type: 'turn.started',
          turnId: 'vendor/wake-message',
          startedBy: { kind: 'vendor' }
        })
      )
      expect(before).toContainEqual(
        expect.objectContaining({
          type: 'tool.started',
          turnId: 'vendor/wake-message',
          toolCallId: 'wake-tool'
        })
      )
      await manager.detach()
      manager = await make()
      expect((await manager.getSession(session)).activeTurnId).toBe(
        'vendor/wake-message'
      )
      await writeFile(join(root, 'continue'), '')
      await waitFor(async () =>
        expect(await read()).toContainEqual(
          expect.objectContaining({
            type: 'turn.completed',
            turnId: 'vendor/wake-message',
            outcome: 'completed'
          })
        )
      )
      const rows = await read()
      expect(
        rows.filter(
          e => e.type === 'turn.started' && e.turnId === 'vendor/wake-message'
        )
      ).toHaveLength(1)
      expect(
        rows.filter(
          e => e.type === 'turn.completed' && e.turnId === 'vendor/wake-message'
        )
      ).toHaveLength(1)
      expect(rows).toContainEqual(
        expect.objectContaining({
          type: 'tool.completed',
          turnId: 'vendor/wake-message',
          toolCallId: 'wake-tool',
          output: 'WAKEDONE'
        })
      )
      expect(rows).toContainEqual(
        expect.objectContaining({
          type: 'text.completed',
          turnId: 'vendor/wake-message',
          text: 'WAKEFINISHED'
        })
      )
      expect(rows).toContainEqual(
        expect.objectContaining({
          type: 'usage',
          turnId: 'vendor/wake-message'
        })
      )
      const replay = await read()
      expect(replay).toEqual(rows)
    } finally {
      await manager.close()
      await rm(root, { recursive: true, force: true })
    }
  },
  15000
)

test.skipIf(keeperBinary === null).each(['stop'] as const)(
  'overlapping wake keeps its evidence when the worker %s',
  async mode => {
    const root = await mkdtemp(join(testTempRoot(), 'hyper-claude-overlap-'))
    const script = `const rl=require('node:readline').createInterface({input:process.stdin});const say=x=>process.stdout.write(JSON.stringify(x)+'\\n');const msg=x=>say({kind:'message',message:x});rl.on('line',line=>{const x=JSON.parse(line);if(x.kind==='start')say({kind:'started'});if(x.kind==='input'&&x.message.uuid==='first'){msg({type:'command_lifecycle',command_uuid:'first',state:'started'});msg({type:'result',subtype:'success',is_error:false,user_message_uuids:['first'],result:'done'});msg({type:'system',subtype:'task_notification',task_id:'task',status:'completed'})}else if(x.kind==='input'){msg({type:'stream_event',event:{type:'message_start',message:{id:'wake'}}});msg({type:'stream_event',event:{type:'content_block_start',index:0,content_block:{type:'text',text:''}}});msg({type:'stream_event',event:{type:'content_block_delta',index:0,delta:{type:'text_delta',text:'wake evidence'}}});}else if(x.kind==='control'&&x.method==='interrupt'){msg({type:'result',subtype:'error_during_execution',is_error:true,errors:['interrupted']})}})`
    const provider = claude({ clientName: 'Hyper' })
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
    try {
      const session = { sessionId: 'overlap' }
      await manager.startSession({
        ...session,
        provider: 'claude',
        model: 'claude-haiku-5-5',
        settings: {},
        folder: root,
        commandId: 'first',
        prompt: 'hi'
      })
      const read = async () => {
        const rows: PublicEntry[] = []
        await manager.read(session, e => {
          rows.push(e)
        })
        return rows
      }
      await waitFor(async () =>
        expect(
          (await read()).some(
            e => e.type === 'turn.completed' && e.turnId === 'first'
          )
        ).toBe(true)
      )
      await manager.send({
        queue: false,
        ...session,
        commandId: 'second',
        prompt: 'hi again'
      })
      await waitFor(async () =>
        expect(
          (await read()).some(
            e =>
              e.type === 'text.delta' &&
              e.turnId === 'second' &&
              e.text === 'wake evidence'
          )
        ).toBe(true)
      )
      expect(await manager.stop({ ...session, commandId: 'stop' })).toBe(
        'stopped'
      )
      await waitFor(async () =>
        expect(await read()).toContainEqual(
          expect.objectContaining({
            type: 'turn.completed',
            turnId: 'second',
            outcome: 'stopped'
          })
        )
      )
      const rows = await read()
      expect(
        rows.filter(e => e.type === 'turn.completed' && e.turnId === 'second')
      ).toHaveLength(1)
      expect(rows).toContainEqual(
        expect.objectContaining({
          type: 'text.completed',
          turnId: 'second',
          text: 'wake evidence'
        })
      )
    } finally {
      await manager.close()
      await rm(root, { recursive: true, force: true })
    }
  },
  15000
)
