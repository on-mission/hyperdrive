import { type ChildProcess, fork } from 'node:child_process'
import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test } from 'vitest'
import { DurableSessionStore } from '../../../host/session-store.js'
import { connectKeeper } from '../../../keeper/client.js'
import { required } from './required.js'

type Message = {
  type: string
  sessionId: string
  hostPid: number
  id: string
  turn: string
  text: string
  seq?: number
  liveMs?: number
  rss?: number
}
function host(root: string, side: 'A' | 'B', mode: string) {
  const child = fork(
    fileURLToPath(new URL('./live-host.ts', import.meta.url)),
    [],
    {
      execArgv: ['--import', 'tsx'],
      env: {
        ...process.env,
        CLAUDE_LIVE_ROOT: root,
        CLAUDE_LIVE_SIDE: side,
        CLAUDE_LIVE_CASE: mode
      },
      stdio: ['ignore', 'ignore', 'pipe', 'ipc']
    }
  )
  const messages: Message[] = []
  let error = ''
  child.stderr?.on('data', chunk => {
    error += String(chunk)
  })
  child.on('message', value => messages.push(value as Message))
  async function wait(type: string, after = 0) {
    const deadline = Date.now() + (mode === 'approval' ? 20_000 : 60_000)
    while (Date.now() < deadline) {
      const result = messages
        .slice(after)
        .find(
          message =>
            message.type === type &&
            (type !== 'delta' || message.text.length > 0)
        )
      if (result) return result
      const failure = messages.find(message => message.type === 'error')
      if (failure || child.exitCode !== null || child.signalCode !== null)
        throw new Error(`${side} failed ${JSON.stringify(failure)} ${error}`)
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    throw new Error(`${side} timed out awaiting ${type}: ${error}`)
  }
  return { child, messages, wait }
}
async function exit(child: ChildProcess) {
  if (child.exitCode === null && child.signalCode === null)
    await new Promise<void>(resolve => child.once('exit', () => resolve()))
}
async function cliPid(
  keeper: NonNullable<Awaited<ReturnType<typeof connectKeeper>>>
) {
  let text = ''
  for await (const item of keeper.watch(0)) {
    if (item.type === 'gap')
      throw new Error(
        'Keeper record was trimmed before the CLI identity could be read'
      )
    if (
      item.type !== 'entry' ||
      item.entry.kind !== 'bytes' ||
      item.entry.dir !== 'in' ||
      item.entry.connection !== 'stdio#0'
    )
      continue
    text += Buffer.from(item.entry.bytes).toString('utf8')
    for (;;) {
      const end = text.indexOf('\n')
      if (end < 0) break
      const frame = JSON.parse(text.slice(0, end))
      text = text.slice(end + 1)
      if (frame.kind === 'process-start') return frame.pid as number
    }
  }
  throw new Error('CLI process identity missing')
}
type WorkerFrame = {
  kind?: string
  name?: string
  id?: string
  status?: string
  result?: unknown
  input?: { options?: { toolUseID?: string } }
  message?: {
    type?: string
    message?: {
      content?: {
        type?: string
        tool_use_id?: string
        is_error?: boolean
        content?: unknown
      }[]
    }
  }
}
async function frames(
  keeper: NonNullable<Awaited<ReturnType<typeof connectKeeper>>>,
  through: number
) {
  const pending = { in: '', out: '' }
  const found: { direction: 'in' | 'out'; frame: WorkerFrame }[] = []
  for await (const item of keeper.watch(0)) {
    if (item.type === 'gap')
      throw new Error(
        'Keeper record was trimmed before the worker frames could be read'
      )
    if (item.type === 'durable' && item.seq !== null && item.seq >= through)
      break
    if (
      item.type !== 'entry' ||
      item.entry.kind !== 'bytes' ||
      item.entry.connection !== 'stdio#0'
    )
      continue
    const direction = item.entry.dir
    pending[direction] += Buffer.from(item.entry.bytes).toString('utf8')
    for (;;) {
      const end = pending[direction].indexOf('\n')
      if (end < 0) break
      found.push({
        direction,
        frame: JSON.parse(pending[direction].slice(0, end)) as WorkerFrame
      })
      pending[direction] = pending[direction].slice(end + 1)
    }
  }
  return found
}

test
  .skipIf(process.env['HYPER_CLAUDE_LIVE'] !== '1')
  .each(['stream', 'approval', 'swap', 'tool', 'tool-killed'])(
  'Claude %s survives SIGKILL between hosts',
  async mode => {
    const root = await mkdtemp('/tmp/hclr-')
    await mkdir(join(root, 'socket'), { mode: 0o700 })
    const a = host(root, 'A', mode)
    let b: ReturnType<typeof host> | undefined
    let directory: string | undefined
    let passed = false
    try {
      const initial = await a.wait('ready')
      directory = join(root, 'host', 'sessions', initial.sessionId)
      const checkpoint = await a.wait(
        mode === 'tool-killed'
          ? 'tool-called'
          : mode === 'tool'
            ? 'tool-replied'
            : mode === 'approval'
              ? 'approval'
              : 'delta'
      )

      expect(a.messages.some(message => message.type === 'turn-end')).toBe(
        false
      )
      const first = await connectKeeper(directory)
      if (!first) throw new Error('Keeper missing')
      const identity = await first.identify()
      const vendorPid = await cliPid(first)
      first.close()
      a.child.kill('SIGKILL')
      await exit(a.child)
      if (vendorPid !== null) process.kill(vendorPid, 0)
      process.kill(required(identity.child).pid, 0)
      const store = DurableSessionStore.open(directory)
      const before = store.commits().flatMap(batch => batch.display)
      store.close()
      b = host(root, 'B', mode)
      const resumed = await b.wait('ready')
      await b.wait('live')
      const liveKeeper = await connectKeeper(directory)
      if (!liveKeeper) throw new Error('Keeper missing at LIVE')
      liveKeeper.close()

      expect(resumed.hostPid).not.toBe(initial.hostPid)
      expect(resumed.sessionId).toBe(initial.sessionId)
      if (mode === 'approval') {
        const approval = await b.wait('approval')
        expect(approval.id).toBe(checkpoint.id)
        b.child.send({ type: 'answer' })
        await b.wait('answer-result')
      }
      const completed = await b.wait('turn-end')
      if (mode === 'tool' || mode === 'tool-killed') {
        expect(
          a.messages.filter(message => message.type === 'tool-called')
        ).toHaveLength(1)
        expect(
          b.messages.filter(message => message.type === 'tool-called')
        ).toHaveLength(0)
      }
      let second: Message | undefined
      if (mode === 'swap') {
        const mark = b.messages.length
        b.child.send({ type: 'second' })
        await b.wait('second-result', mark)
        second = await b.wait('turn-end', mark)
      }
      const keeper = await connectKeeper(directory)
      if (!keeper) throw new Error('Keeper missing after attach')
      const after = await keeper.identify()
      expect(after.keeper.pid).toBe(identity.keeper.pid)
      expect(after.child?.pid).toBe(identity.child?.pid)
      if (vendorPid !== null) {
        process.kill(vendorPid, 0)
      }
      if (mode === 'tool') {
        const record = await frames(keeper, required(after.durableSeq))
        const callbacks = record.filter(
          item =>
            item.direction === 'in' &&
            item.frame.kind === 'callback' &&
            item.frame.name === 'host-tool'
        )
        expect(callbacks).toHaveLength(1)
        const callback = required(callbacks[0]).frame
        const replies = record.filter(
          item =>
            item.direction === 'out' &&
            item.frame.kind === 'callback-result' &&
            item.frame.id === callback.id
        )
        expect(replies).toHaveLength(1)
        expect(required(replies[0]).frame.result).toMatchObject({
          content: [{ type: 'text', text: 'echoed hi' }],
          isError: false
        })
        const results = record.filter(
          item =>
            item.direction === 'in' &&
            item.frame.kind === 'message' &&
            item.frame.message?.type === 'user' &&
            JSON.stringify(item.frame.message).includes('echoed hi')
        )
        expect(results).toHaveLength(1)
      }
      if (mode === 'tool-killed') {
        const record = await frames(keeper, required(after.durableSeq))
        const callbacks = record.filter(
          item =>
            item.direction === 'in' &&
            item.frame.kind === 'callback' &&
            item.frame.name === 'host-tool'
        )
        expect(callbacks).toHaveLength(1)
        const replies = record.filter(
          item =>
            item.direction === 'out' &&
            item.frame.kind === 'callback-result' &&
            item.frame.id === required(callbacks[0]).frame.id
        )
        expect(replies).toHaveLength(1)
        expect(required(replies[0]).frame.result).toMatchObject({
          content: [
            { type: 'text', text: 'No answer came from the consumer tool.' }
          ],
          isError: true
        })
        const results = record.filter(
          item =>
            item.direction === 'in' &&
            item.frame.kind === 'message' &&
            item.frame.message?.type === 'user' &&
            JSON.stringify(item.frame.message).includes(
              'No answer came from the consumer tool.'
            )
        )
        expect(results).toHaveLength(1)
      }
      if (mode === 'approval') {
        const record = await frames(keeper, required(after.durableSeq))
        const callback = record.find(
          item =>
            item.direction === 'in' &&
            item.frame.kind === 'callback' &&
            item.frame.name === 'permission'
        )?.frame
        if (callback === undefined)
          throw new Error('permission callback missing')
        expect(
          record.filter(
            item =>
              item.direction === 'out' &&
              item.frame.kind === 'callback-result' &&
              item.frame.id === callback.id
          )
        ).toHaveLength(1)
        expect(
          record.filter(
            item =>
              item.direction === 'in' &&
              item.frame.kind === 'callback-cancelled' &&
              item.frame.id === callback.id
          )
        ).toHaveLength(0)
        expect(
          record.filter(
            item =>
              item.direction === 'in' &&
              item.frame.kind === 'callback-disposition' &&
              item.frame.id === callback.id &&
              item.frame.status === 'accepted'
          )
        ).toHaveLength(1)
        const results = record
          .flatMap(item =>
            item.direction === 'in' &&
            item.frame.kind === 'message' &&
            item.frame.message?.type === 'user'
              ? (item.frame.message.message?.content ?? [])
              : []
          )
          .filter(
            item =>
              item.type === 'tool_result' &&
              item.tool_use_id === callback.input?.options?.toolUseID
          )
        expect(results).toHaveLength(1)
        expect(results[0]?.is_error).not.toBe(true)
        expect(String(results[0]?.content)).toContain('hi')
      }
      const finished = DurableSessionStore.open(directory)
      const display = finished.commits().flatMap(batch => batch.display)
      finished.close()
      expect(display.slice(0, before.length)).toEqual(before)
      const keys = display.map(item => item.key)
      expect(new Set(keys).size).toBe(keys.length)
      if (mode === 'swap') {
        const notices = display.filter(
          item =>
            item.event.type === 'notice' &&
            item.event['message'] === 'v2 observed an item start'
        )
        expect(
          notices.some(item => item.event['turnId'] === completed.turn)
        ).toBe(false)
        expect(
          notices.filter(item => item.event['turnId'] === second?.turn)
        ).toHaveLength(1)
        expect(
          display.some(
            item =>
              item.event.type === 'text.delta' &&
              item.event['label'] === 'commentary' &&
              item.event['turnId'] === completed.turn
          )
        ).toBe(true)
        expect(
          display.some(
            item =>
              item.event.type === 'text.delta' &&
              item.event['label'] === 'commentary' &&
              item.event['turnId'] === second?.turn
          )
        ).toBe(true)
      }
      const finals = display.filter(
        item =>
          item.event.type === 'text.completed' &&
          item.event['turnId'] === completed.turn
      )
      if (!finals.length)
        console.log(
          JSON.stringify({
            turn: completed.turn,
            display: display.map(item => ({
              type: item.event.type,
              turn: item.event['turnId'],
              item: item.event['itemId']
            }))
          })
        )
      expect(finals.length).toBeGreaterThan(0)
      for (const final of finals) {
        const deltas = display
          .filter(
            item =>
              item.event.type === 'text.delta' &&
              item.event['itemId'] === final.event['itemId']
          )
          .map(item => item.event['text'])
          .join('')
        expect(deltas).toBe(final.event['text'])
      }
      passed = true
      b.child.send({ type: 'finish' })
      await exit(b.child)
      const info = await keeper.identify()
      const lease = await keeper.acquire(
        info.maxEpochSeen + 1,
        info.protocolVersion
      )
      await keeper.stop(lease, 1000)
      keeper.close()
    } finally {
      if (a.child.exitCode === null && a.child.signalCode === null)
        a.child.kill('SIGKILL')
      await exit(a.child)
      if (b && b.child.exitCode === null && b.child.signalCode === null)
        b.child.kill('SIGKILL')
      if (b) await exit(b.child)
      const sessions = join(root, 'host', 'sessions')
      const candidates = await readdir(sessions).catch(() => [])
      for (const candidate of candidates) {
        const keeper = await connectKeeper(join(sessions, candidate)).catch(
          () => null
        )
        if (keeper) {
          try {
            const info = await keeper.identify()
            const lease = await keeper.acquire(
              info.maxEpochSeen + 1,
              info.protocolVersion
            )
            await keeper.stop(lease, 1000)
          } catch {
          } finally {
            keeper.close()
          }
        }
      }
      if (passed) await rm(root, { recursive: true, force: true })
      else console.log(`Failed live record retained: ${root}`)
    }
  },
  300_000
)
