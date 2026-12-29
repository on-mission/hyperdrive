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

const binary = inject('hyperKeeperBinary')
// Minimized 0.177.4 item/started and item/completed; all IDs and text are synthetic.
test.skipIf(binary === null).each(['detach-answer', 'stop'] as const)(
  'one async Codex question is shown once with %s',
  async mode => {
    if (binary === null) throw new Error('Keeper unavailable')
    const root = await mkdtemp(join(testTempRoot(), 'hyper-question-replay-'))
    const frames = JSON.parse(
      await readFile(
        new URL('./fixtures/duplicate-question-0.177.4.json', import.meta.url),
        'utf8'
      )
    ) as unknown[]
    const script = `
const fs=require('node:fs'),rl=require('node:readline').createInterface({input:process.stdin});const say=x=>process.stdout.write(JSON.stringify(x)+'\\n');const frames=${JSON.stringify(frames)};let started=false,finished=false,turns=0;setInterval(()=>{if(!started&&fs.existsSync('question')){started=true;for(const frame of frames)say(frame)}if(!finished&&fs.existsSync('finish')){finished=true;say({method:'turn/completed',params:{threadId:'thread',turn:{id:'turn',status:'completed'}}})}if(fs.existsSync('exit'))process.exit(0)},5);rl.on('line',line=>{const x=JSON.parse(line);if(x.method==='initialize')say({id:x.id,result:{}});if(x.method==='account/rateLimits/read')say({id:x.id,result:{rateLimits:null}});if(x.method==='thread/start')say({id:x.id,result:{thread:{id:'thread'}}});if(x.method==='turn/start'){const id=++turns===1?'turn':'answer-turn';if(turns>1)fs.appendFileSync('answer-writes','answer\\n');say({id:x.id,result:{turn:{id}}});say({method:'turn/started',params:{threadId:'thread',turn:{id}}});if(turns>1)say({method:'turn/completed',params:{threadId:'thread',turn:{id,status:'completed'}}})}if(x.method==='turn/interrupt'){say({id:x.id,result:{}});say({method:'turn/completed',params:{threadId:'thread',turn:{id:'turn',status:'interrupted'}}})}});`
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
    const options = {
      nodeBinary: process.execPath,
      dataDirectory: join(root, 'data'),
      socketRoot: testSocketRoot(root),
      keeperBinary: binary,
      providers: [provider]
    }
    let manager = await createSessionManagerForKeeper(options)
    const session = { sessionId: 'session' }
    const read = async () => {
      const rows: SharedEntry[] = []
      await manager.read(session, row => {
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
        prompt: 'fixture',
        commandId: 'first'
      })
      await vi.waitFor(async () =>
        expect((await manager.getSession(session)).activeTurnId).toBe('turn')
      )
      await writeFile(join(root, 'question'), '')
      await vi.waitFor(async () =>
        expect(
          (await manager.getSession(session)).pendingQuestionId
        ).not.toBeNull()
      )
      if (mode === 'detach-answer') {
        await manager.detach()
        manager = await createSessionManagerForKeeper(options)
      }
      expect((await read()).filter(row => row.type === 'question')).toEqual([
        expect.objectContaining({
          questionId: 'async:call-fixture',
          questions: [expect.objectContaining({ text: 'Choose a colour.' })]
        })
      ])
      expect((await manager.getSession(session)).pendingQuestionId).toBe(
        'async:call-fixture'
      )
      if (mode === 'detach-answer') {
        await writeFile(join(root, 'finish'), '')
        await vi.waitFor(async () =>
          expect((await manager.getSession(session)).activeTurnId).toBeNull()
        )
        await expect(
          manager.send({
            queue: false,
            ...session,
            commandId: 'answer',
            prompt: 'BLUE'
          })
        ).resolves.toBe('answered')
        await vi.waitFor(async () =>
          expect(
            (await manager.getSession(session)).pendingQuestionId
          ).toBeNull()
        )
        await vi.waitFor(async () =>
          expect(
            (await read()).filter(row => row.type === 'question.answered')
          ).toEqual([
            expect.objectContaining({
              questionId: 'async:call-fixture',
              text: 'BLUE'
            })
          ])
        )
        expect(
          (await readFile(join(root, 'answer-writes'), 'utf8'))
            .trim()
            .split('\n')
        ).toEqual(['answer'])
        await manager.detach()
        manager = await createSessionManagerForKeeper(options)
        expect((await manager.getSession(session)).pendingQuestionId).toBeNull()
        expect(
          (await read()).filter(row => row.type === 'question')
        ).toHaveLength(1)
        expect(
          (await read()).filter(row => row.type === 'question.answered')
        ).toEqual([
          expect.objectContaining({
            questionId: 'async:call-fixture',
            text: 'BLUE'
          })
        ])
      } else if (mode === 'stop') {
        await expect(
          manager.stop({ ...session, commandId: 'stop' })
        ).resolves.toBe('stopped')
        await vi.waitFor(async () =>
          expect(
            (await manager.getSession(session)).pendingQuestionId
          ).toBeNull()
        )
      }
    } finally {
      await manager.close().catch(() => undefined)
      await rm(root, { recursive: true, force: true })
    }
  },
  15000
)
