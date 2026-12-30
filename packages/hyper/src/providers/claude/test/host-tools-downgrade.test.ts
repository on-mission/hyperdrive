import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { expect, inject, test, vi } from 'vitest'
import { z } from 'zod'
import type { PublicEntry } from '../../../events/schema.js'
import { createSessionManager } from '../../../manager/public.js'
import { testAgentEnvironment, testTempRoot } from '../../../test/temp-root.js'
import { claude } from '../index.js'

const archive = process.env['HYPER_C955_ARCHIVE']
const keeperBinary = inject('hyperKeeperBinary')
const script = String.raw`
const fs = require('node:fs');
const rl = require('node:readline').createInterface({input:process.stdin});
const say = x => process.stdout.write(JSON.stringify(x)+'\n');
let prompt = '';
let changes = 0;
const finish = () => say({kind:'message',message:{type:'result',subtype:'success',is_error:false,result:'done',user_message_uuids:[prompt]}});
rl.on('line', line => { const x=JSON.parse(line);
 if(x.kind==='start') { say({kind:'started'}); say({kind:'message',message:{type:'system',subtype:'init',session_id:'vendor',mcp_servers:[]}}); }
 if(x.kind==='set-host-tools') { changes++; fs.writeFileSync(process.env.ROOT+'/change-count',String(changes)); fs.writeFileSync(process.env.ROOT+'/change-received','yes'); if(process.env.PENDING==='ordered' && changes===2) { const p=process.env.ROOT+'/release-change'; const t=setInterval(()=>{if(fs.existsSync(p)){clearInterval(t);say({kind:'host-tools-result',id:x.id,status:'applied'});}},10); } else if(process.env.PENDING!=='1' && (process.env.PENDING!=='recover' && process.env.PENDING!=='ordered' || changes>1)) say({kind:'host-tools-result',id:x.id,status:'applied'}); }
 if(x.kind==='input') { prompt=x.message.uuid; say({kind:'message',message:{type:'command_lifecycle',command_uuid:prompt,state:'started'}}); if(x.message.message.content==='call-new' || x.message.message.content==='call-old')say({kind:'callback',id:'callback',name:'host-tool',input:{name:x.message.message.content==='call-new'?'new':'old',arguments:{}}}); else finish(); }
 if(x.kind==='callback-result') { fs.writeFileSync(process.env.ROOT+'/callback-result',JSON.stringify(x.result)); finish(); }
});`

const setupProvider = (
  factory: typeof claude,
  root: string,
  pending: boolean | 'recover' | 'ordered'
) => {
  const p = factory({ clientName: 'Hyper' })
  return {
    ...p,
    models: {
      ...p.models,
      catalogue: async () => ({
        provider: 'claude',
        plan: null,
        fetchedAt: 1,
        models: []
      })
    },
    agent: {
      ...p.agent,
      launchSpec: () => ({
        command: process.execPath,
        args: ['-e', script],
        cwd: root,
        env: {
          ...testAgentEnvironment(),
          ROOT: root,
          PENDING: typeof pending === 'string' ? pending : pending ? '1' : '0'
        },
        channels: [{ id: 'stdio', type: 'stdio' as const }]
      })
    }
  }
}

test
  .skipIf(archive === undefined || keeperBinary === null)
  .each(['completed', 'pending'] as const)(
  'c95519bf opens a %s Claude tool change',
  async scenario => {
    const root = await mkdtemp(join(testTempRoot(), 'hyper-tools-downgrade-'))
    const oldModule = await import(
      pathToFileURL(join(archive!, 'packages/hyper/dist/manager/public.js'))
        .href
    )
    const oldClaude = await import(
      pathToFileURL(
        join(archive!, 'packages/hyper/dist/providers/claude/index.js')
      ).href
    )
    const tool = (name: string) => ({
      name,
      description: name,
      input: z.object({})
    })
    const calls: string[] = []
    const hostTools = (all: boolean) => ({
      name: 'app',
      helpers: 'allow' as const,
      tools: [tool('old'), ...(all ? [tool('new')] : [])],
      call: async ({ tool }: { tool: string }) => {
        calls.push(tool)
        return { text: 'unexpected' }
      }
    })
    const common = {
      dataDirectory: join(root, 'data'),
      keeperBinary: keeperBinary!,
      report: () => {}
    }
    let current: Awaited<ReturnType<typeof createSessionManager>> | undefined
    let old: Awaited<ReturnType<typeof createSessionManager>> | undefined
    try {
      current = await createSessionManager({
        ...common,
        providers: [setupProvider(claude, root, scenario === 'pending')],
        hostTools: hostTools(true)
      })
      const session = await current.startSession({
        sessionId: 'session',
        provider: 'claude',
        model: 'fake-model',
        folder: root,
        hostTools: ['old'],
        prompt: 'hi',
        commandId: 'first'
      })
      await vi.waitFor(async () => {
        const entries: PublicEntry[] = []
        await current?.read(session, e => {
          entries.push(e)
        })
        expect(entries.some(e => e.type === 'turn.completed')).toBe(true)
      })
      const change = current.setHostTools({ ...session, hostTools: ['new'] })
      if (scenario === 'completed')
        expect(await change).toEqual({ changed: true, applies: 'now' })
      else {
        void change.catch(() => {})
        await vi.waitFor(async () =>
          expect(await readFile(join(root, 'change-received'), 'utf8')).toBe(
            'yes'
          )
        )
      }
      await current.detach()
      current = undefined
      old = await oldModule.createSessionManager({
        ...common,
        providers: [setupProvider(oldClaude.claude, root, false)],
        hostTools: hostTools(scenario === 'completed')
      })
      expect((await old!.getSession(session)).hostTools).toEqual([
        scenario === 'completed' ? 'new' : 'old'
      ])
      if (scenario === 'pending') {
        await old!.send({ ...session, prompt: 'call-new', commandId: 'second' })
        await vi.waitFor(async () =>
          expect(
            await readFile(join(root, 'callback-result'), 'utf8')
          ).toContain('does not provide this host tool')
        )
        expect(calls).toEqual([])
      } else {
        await old!.send({ ...session, prompt: 'hello', commandId: 'second' })
        await vi.waitFor(async () => {
          const entries: PublicEntry[] = []
          await old!.read(session, entry => {
            entries.push(entry)
          })
          expect(
            entries.filter(
              entry =>
                entry.type === 'turn.completed' && entry.turnId === 'second'
            )
          ).toHaveLength(1)
        })
      }
    } finally {
      await current?.close().catch(() => {})
      await old?.close().catch(() => {})
      await rm(root, { recursive: true, force: true })
    }
  },
  30000
)

test.skipIf(keeperBinary === null)(
  'reattach resends a pending complete tool set and commits its reply',
  async () => {
    const root = await mkdtemp(join(testTempRoot(), 'hyper-tools-recovery-'))
    const tools = [
      { name: 'old', description: 'old', input: z.object({}) },
      { name: 'new', description: 'new', input: z.object({}) }
    ]
    const common = {
      dataDirectory: join(root, 'data'),
      keeperBinary: keeperBinary!,
      providers: [setupProvider(claude, root, 'recover')],
      hostTools: {
        name: 'app',
        helpers: 'allow' as const,
        tools,
        call: async () => ({ text: 'ok' })
      },
      report: () => {}
    }
    let manager: Awaited<ReturnType<typeof createSessionManager>> | undefined
    try {
      manager = await createSessionManager(common)
      const session = await manager.startSession({
        sessionId: 'session',
        provider: 'claude',
        model: 'fake-model',
        folder: root,
        hostTools: ['old'],
        prompt: 'hi',
        commandId: 'first'
      })
      await vi.waitFor(async () => {
        const entries: PublicEntry[] = []
        await manager?.read(session, e => {
          entries.push(e)
        })
        expect(entries.some(e => e.type === 'turn.completed')).toBe(true)
      })
      void manager
        .setHostTools({ ...session, hostTools: ['new'] })
        .catch(() => {})
      await vi.waitFor(async () =>
        expect(await readFile(join(root, 'change-count'), 'utf8')).toBe('1')
      )
      await manager.detach()
      manager = undefined
      manager = await createSessionManager(common)
      await vi.waitFor(async () =>
        expect((await manager!.getSession(session)).hostTools).toEqual(['new'])
      )
      expect(await readFile(join(root, 'change-count'), 'utf8')).toBe('2')
    } finally {
      await manager?.close().catch(() => {})
      await rm(root, { recursive: true, force: true })
    }
  },
  30000
)
