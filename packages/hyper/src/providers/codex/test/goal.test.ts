import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, inject, test, vi } from 'vitest'
import type { SharedEntry } from '../../../events/schema.js'
import { createSessionManagerForKeeper } from '../../../manager/index.js'
import {
  testAgentEnvironment,
  testSocketRoot,
  testTempRoot
} from '../../../test/temp-root.js'
import { catalogueSchema } from '../../catalogue.js'
import { codex } from '../index.js'

// Captured from 0.177.4; IDs, text, timestamps and counters are synthetic.
const binary = inject('hyperKeeperBinary')
test.skipIf(binary === null).each(['stop'] as const)(
  'a captured autonomous Codex goal is a vendor turn and can %s',
  async ending => {
    if (binary === null) throw new Error('Keeper unavailable')
    const root = await mkdtemp(join(testTempRoot(), 'hyper-goal-replay-'))
    const frames = JSON.parse(
      await readFile(
        new URL('./fixtures/goal-0.177.4.json', import.meta.url),
        'utf8'
      )
    ) as unknown[]
    const script = `
const fs=require('node:fs');const rl=require('node:readline').createInterface({input:process.stdin});const frames=${JSON.stringify(frames)};const say=x=>process.stdout.write(JSON.stringify(x)+'\\n');let ready=false,started=false,ended=false;const gate=setInterval(()=>{if(ready&&!started&&fs.existsSync('start-goal')){started=true;for(const f of frames.slice(0,7))say(f)}if(started&&!ended&&fs.existsSync('finish-goal')){ended=true;for(const f of frames.slice(7))say(f)}},5);rl.on('line',line=>{const x=JSON.parse(line);if(x.method==='initialize')say({id:x.id,result:{}});if(x.method==='account/rateLimits/read')say({id:x.id,result:{rateLimits:null}});if(x.method==='thread/start'){say({id:x.id,result:{thread:{id:'thread'}}});ready=true}if(x.method==='turn/start')fs.appendFileSync('prompts','prompt\\n');if(x.method==='turn/interrupt'){fs.appendFileSync('interrupts','interrupt\\n');say({id:x.id,result:{}});if(!ended){ended=true;say({method:'turn/completed',params:{threadId:'thread',turn:{id:'turn-2',status:'interrupted'}}})}}});`
    const base = codex({ clientName: 'fixture', dataDirectory: root })
    const provider = {
      ...base,
      agent: {
        ...base.agent,
        launchSpec: () => ({
          command: process.execPath,
          args: ['-e', script],
          cwd: root,
          env: testAgentEnvironment(),
          channels: [{ type: 'stdio' as const, id: 'stdio' as const }]
        })
      },
      models: {
        ...base.models,
        catalogue: async () =>
          catalogueSchema.parse({
            provider: 'codex',
            plan: null,
            fetchedAt: 1,
            models: [
              {
                id: 'fixture',
                maker: 'test',
                family: null,
                version: null,
                displayName: 'Fixture',
                recommended: true,
                contextWindow: null,
                options: []
              }
            ]
          })
      }
    }
    const manager = await createSessionManagerForKeeper({
      nodeBinary: process.execPath,
      dataDirectory: join(root, 'data'),
      socketRoot: testSocketRoot(root),
      keeperBinary: binary,
      providers: [provider]
    })
    const session = { sessionId: 'goal' }
    const read = async (raw = false) => {
      const rows: SharedEntry[] = []
      await manager.read({ ...session, raw }, row => {
        rows.push(row)
      })
      return rows
    }
    try {
      await manager.startSession({
        ...session,
        provider: 'codex',
        model: 'fixture',
        folder: root,
        prompt: ''
      })
      await writeFile(join(root, 'start-goal'), '')
      await vi.waitFor(async () =>
        expect((await manager.getSession(session)).activeTurnId).toBe('turn-2')
      )
      await vi.waitFor(async () =>
        expect(
          (await read()).filter(row => row.type === 'turn.started')
        ).toEqual([
          // Codex said its goal was active and nothing was queued.
          expect.objectContaining({
            turnId: 'turn-1',
            startedBy: { kind: 'vendor', cause: { what: 'goal' } }
          }),
          expect.objectContaining({
            turnId: 'turn-2',
            startedBy: { kind: 'vendor', cause: { what: 'goal' } }
          })
        ])
      )
      const goals = (await read(true)).filter(
        row => row.type === 'raw' && row.label === 'thread/goal/updated'
      )
      expect(goals).toHaveLength(2)
      expect(goals[0]).toMatchObject({ frame: frames[0] })
      expect((await read()).some(row => row.type === 'raw')).toBe(false)
      await expect(
        manager.stop({ ...session, commandId: 'stop' })
      ).resolves.toBe('stopped')
      await vi.waitFor(async () =>
        expect(
          (await read()).filter(row => row.type === 'turn.completed')
        ).toEqual([
          expect.objectContaining({ turnId: 'turn-1', outcome: 'completed' }),
          expect.objectContaining({
            turnId: 'turn-2',
            outcome: 'stopped'
          })
        ])
      )
      await expect(
        readFile(join(root, 'prompts'), 'utf8')
      ).rejects.toMatchObject({ code: 'ENOENT' })
      expect(
        (await readFile(join(root, 'interrupts'), 'utf8')).trim().split('\n')
      ).toEqual(['interrupt'])
    } finally {
      await manager.close().catch(() => undefined)
      await rm(root, { recursive: true, force: true })
    }
  },
  15000
)
