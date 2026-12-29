import { spawnSync } from 'node:child_process'
import { readFile, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { expect, inject, test, vi } from 'vitest'
import { z } from 'zod'
import { createSessionManagerForKeeper } from '../../../manager/index.js'
import {
  testAgentEnvironment,
  testSocketRoot
} from '../../../test/temp-root.js'
import { catalogueSchema } from '../../catalogue.js'
import { codex } from '../index.js'

const root = process.env['HYPER_OLD_STUCK_ROOT']
const keeperBinary = inject('hyperKeeperBinary')
const script = `
const fs=require('node:fs');const rl=require('node:readline').createInterface({input:process.stdin});const say=x=>process.stdout.write(JSON.stringify(x)+'\\n');
rl.on('line',line=>{const x=JSON.parse(line);if(x.method==='initialize')return say({id:x.id,result:{}});if(x.method==='config/read')return say({id:x.id,result:{config:{}}});if(x.method==='experimentalFeature/list')return say({id:x.id,result:{data:[],nextCursor:null}});if(x.method==='account/rateLimits/read')return say({id:x.id,result:{rateLimits:null}});if(x.method==='thread/resume'||x.method==='thread/start')return say({id:x.id,result:{thread:{id:'thread'}}});if(x.method==='turn/start'||x.method==='turn/steer'){fs.appendFileSync('later-writes',x.id+'\\n');const id='later-'+x.id;say({id:x.id,result:x.method==='turn/start'?{turn:{id}}:{}});if(x.method==='turn/start')say({method:'turn/started',params:{threadId:'thread',turn:{id}}});say({method:'turn/completed',params:{threadId:'thread',turn:{id,status:'completed'}}})}});`

test.skipIf(root === undefined || keeperBinary === null)(
  'takes over an old stuck prompt without sending the answer or message twice',
  async () => {
    if (root === undefined || keeperBinary === null)
      throw new Error('missing old fixture')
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
          channels: [{ id: 'stdio' as const, type: 'stdio' as const }]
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
                maker: 'Test',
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
      keeperBinary,
      providers: [provider],
      hostTools: {
        name: 'app',
        helpers: 'allow',
        tools: [{ name: 'ping', description: 'Ping', input: z.object({}) }],
        call: async () => ({ text: 'pong' })
      }
    })
    const session = { sessionId: 'session' }
    try {
      if (process.env['MID_MODE'] === 'running') {
        await vi.waitFor(() => stat(join(root, 'tool-replied')), {
          timeout: 10000
        })
        await expect(
          manager.setHostTools({ ...session, hostTools: [], ifBusy: 'skip' })
        ).resolves.toMatchObject({ changed: false, skippedBusy: true })
        if (process.env['CHECK_ACT_NOW'] !== undefined) {
          await expect(
            manager.send({
              queue: false,
              ...session,
              commandId: 'act-now-running',
              prompt: 'act-now during T'
            })
          ).resolves.toBe('steered')
          expect(
            (await readFile(join(root, 'wire'), 'utf8'))
              .split('\n')
              .filter(line => line.includes('act-now during T'))
          ).toHaveLength(1)
          await vi.waitFor(
            async () => {
              expect(
                (await readFile(join(root, 'wire'), 'utf8'))
                  .split('\n')
                  .filter(line => line.includes('waiting agent'))
              ).toHaveLength(1)
            },
            { timeout: 10000 }
          )
          await writeFile(join(root, 'finish-turn'), '')
          await vi.waitFor(() => stat(join(root, 'turn-ended')), {
            timeout: 10000
          })
          expect(
            (await readFile(join(root, 'answer-count'), 'utf8')).trim()
          ).toBe('A')
          expect(
            (await readFile(join(root, 'follow-count'), 'utf8')).trim()
          ).toBe('B')
          return
        }
        if (process.env['CHECK_DELETE'] !== undefined) {
          await expect(manager.deleteSession(session)).rejects.toThrow(
            'A running session cannot be deleted'
          )
          await writeFile(join(root, 'finish-turn'), '')
          await vi.waitFor(() => stat(join(root, 'turn-ended')), {
            timeout: 10000
          })
          await vi.waitFor(
            async () =>
              expect(
                (await manager.getSession(session)).activeTurnId
              ).toBeNull(),
            { timeout: 10000 }
          )
          await manager.deleteSession(session)
          expect(
            (await readFile(join(root, 'answer-count'), 'utf8')).trim()
          ).toBe('A')
          expect(
            (await readFile(join(root, 'follow-count'), 'utf8')).trim()
          ).toBe('B')
          return
        }
        if (process.env['CHECK_STOP'] !== undefined)
          await expect(
            manager.stop({ ...session, commandId: 'stop-running' })
          ).resolves.toBe('stopped')
        else await writeFile(join(root, 'finish-turn'), '')
        await vi.waitFor(() => stat(join(root, 'turn-ended')), {
          timeout: 10000
        })
        await vi.waitFor(
          async () =>
            expect((await manager.getSession(session)).activeTurnId).toBeNull(),
          { timeout: 10000 }
        )
      }
      if (process.env['MID_MODE'] !== undefined) {
        if (process.env['WAKE_WITH'] === 'release') {
          await expect(
            manager.releaseQueue({ ...session, commandId: 'release' })
          ).resolves.toBe('released')
        } else {
          await expect(
            manager.send({
              ...session,
              commandId: 'wake',
              prompt: 'new agent message',
              queue: true
            })
          ).resolves.toBe('queued')
        }
        await vi.waitFor(
          async () => {
            const lines = (await readFile(join(root, 'wire'), 'utf8')).split(
              '\n'
            )
            expect(
              lines.filter(line => line.includes('waiting agent'))
            ).toHaveLength(1)
            if (process.env['WAKE_WITH'] !== 'release') {
              expect(
                lines.filter(line => line.includes('new agent message'))
              ).toHaveLength(1)
              expect(
                lines.findIndex(line => line.includes('waiting agent'))
              ).toBeLessThan(
                lines.findIndex(line => line.includes('new agent message'))
              )
            }
          },
          { timeout: 10000 }
        )
      }
      await expect(
        manager.stop({ ...session, commandId: 'stop' })
      ).resolves.toBe('idle')
      const oldReader = process.env['HYPER_OLD_READER']
      if (oldReader !== undefined) {
        const source = pathToFileURL(
          join(oldReader, 'src/host/session-store.ts')
        ).href
        const old = spawnSync(
          'pnpm',
          [
            'exec',
            'tsx',
            '-e',
            `import { DurableSessionStore } from ${JSON.stringify(source)}; const s = DurableSessionStore.open(${JSON.stringify(join(root, 'data/sessions/session'))}); console.log(JSON.stringify(s.promptStart('follow'))); s.close();`
          ],
          { cwd: oldReader, encoding: 'utf8' }
        )
        expect(old.status, old.stderr).toBe(0)
        expect(JSON.parse(old.stdout.trim())).toEqual({ turnId: 'T' })
      }
      await expect(
        manager.setHostTools({ ...session, hostTools: [] })
      ).resolves.toMatchObject({ changed: true })
      await expect(
        manager.send({
          ...session,
          commandId: 'agent-one',
          prompt: 'agent one',
          queue: true
        })
      ).resolves.toBe('queued')
      await expect(
        manager.send({
          queue: false,
          ...session,
          commandId: 'act-now',
          prompt: 'next act-now'
        })
      ).resolves.toBe('started')
      await vi.waitFor(
        async () =>
          expect(
            (await readFile(join(root, 'later-writes'), 'utf8'))
              .split('\n')
              .filter(Boolean)
          ).toContain('command/agent-one/0'),
        { timeout: 10000 }
      )
      expect(
        (await readFile(join(root, 'answer-count'), 'utf8')).trim().split('\n')
      ).toEqual(['A'])
      expect(
        (await readFile(join(root, 'follow-count'), 'utf8')).trim().split('\n')
      ).toEqual(['B'])
      const later = (await readFile(join(root, 'later-writes'), 'utf8'))
        .split('\n')
        .filter(Boolean)
      expect(later.filter(x => x === 'command/act-now/0')).toHaveLength(1)
      expect(later.filter(x => x === 'command/agent-one/0')).toHaveLength(1)
      await manager.deleteSession(session)
    } finally {
      await manager.close().catch(() => undefined)
      if (process.env['KEEP_FIXTURE'] === undefined)
        await rm(root, { recursive: true, force: true })
    }
  },
  process.env['TEST_FAST'] === undefined ? 30000 : 4000
)
