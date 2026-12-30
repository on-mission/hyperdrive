import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { expect, inject, test, vi } from 'vitest'
import { z } from 'zod'
import type { PublicEntry } from '../../../events/schema.js'
import { createSessionManager } from '../../../manager/public.js'
import { testTempRoot } from '../../../test/temp-root.js'
import { cursor } from '../index.js'

const archive = process.env['HYPER_C955_ARCHIVE']
const keeperBinary = inject('hyperKeeperBinary')
const script = String.raw`
const fs=require('node:fs'); const say=x=>process.stdout.write(JSON.stringify(x)+'\n');
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{const x=JSON.parse(line);
if(x.kind==='open')say({kind:'opened',agentId:'vendor'});
if(x.kind==='prompt'){fs.writeFileSync(process.env.ROOT+'/'+x.commandId,JSON.stringify(x.host?.tools??[]));if(x.commandId==='first'){const p=process.env.ROOT+'/finish';const t=setInterval(()=>{if(fs.existsSync(p)){clearInterval(t);say({kind:'turn-finished',status:'finished'});}},10)}else say({kind:'turn-finished',status:'finished'});}
});`
const provider = (factory: typeof cursor, root: string) => {
  const p = factory({ clientName: 'Hyper' })
  return {
    ...p,
    models: {
      ...p.models,
      catalogue: async () => ({
        provider: 'cursor',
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
        env: { ROOT: root },
        channels: [{ id: 'stdio', type: 'stdio' as const }]
      })
    }
  }
}

test.skipIf(archive === undefined || keeperBinary === null)(
  'c955 Cursor sends changed tools after a mid-turn update and downgrade',
  async () => {
    if (archive === undefined || keeperBinary === null)
      throw Error('missing fixture')
    const root = await mkdtemp(join(testTempRoot(), 'hyper-cursor-downgrade-'))
    const oldManager = await import(
      pathToFileURL(join(archive, 'packages/hyper/dist/manager/public.js')).href
    )
    const oldCursor = await import(
      pathToFileURL(
        join(archive, 'packages/hyper/dist/providers/cursor/index.js')
      ).href
    )
    const tools = [
      { name: 'old', description: 'old', input: z.object({}) },
      { name: 'new', description: 'new', input: z.object({}) }
    ]
    const common = {
      dataDirectory: join(root, 'data'),
      keeperBinary,
      hostTools: {
        name: 'app',
        helpers: 'allow' as const,
        tools,
        call: async () => ({ text: 'ok' })
      },
      report: () => {}
    }
    let current: Awaited<ReturnType<typeof createSessionManager>> | undefined
    let old: Awaited<ReturnType<typeof createSessionManager>> | undefined
    try {
      current = await createSessionManager({
        ...common,
        providers: [provider(cursor, root)]
      })
      const session = await current.startSession({
        sessionId: 'session',
        provider: 'cursor',
        model: 'composer-2.5',
        folder: root,
        hostTools: ['old'],
        prompt: 'first',
        commandId: 'first'
      })
      await vi.waitFor(async () =>
        expect(
          JSON.parse(await readFile(join(root, 'first'), 'utf8'))[0].name
        ).toBe('old')
      )
      expect(
        await current.setHostTools({ ...session, hostTools: ['new'] })
      ).toEqual({ changed: true, applies: 'next-message' })
      await writeFile(join(root, 'finish'), 'yes')
      await vi.waitFor(async () => {
        const entries: PublicEntry[] = []
        await current?.read(session, entry => {
          entries.push(entry)
        })
        expect(
          entries.some(
            entry => entry.type === 'turn.completed' && entry.turnId === 'first'
          )
        ).toBe(true)
      })
      await current.detach()
      current = undefined
      old = await oldManager.createSessionManager({
        ...common,
        providers: [provider(oldCursor.cursor, root)]
      })
      expect((await old!.getSession(session)).hostTools).toEqual(['new'])
      await old!.send({ ...session, commandId: 'next', prompt: 'next' })
      await vi.waitFor(async () =>
        expect(
          JSON.parse(await readFile(join(root, 'next'), 'utf8'))[0].name
        ).toBe('new')
      )
    } finally {
      await current?.close().catch(() => {})
      await old?.close().catch(() => {})
      await rm(root, { recursive: true, force: true })
    }
  },
  30000
)
