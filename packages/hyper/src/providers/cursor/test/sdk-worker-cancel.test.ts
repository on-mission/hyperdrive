import { PassThrough } from 'node:stream'
import { expect, test } from 'vitest'
import { startCursorSdkWorker } from '../sdk-worker.js'
import { serveCursorWorker } from '../worker-stdio.js'

const modelRow = { id: 'm', displayName: 'm' }

const stubSdk = (handlers: {
  send?: () => Promise<{
    wait: () => Promise<{ status: string }>
    steer?: (text: string) => Promise<string>
    cancel: () => Promise<void>
  }>
  list?: () => Promise<(typeof modelRow)[]>
}) =>
  ({
    Cursor: {
      models: { list: handlers.list ?? (async () => [modelRow]) }
    },
    Agent: {
      create: async () => ({
        agentId: 'a',
        close: () => {},
        getUsage: async () => ({}),
        send:
          handlers.send ??
          (async () => ({
            wait: async () => ({ status: 'finished' }),
            cancel: async () => {}
          }))
      }),
      resume: async () => ({
        agentId: 'a',
        close: () => {},
        getUsage: async () => ({}),
        send: async () => ({
          wait: async () => ({ status: 'finished' }),
          cancel: async () => {}
        })
      }),
      disposeLocalStores: async () => {}
    },
    RateLimitError: class extends Error {},
    AuthenticationError: class extends Error {}
  }) as never

const readFrames = (stdout: PassThrough) => {
  const frames: Array<Record<string, unknown>> = []
  let buffer = ''
  stdout.on('data', chunk => {
    buffer += String(chunk)
    let end = buffer.indexOf('\n')
    while (end >= 0) {
      frames.push(JSON.parse(buffer.slice(0, end)) as Record<string, unknown>)
      buffer = buffer.slice(end + 1)
      end = buffer.indexOf('\n')
    }
  })
  return frames
}

test('cancel right after a turn finished does not cancel the next prompt', async () => {
  let sendCalls = 0
  const worker = startCursorSdkWorker({
    sdk: stubSdk({
      send: async () => {
        sendCalls++
        return {
          wait: async () => ({ status: 'finished' }),
          cancel: async () => {}
        }
      }
    }),
    send: () => {}
  })
  await worker.open({ sessionKey: 's', cwd: '/w', modelId: 'm' })
  worker.beginPrompt('s')
  await worker.sendTurn({
    sessionKey: 's',
    text: 'first',
    modelId: 'm',
    hostTools: []
  })
  await worker.cancel('s')
  worker.beginPrompt('s')
  await worker.sendTurn({
    sessionKey: 's',
    text: 'second',
    modelId: 'm',
    hostTools: []
  })
  expect(sendCalls).toBe(2)
  await worker.close()
})

test('pending cancel with a never-resolving steer is missed immediately', async () => {
  const frames: unknown[] = []
  let releaseSend: (() => void) | undefined
  let sendEntered = false
  const worker = startCursorSdkWorker({
    sdk: stubSdk({
      send: async () => {
        sendEntered = true
        await new Promise<void>(resolve => {
          releaseSend = resolve
        })
        return {
          wait: async () => ({ status: 'cancelled' }),
          steer: () => new Promise<string>(() => {}),
          cancel: async () => {}
        }
      }
    }),
    send: frame => frames.push(frame)
  })
  await worker.open({ sessionKey: 's', cwd: '/w', modelId: 'm' })
  worker.beginPrompt('s')
  const turn = worker.sendTurn({
    sessionKey: 's',
    text: 'hi',
    modelId: 'm',
    hostTools: []
  })
  while (!sendEntered) await new Promise(resolve => setImmediate(resolve))
  await worker.cancel('s')
  const steering = worker.steer('s', 'hold', 'steer-1')
  releaseSend?.()
  await turn
  await steering
  expect(frames).toContainEqual({
    kind: 'steer-result',
    commandId: 'steer-1',
    outcome: 'missed'
  })
  await worker.close()
})

test('prompt and interrupt in one stdin chunk stops without calling send', async () => {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const frames = readFrames(stdout)
  let sendCalls = 0
  serveCursorWorker({
    stdin,
    stdout,
    sdk: stubSdk({
      send: async () => {
        sendCalls++
        return {
          wait: async () => ({ status: 'finished' }),
          cancel: async () => {}
        }
      }
    })
  })
  stdin.write(
    `${JSON.stringify({
      kind: 'open',
      sessionKey: 's',
      cwd: '/w',
      modelId: 'm'
    })}\n`
  )
  await new Promise(resolve => setTimeout(resolve, 20))
  stdin.write(
    `${JSON.stringify({
      kind: 'prompt',
      sessionKey: 's',
      text: 'hi',
      modelId: 'm'
    })}\n${JSON.stringify({ kind: 'interrupt', sessionKey: 's' })}\n`
  )
  await new Promise(resolve => setTimeout(resolve, 50))
  expect(sendCalls).toBe(0)
  expect(
    frames.some(
      frame =>
        frame['kind'] === 'turn-finished' && frame['status'] === 'cancelled'
    )
  ).toBe(true)
})
